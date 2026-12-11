import { Credentials } from "@aws-sdk/client-sts";
import { selectBundle, createWorker, AsyncDuckDB, ConsoleLogger } from "@duckdb/duckdb-wasm";

import { applyS3Credentials } from "./csvCredentials";
import { getLocalDuckDbBundles } from "./duckdbBundles";
import { escapeSqlString } from "./escapeSqlString";
import { shouldUseSSL, getEndpointHostname } from "../s3Provider";

/** The non-secret provider address DuckDB needs to reach the bucket. */
export interface DatabaseProvider {
  region?: string | null;
  endpoint?: string | null;
}

/** Initialize a DuckDB WASM connection with S3 support. */
const createDatabaseInternal = async (resourceId: string, provider?: DatabaseProvider | null) => {
  console.info("[getTileDataWasm] Initializing DuckDB WASM with S3 support...");

  const bundle = await selectBundle(getLocalDuckDbBundles());

  if (!bundle.mainWorker) {
    throw new Error("DuckDB WASM worker is not available");
  }

  const worker = await createWorker(bundle.mainWorker);
  const db = new AsyncDuckDB(new ConsoleLogger(4), worker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);

  // Must be set before `open` (no SQL toggle): the local mirror serves the
  // same upstream binary, but its signatures are tied to
  // `extensions.duckdb.org`, so signature validation must be skipped.
  await db.open({ allowUnsignedExtensions: true });

  const connection = await db.connect();
  await configureS3Connection(connection, provider);

  return { connection, db };
};

type DuckDbHandle = Awaited<ReturnType<typeof createDatabaseInternal>>;
type DuckDbConnection = DuckDbHandle["connection"];

/** Extension + S3 addressing shared by the pooled connection and the Data
 *  Grid's isolated second connection: both read the same bucket. */
const configureS3Connection = async (
  connection: DuckDbConnection,
  provider?: DatabaseProvider | null,
) => {
  // Pin the extension loader at the cytario origin — going to
  // `extensions.duckdb.org` would leak the user's IP and is blocked by CSP.
  if (typeof window !== "undefined") {
    const repo = `${window.location.origin}/duckdb-extensions`;
    await connection.query(`SET custom_extension_repository='${repo}'`);
  }

  // Use experimental HTTPFS for S3 — see duckdb-wasm discussion #2107.
  await connection.query("SET builtin_httpfs = false;");
  await connection.query("LOAD httpfs;");

  await connection.query("SET enable_object_cache = true;");
  await connection.query("SET http_keep_alive = true;");

  // GeoParquet files with a null CRS (geopandas emits `"crs": null` for
  // slide-global pixel coordinates) fail DuckDB's geoparquet conversion
  // outright; disabling it leaves the geometry column as the raw WKB blob
  // the spatial SQL reads directly.
  await connection.query("SET enable_geoparquet_conversion = false;");

  // Always path-style: dotted bucket names break the vhost wildcard cert.
  const endpoint = provider?.endpoint;
  const region = provider?.region ?? "eu-central-1";
  const useSSL = shouldUseSSL(endpoint);
  const hostname = getEndpointHostname(endpoint);

  await connection.query(`SET s3_region='${escapeSqlString(region)}'`);
  await connection.query(`SET s3_endpoint='${escapeSqlString(hostname)}'`);
  await connection.query(`SET s3_url_style='path'`);
  await connection.query(`SET s3_use_ssl=${useSSL}`);

  console.info(`[createDatabase] DuckDB initialized (endpoint: ${hostname}, style: path)`);
};

// Keyed by the connection itself so a rebuilt connection can never inherit a
// stale "already applied" verdict.
const appliedKeyIds = new WeakMap<DuckDbHandle["connection"], string | undefined>();

// Sentinel for the credential-less (public provider) case: DuckDB reads a
// public bucket with no `s3_access_key_id` set at all, so nothing is applied
// and the sentinel only marks the connection as already anonymous.
const ANONYMOUS_S3_KEY_ID = "__anonymous__";

// Serialize `SET s3_*` per resourceId: two concurrent reads straddling a
// rotation would otherwise interleave their SET trios on the shared
// connection and leave a mismatched key/secret pair behind.
const pendingApplications = new Map<string, Promise<void>>();

/**
 * Each open DuckDB instance carries a WASM worker + heap, so one per viewed
 * resource accumulates until the tab OOMs — LRU-bounded. Eviction is
 * borrow-safe: a handle with outstanding borrows is marked evicted and
 * terminated once the last borrower releases it; a re-request resurrects it
 * instead of spinning up a duplicate.
 */
const MAX_DUCKDB_INSTANCES = 3;

interface TrackedHandle {
  promise: Promise<DuckDbHandle>;
  borrows: number;
  evicted: boolean;
}

const openHandles = new Map<string, TrackedHandle>();
const evictedHandles = new Map<string, TrackedHandle>();

const terminateHandle = (tracked: TrackedHandle) =>
  void tracked.promise
    .then(async ({ connection, db }) => {
      appliedKeyIds.delete(connection);
      await connection.close();
      await db.terminate();
    })
    .catch(() => {
      // Termination best-effort; the worker dies with the tab anyway.
    });

/** Drop a failed-init handle from whichever map holds it, guarded by identity. */
function dropFailedHandle(resourceId: string, tracked: TrackedHandle) {
  if (openHandles.get(resourceId) === tracked) openHandles.delete(resourceId);
  if (evictedHandles.get(resourceId) === tracked) evictedHandles.delete(resourceId);
}

/** Insertion-order LRU: touch on use, evict the oldest beyond the cap. */
function evictBeyondCap() {
  while (openHandles.size > MAX_DUCKDB_INSTANCES) {
    const [evictId, tracked] = openHandles.entries().next().value!;
    openHandles.delete(evictId);
    if (tracked.borrows > 0) {
      // Queries are in flight — terminate on the last release instead.
      tracked.evicted = true;
      evictedHandles.set(evictId, tracked);
    } else {
      terminateHandle(tracked);
    }
  }
}

/**
 * Take a borrow on the LRU-tracked handle for `resourceId` and resolve it,
 * undoing the borrow if the instance fails to initialize.
 */
const borrowHandle = async (resourceId: string, provider?: DatabaseProvider | null) => {
  let tracked = evictedHandles.get(resourceId);
  if (tracked) {
    evictedHandles.delete(resourceId);
    tracked.evicted = false;
    openHandles.set(resourceId, tracked);
    evictBeyondCap();
  }

  if (openHandles.has(resourceId)) {
    // LRU touch.
    tracked = openHandles.get(resourceId)!;
    openHandles.delete(resourceId);
    openHandles.set(resourceId, tracked);
  } else {
    const handlePromise = createDatabaseInternal(resourceId, provider);
    const fresh: TrackedHandle = { promise: handlePromise, borrows: 0, evicted: false };
    tracked = fresh;
    openHandles.set(resourceId, fresh);
    evictBeyondCap();

    // A failed init must not stay cached in either map.
    handlePromise.catch(() => dropFailedHandle(resourceId, fresh));
  }

  // Borrow before any await so an eviction triggered while this call is still
  // resolving the handle defers termination past this call's release.
  tracked.borrows += 1;

  try {
    return await tracked.promise;
  } catch (error) {
    tracked.borrows = Math.max(0, tracked.borrows - 1);
    dropFailedHandle(resourceId, tracked);
    throw error;
  }
};

/**
 * STS credentials rotate hourly while a cached connection lives for the whole
 * viewer session — re-apply the `SET s3_*` trio whenever the caller resolves a
 * different `AccessKeyId` than the connection last saw.
 *
 * Borrow contract: every successful call must be paired with exactly one
 * `releaseDatabase(resourceId)` once the caller's work is done (a
 * `try/finally` around all query work). A missing release pins the handle —
 * and once it is evicted, its worker — in memory for the session.
 */
export const createDatabase = async (
  resourceId: string,
  credentials: Credentials | null,
  provider?: DatabaseProvider | null,
) => {
  const { connection } = await borrowHandle(resourceId, provider);

  const previous = pendingApplications.get(resourceId) ?? Promise.resolve();
  const application = previous.then(async () => {
    // The rotation bookkeeping keys on AccessKeyId; the anonymous case uses an
    // explicit sentinel so a null credential does not re-apply (or attempt to)
    // on every call.
    const appliedKey = credentials ? credentials.AccessKeyId : ANONYMOUS_S3_KEY_ID;
    if (appliedKeyIds.get(connection) !== appliedKey) {
      if (credentials) {
        await applyS3Credentials(connection, credentials);
      }
      appliedKeyIds.set(connection, appliedKey);
    }
  });
  // Keep the chain alive past a failed application so the next caller retries.
  pendingApplications.set(
    resourceId,
    application.catch(() => {}),
  );
  await application;

  return connection;
};

/**
 * A second connection on the same LRU-tracked instance, for work that must not
 * share the pooled connection's session: user-authored SQL and the grid's
 * materialized tables (`CREATE OR REPLACE TEMP …` is session-scoped, so writing
 * it on the pooled connection would collide with overlay queries).
 *
 * `lock_configuration` is deliberately NOT set here. Measured on the shipped
 * duckdb-wasm build (v1.4.3, browser bundle): with no lock, the pooled, a
 * second, and a later-created connection all accept `SET s3_access_key_id`;
 * after this connection sets `lock_configuration=true`, the pooled
 * connection's credential re-apply is refused with "the configuration has been
 * locked". It is therefore a database-level setting, and setting it would
 * freeze the hourly STS rotation the pooled connection depends on — the app
 * would lose S3 access once the credentials expire. Read-only enforcement for
 * user SQL is the statement allowlist plus DuckDB's own single-statement
 * prepare instead.
 *
 * `enable_external_access=false` is likewise not set: it refuses the very
 * reads the grid performs (`read_parquet`, `read_csv_auto` and
 * `parquet_file_metadata` on the object all fail with "Permission Error:
 * Cannot access file"), and it blocks `LOAD` of the httpfs extension.
 *
 * Borrow contract: like `createDatabase`, every successful call resolves a
 * borrow that the caller releases with `releaseDatabase(resourceId)`.
 */
const isolatedConnections = new WeakMap<DuckDbHandle["db"], DuckDbConnection>();

const isolatedApplications = new WeakMap<DuckDbConnection, string>();

export const createIsolatedDatabase = async (
  resourceId: string,
  credentials: Credentials | null,
  provider?: DatabaseProvider | null,
) => {
  const { db } = await borrowHandle(resourceId, provider);

  try {
    let connection = isolatedConnections.get(db);
    if (!connection) {
      connection = await db.connect();
      await configureS3Connection(connection, provider);
      isolatedConnections.set(db, connection);
    }

    const appliedKey = credentials?.AccessKeyId ?? ANONYMOUS_S3_KEY_ID;
    if (isolatedApplications.get(connection) !== appliedKey) {
      if (credentials) {
        await applyS3Credentials(connection, credentials);
      }
      isolatedApplications.set(connection, appliedKey);
    }

    return connection;
  } catch (error) {
    // The borrow is already counted; leaking it pins the handle (and, once
    // evicted, its worker) in memory for the session.
    releaseDatabase(resourceId);
    throw error;
  }
};

/**
 * Release a `createDatabase` borrow. The last release of an evicted handle
 * terminates it; a live handle simply stays in the LRU.
 */
export const releaseDatabase = (resourceId: string): void => {
  let tracked = openHandles.get(resourceId);
  if (!tracked) tracked = evictedHandles.get(resourceId);
  if (!tracked) return;

  tracked.borrows = Math.max(0, tracked.borrows - 1);
  if (tracked.evicted && tracked.borrows === 0 && !openHandles.has(resourceId)) {
    evictedHandles.delete(resourceId);
    terminateHandle(tracked);
  }
};

/** Test-only: drop every tracked handle so each test starts from a clean LRU. */
export const __resetDuckDbHandlesForTests = () => {
  openHandles.clear();
  evictedHandles.clear();
  pendingApplications.clear();
};
export { applyS3Credentials } from "./csvCredentials";
