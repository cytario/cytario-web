// @vitest-environment node

import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { DatasetRef } from "../gridConnection";
import {
  getGridSchema,
  materializeDataset,
  readDatasetPage,
  readQueryPage,
  resolveDataset,
  runGridQuery,
} from "../gridConnection";
import { classifyStatement } from "../gridQuery";

/**
 * The shipped call path, against a real DuckDB: `createIsolatedDatabase` is
 * swapped for an in-memory node connection behind the WASM connection's
 * surface (`query`/`prepare`), so every tuple, ordinal and admission decision
 * here is the one production runs. S3 settings become no-ops because the paths
 * are local.
 */

let instance: DuckDBInstance;
let directory: string;
let parquetPath: string;
let connection: DuckDBConnection;
let statements: string[];
const release = vi.fn();

/** Arrow-table stand-in: what `gridConnection` reads off a result. */
const asArrowTable = (rows: Record<string, unknown>[]) => ({
  numRows: rows.length,
  get: (index: number) => (rows[index] ? { toJSON: () => rows[index] } : null),
});

/** Statements actually executed, excluding the prepare probes. */
const executed = (fragment: string) =>
  statements.filter((sql) => !sql.startsWith("PREPARE ") && sql.includes(fragment));

const bindAll = (
  statement: { bindValue(index: number, value: DuckDBValue): void },
  params: unknown[],
) =>
  params.forEach((value, index) => {
    if (typeof value === "number") statement.bindValue(index + 1, value);
    else if (typeof value === "bigint") statement.bindValue(index + 1, value);
    else statement.bindValue(index + 1, String(value));
  });

const buildHarness = () => {
  const harness = {
    query: async (sql: string) => {
      statements.push(sql);
      return asArrowTable(
        (await connection.runAndReadAll(sql)).getRowObjectsJson() as Record<string, unknown>[],
      );
    },
    prepare: async (sql: string) => {
      statements.push(`PREPARE ${sql}`);
      const prepared = await connection.prepare(sql);
      return {
        query: async (...params: unknown[]) => {
          bindAll(prepared, params);
          return asArrowTable(
            (await prepared.runAndReadAll()).getRowObjectsJson() as Record<string, unknown>[],
          );
        },
        close: async () => prepared.destroySync(),
      };
    },
  };
  return harness;
};

// One stable connection object: production reuses the isolated connection for
// the instance's lifetime, and the materialization cache is keyed on it.
let harness: ReturnType<typeof buildHarness>;

vi.mock("~/utils/db/createDatabase", () => ({
  createIsolatedDatabase: async () => harness,
  releaseDatabase: (resourceId: string) => release(resourceId),
}));

vi.mock("~/utils/db/ensureSpatialLoaded", () => ({
  ensureSpatialLoaded: vi.fn(async () => {}),
}));

let s3Uri = "";

vi.mock("~/utils/connectionsStore/selectors", () => ({
  resolveResourceId: () => ({
    credentials: null,
    region: "eu-central-1",
    endpoint: null,
    s3Uri,
  }),
}));

vi.mock("~/utils/fileType", () => ({
  getFileType: (resourceId: string) => (resourceId.endsWith(".csv") ? "CSV" : "Parquet"),
}));

const dataset = (): DatasetRef => ({
  resourceId: "conn-1/results.parquet",
  s3Uri,
  fileType: "Parquet",
  sourceSql: `read_parquet('${s3Uri}')`,
  ordinal: "__rn",
});

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "grid-connection-"));
  parquetPath = path.join(directory, "results.parquet");

  instance = await DuckDBInstance.create(":memory:");
  connection = await instance.connect();

  await connection.run(`
    COPY (
      SELECT (299 - i)::BIGINT AS object, (i * 1.5)::DOUBLE AS x, i::INTEGER AS n
      FROM range(300) tbl(i)
    ) TO '${parquetPath}' (FORMAT PARQUET)
  `);
  s3Uri = parquetPath;
  harness = buildHarness();
}, 60_000);

afterAll(async () => {
  connection?.closeSync();
  instance?.closeSync();
  await rm(directory, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.clearAllMocks();
  statements = [];
  release.mockClear();
  await connection.run("DROP TABLE IF EXISTS grid_rows");
  await connection.run("DROP TABLE IF EXISTS grid_query_rows");
  await connection.run("DROP TABLE IF EXISTS guard");
});

describe("resolveDataset", () => {
  test("builds the source expression for the object's type", () => {
    expect(resolveDataset("conn-1/results.parquet")).toEqual({
      resourceId: "conn-1/results.parquet",
      s3Uri: parquetPath,
      fileType: "Parquet",
      sourceSql: `read_parquet('${parquetPath}')`,
      ordinal: "__rn",
    });

    expect(resolveDataset("conn-1/results.csv").sourceSql).toBe(
      `read_csv_auto('${parquetPath}', comment = '#')`,
    );
  });
});

describe("getGridSchema", () => {
  test("describes the source, counts it, and resolves a free ordinal", async () => {
    const schema = await getGridSchema(dataset());

    expect(schema.columns.map((column) => column.name)).toEqual(["object", "x", "n"]);
    expect(schema.totalRows).toBe(300);
    expect(schema.fileSizeBytes).toBeGreaterThan(0);
    expect(schema.dataset.ordinal).toBe("__rn");
    // The borrow is always released, whatever the outcome.
    expect(release).toHaveBeenCalledWith("conn-1/results.parquet");
  }, 30_000);

  test("a provider that refuses file metadata still yields a working grid", async () => {
    const query = harness.query;
    harness.query = async (sql: string) => {
      if (sql.includes("parquet_file_metadata")) throw new Error("Permission Error: no metadata");
      return query(sql);
    };
    try {
      const schema = await getGridSchema(dataset());
      expect(schema.fileSizeBytes).toBeNull();
      expect(schema.columns).toHaveLength(3);
    } finally {
      harness.query = query;
    }
  }, 30_000);

  test("a file that already has __rn gets a collision-free ordinal", async () => {
    const collidingPath = path.join(directory, "colliding.parquet");
    await connection.run(`
      COPY (SELECT i::BIGINT AS __rn, i::INTEGER AS n FROM range(3) tbl(i))
      TO '${collidingPath}' (FORMAT PARQUET)
    `);

    const schema = await getGridSchema({
      resourceId: "conn-1/colliding.parquet",
      s3Uri: collidingPath,
      fileType: "Parquet",
      sourceSql: `read_parquet('${collidingPath}')`,
      ordinal: "__rn",
    });

    expect(schema.dataset.ordinal).toBe("__rn_");
  }, 30_000);
});

describe("materializeDataset and readDatasetPage", () => {
  test("materializes sorted rows and pages through the ordinal", async () => {
    const ref = { ...dataset(), ordinal: "__rn" };
    const filtered = await materializeDataset(
      ref,
      { sort: { columnId: "object", direction: "desc" } },
      "k1",
    );

    expect(filtered).toBe(300);
    const page = await readDatasetPage(ref, 0, 3);
    expect(page.rows.map((row) => Number(row.object))).toEqual([299, 298, 297]);
    expect(Object.keys(page.rows[0])).not.toContain("__rn");

    const second = await readDatasetPage(ref, 3, 3);
    expect(second.rows.map((row) => Number(row.object))).toEqual([296, 295, 294]);
  }, 30_000);

  test("the same state key does not re-run the materialization", async () => {
    const ref = dataset();
    await materializeDataset(ref, {}, "same");
    expect(executed("CREATE OR REPLACE TEMP TABLE")).toHaveLength(1);

    await materializeDataset(ref, {}, "same");
    expect(executed("CREATE OR REPLACE TEMP TABLE")).toHaveLength(1);

    await materializeDataset(ref, {}, "different");
    expect(executed("CREATE OR REPLACE TEMP TABLE")).toHaveLength(2);
  }, 30_000);

  test("creating the data view on a cached state still runs", async () => {
    const ref = dataset();
    await materializeDataset(ref, {}, "view-state");
    await materializeDataset(ref, { createView: true }, "view-state");

    expect(executed("CREATE OR REPLACE TEMP VIEW data")).toHaveLength(1);
  }, 30_000);

  test("a failed materialization is not remembered as done", async () => {
    // A failed CTAS leaves no `grid_rows` behind, so the cache must not claim
    // the state was materialized.
    const broken = { ...dataset(), sourceSql: `read_parquet('${directory}/nope.parquet')` };
    await expect(materializeDataset(broken, {}, "broken")).rejects.toThrow();

    const filtered = await materializeDataset(dataset(), {}, "broken");
    expect(filtered).toBe(300);
    // The retry ran its own CTAS against the working source.
    expect(
      executed(`CREATE OR REPLACE TEMP TABLE grid_rows AS SELECT row_number() OVER () AS "__rn"`),
    ).toHaveLength(2);
    const rows = await connection.runAndReadAll("SELECT count(*) AS c FROM grid_rows");
    expect(Number(rows.getRowObjectsJson()[0].c)).toBe(300);
  }, 30_000);

  test("a filter narrows the count the grid shows", async () => {
    const filtered = await materializeDataset(
      dataset(),
      { filters: [{ column: "n", filter: { kind: "number", operator: "<", value: "10" } }] },
      "filtered",
    );
    expect(filtered).toBe(10);
  }, 30_000);
});

describe("runGridQuery", () => {
  test("returns columns, first page, total and ordinal", async () => {
    const result = await runGridQuery(dataset(), "SELECT object, x FROM data", 2);

    expect(result.columns.map((column) => column.name)).toEqual(["object", "x"]);
    expect(result.totalRows).toBe(300);
    expect(result.rows).toHaveLength(2);
    expect(result.ordinal).toBe("__rn");
    expect(release).toHaveBeenCalled();
  }, 30_000);

  test("a result with its own __rn keeps that column and gets a free ordinal", async () => {
    const result = await runGridQuery(dataset(), `SELECT 1 AS "__rn", 'a' AS other`, 10);

    expect(result.ordinal).toBe("__rn_");
    expect(result.columns.map((column) => column.name)).toEqual(["__rn", "other"]);
    expect(result.rows).toEqual([{ __rn: 1, other: "a" }]);
    expect(result.totalRows).toBe(1);
  }, 30_000);

  test("a later page reads the materialized result instead of re-running the query", async () => {
    const result = await runGridQuery(dataset(), "SELECT object FROM data ORDER BY object", 2);
    const page = await readQueryPage(dataset(), 2, 2, result.ordinal);

    expect(page.rows.map((row) => Number(row.object))).toEqual([2, 3]);
    expect(executed("CREATE OR REPLACE TEMP TABLE")).toHaveLength(1);
  }, 30_000);

  test("an empty result still reports its columns", async () => {
    const result = await runGridQuery(dataset(), "SELECT object FROM data WHERE object < 0", 10);
    expect(result.rows).toHaveLength(0);
    expect(result.totalRows).toBe(0);
    expect(result.columns.map((column) => column.name)).toEqual(["object"]);
  }, 30_000);

  test("the statement allowlist alone admits what only the engine refuses", async () => {
    await connection.run("CREATE TABLE guard (a INTEGER)");
    await connection.run("INSERT INTO guard VALUES (1)");

    // E'' backslash escaping desynchronizes the text scanner, so the quoted
    // literal swallows the `;` and the allowlist sees one statement.
    const payload = `SELECT E'\\'' AS x) AS __query; DELETE FROM guard; CREATE TEMP TABLE z AS SELECT 1 AS y --'`;
    expect(classifyStatement(payload).ok).toBe(true);

    await expect(runGridQuery(dataset(), payload, 10)).rejects.toThrow(
      /multiple statements|Parser Error/,
    );

    // Nothing ran: no write, no smuggled table.
    const guarded = await connection.runAndReadAll("SELECT count(*) AS c FROM guard");
    expect(Number(guarded.getRowObjectsJson()[0].c)).toBe(1);
    const smuggled = await connection.runAndReadAll(
      "SELECT count(*) AS c FROM duckdb_tables() WHERE table_name = 'z'",
    );
    expect(Number(smuggled.getRowObjectsJson()[0].c)).toBe(0);
  }, 30_000);

  test("a spatial statement loads the extension before running", async () => {
    const { ensureSpatialLoaded } = await import("~/utils/db/ensureSpatialLoaded");
    vi.mocked(ensureSpatialLoaded).mockRejectedValue(new Error("no extension mirror here"));

    // The call itself fails (no extension in this sandbox), which is enough to
    // prove the grid reaches for it on a geometry statement and not otherwise.
    await expect(runGridQuery(dataset(), "SELECT ST_Point(1, 2) AS p", 10)).rejects.toThrow(
      "no extension mirror here",
    );
    expect(ensureSpatialLoaded).toHaveBeenCalledTimes(1);

    vi.mocked(ensureSpatialLoaded).mockResolvedValue(undefined);
    await runGridQuery(dataset(), "SELECT count(*) FROM data", 10);
    expect(ensureSpatialLoaded).toHaveBeenCalledTimes(1);
  }, 30_000);
});
