import type { ParquetColumn } from "./getParquetSchema";
import {
  buildCountSql,
  buildDataViewSql,
  buildDatasetMaterializationSql,
  buildDescribePageSql,
  buildDescribeSourceSql,
  buildPageSql,
  buildQueryMaterializationSql,
  buildSourceSql,
  buildTableExistsSql,
  DEFAULT_ORDINAL,
  QUERY_TABLE,
  resolveOrdinal,
  ROW_TABLE,
} from "./gridQuery";
import type { ColumnFilter, GridSort } from "./gridQuery";
import { resolveResourceId } from "~/utils/connectionsStore/selectors";
import { createIsolatedDatabase, releaseDatabase } from "~/utils/db/createDatabase";
import { ensureSpatialLoaded } from "~/utils/db/ensureSpatialLoaded";
import { escapeSqlString } from "~/utils/db/escapeSqlString";
import { getFileType } from "~/utils/fileType";

/** Geometry-aware SQL needs the `spatial` extension loaded on the grid conn. */
const SPATIAL_CALL = /\bST_[A-Za-z_]+|\bST_GeomFrom|\bspatial\b/i;

type DuckDbConnection = Awaited<ReturnType<typeof createIsolatedDatabase>>;

/**
 * The slice of an Arrow table the grid reads. DuckDB-WASM bundles its own
 * `apache-arrow`, so its `Table` is runtime-compatible but structurally
 * distinct from this repo's; describing what we use keeps the call sites typed
 * without importing a second copy.
 */
interface ArrowResultTable {
  numRows: number;
  get(index: number): { toJSON(): Record<string, unknown> } | null;
}

/** Arrow rows arrive as `toJSON()` records; BigInt stays a BigInt so the grid's
 *  formatter can print it without a precision-losing `Number()` round-trip. */
const readRows = (table: ArrowResultTable): Record<string, unknown>[] => {
  const rows: Record<string, unknown>[] = [];
  for (let index = 0; index < table.numRows; index += 1) {
    const row = table.get(index);
    if (row) rows.push(row.toJSON());
  }
  return rows;
};

const readFirstValue = async (
  connection: Pick<DuckDbConnection, "query">,
  sql: string,
): Promise<unknown> => {
  const table = await connection.query(sql);
  if (table.numRows === 0) return undefined;
  const row = table.get(0);
  return row ? Object.values(row.toJSON())[0] : undefined;
};

/**
 * Column names and `DESCRIBE` type names for a statement. Prepared first: the
 * prepared statement is both the single-statement admission test (see
 * `runGridQuery`) and the exact statement the DESCRIBE then reads.
 */
const describeColumns = async (
  connection: Pick<DuckDbConnection, "prepare">,
  describeSql: string,
): Promise<ParquetColumn[]> => {
  const statement = await connection.prepare(describeSql);
  try {
    return readRows(await statement.query()).map((row) => ({
      name: String(row.column_name),
      type: String(row.column_type),
    }));
  } finally {
    await statement.close();
  }
};

const asCount = (value: unknown): number => {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  return Number(value ?? 0);
};

export interface DatasetRef {
  resourceId: string;
  /** `data` view + `grid_rows` table live on the grid's isolated connection. */
  s3Uri: string;
  fileType: string;
  sourceSql: string;
  /** Internal display-order column name, collision-free against the file. */
  ordinal: string;
}

/** Resolve everything the grid needs to talk to DuckDB for one object. */
export function resolveDataset(resourceId: string): DatasetRef {
  const { s3Uri } = resolveResourceId(resourceId);
  const fileType = getFileType(resourceId);
  return {
    resourceId,
    s3Uri,
    fileType,
    sourceSql: buildSourceSql(s3Uri, fileType),
    ordinal: DEFAULT_ORDINAL,
  };
}

/**
 * Runs `work` against the grid's isolated connection. The `data` view is
 * (re)created inside the same borrow as the first query: `CREATE OR REPLACE
 * TEMP VIEW` is session-scoped and an LRU-evicted instance comes back empty.
 */
async function withGridConnection<T>(
  dataset: DatasetRef,
  work: (connection: DuckDbConnection) => Promise<T>,
): Promise<T> {
  const { credentials, region, endpoint } = resolveResourceId(dataset.resourceId);
  try {
    const connection = await createIsolatedDatabase(dataset.resourceId, credentials, {
      region,
      endpoint,
    });
    return await work(connection);
  } finally {
    releaseDatabase(dataset.resourceId);
  }
}

/** Which sort/filter state the live `grid_rows` table was built from. */
const materializedKeys = new WeakMap<object, string>();

export interface GridSchema {
  columns: ParquetColumn[];
  /** Total rows in the object, before any filter. */
  totalRows: number;
  fileSizeBytes: number | null;
  /** The dataset with its collision-free ordinal resolved; carry it forward. */
  dataset: DatasetRef;
}

/** Top-level columns plus the unfiltered row count and file size. */
export async function getGridSchema(dataset: DatasetRef): Promise<GridSchema> {
  return withGridConnection(dataset, async (connection) => {
    const columns = await describeColumns(connection, buildDescribeSourceSql(dataset.sourceSql));

    const totalRows = asCount(
      await readFirstValue(connection, `SELECT count(*) FROM ${dataset.sourceSql}`),
    );

    let fileSizeBytes: number | null = null;
    if (dataset.fileType !== "CSV") {
      try {
        const size = await readFirstValue(
          connection,
          `SELECT file_size_bytes FROM parquet_file_metadata('${escapeSqlString(dataset.s3Uri)}')`,
        );
        fileSizeBytes = size === undefined || size === null ? null : asCount(size);
      } catch {
        // File metadata is decoration; a provider that refuses the call still
        // gets a working grid.
        fileSizeBytes = null;
      }
    }

    return {
      columns,
      totalRows,
      fileSizeBytes,
      dataset: {
        ...dataset,
        ordinal: resolveOrdinal(columns.map((column) => column.name)),
      },
    };
  });
}

export interface MaterializeOptions {
  filters?: ColumnFilter[];
  sort?: GridSort | null;
  /** Include a `data` view: needed for the SQL toolbar on this borrow. */
  createView?: boolean;
}

/**
 * (Re)materializes the dataset table for a sort/filter state and returns the
 * filtered row count. Skips the work when the table is already live and the
 * state is unchanged — `CREATE OR REPLACE` over 593k rows is the expensive part.
 */
export async function materializeDataset(
  dataset: DatasetRef,
  { filters = [], sort = null, createView = false }: MaterializeOptions,
  stateKey: string,
): Promise<number> {
  return withGridConnection(dataset, async (connection) => {
    const existing = asCount(await readFirstValue(connection, buildTableExistsSql(ROW_TABLE)));
    const fresh = existing === 0 || materializedKeys.get(connection) !== stateKey;

    try {
      if (fresh) {
        await connection.query(
          buildDatasetMaterializationSql({
            sourceSql: dataset.sourceSql,
            filters,
            sort,
            createView,
            ordinal: dataset.ordinal,
          }),
        );
        materializedKeys.set(connection, stateKey);
      } else if (createView) {
        await connection.query(buildDataViewSql(dataset.sourceSql));
      }
    } catch (error) {
      materializedKeys.delete(connection);
      throw error;
    }

    return asCount(await readFirstValue(connection, buildCountSql(ROW_TABLE)));
  });
}

/** One page of the materialized dataset, read through the `__rn` ordinal. */
export interface PageResult {
  rows: Record<string, unknown>[];
}

export async function readDatasetPage(
  dataset: DatasetRef,
  offset: number,
  limit: number,
): Promise<PageResult> {
  return withGridConnection(dataset, async (connection) => {
    const statement = await connection.prepare(buildPageSql(ROW_TABLE, dataset.ordinal));
    try {
      return { rows: readRows(await statement.query(limit, offset)) };
    } finally {
      await statement.close();
    }
  });
}

export interface QueryResult {
  columns: ParquetColumn[];
  rows: Record<string, unknown>[];
  /** Row count of the whole result, not just the first page. */
  totalRows: number;
  /** Display-order ordinal this result was materialized with. */
  ordinal: string;
}

/**
 * Runs one already-vetted statement from the SQL toolbar. The result is
 * materialized so a later page does not re-run the query, and its columns come
 * from `DESCRIBE` — never from the first row, which cannot describe an empty
 * result.
 */
export async function runGridQuery(
  dataset: DatasetRef,
  sql: string,
  limit: number,
): Promise<QueryResult> {
  return withGridConnection(dataset, async (connection) => {
    // The `data` view dies with an evicted instance; re-creating it here is
    // idempotent and keeps a statement runnable even when no dataset path has
    // touched this (re)acquired connection yet.
    await connection.query(buildDataViewSql(dataset.sourceSql));

    if (SPATIAL_CALL.test(sql)) {
      await ensureSpatialLoaded(connection);
    }

    // The result's own column names decide the ordinal, so a user selecting a
    // column called `__rn` still gets a real display order — resolved before
    // anything materializes, because that ordinal has to reach the CTAS: with
    // the default name DuckDB mints a second `__rn` (renamed `__rn_1`), and the
    // page's EXCLUDE would then strip the user's column instead.
    //
    // Second, engine-side admission test. The statement allowlist works on text
    // and can be desynchronized by literal forms it does not model (DuckDB's
    // E'…' backslash escaping, $$…$$ dollar quoting), which lets a
    // `;`-separated write ride along. DuckDB's own parser sees the real
    // statement boundary and refuses "multiple statements at once", so a
    // statement that cannot be prepared as a single statement is never run —
    // `describeColumns` prepares the DESCRIBE, and this prepares the CTAS.
    const described = await describeColumns(
      connection,
      buildDescribeSourceSql(`(${sql}) AS __probe`),
    );
    const ordinal = resolveOrdinal(described.map((column) => column.name));

    const materializeSql = buildQueryMaterializationSql(sql, ordinal);
    const probe = await connection.prepare(materializeSql);
    try {
      await connection.query(materializeSql);
    } finally {
      await probe.close();
    }

    const columns = await describeColumns(connection, buildDescribePageSql(QUERY_TABLE, ordinal));
    const totalRows = asCount(await readFirstValue(connection, buildCountSql(QUERY_TABLE)));

    const statement = await connection.prepare(buildPageSql(QUERY_TABLE, ordinal));
    let rows: Record<string, unknown>[] = [];
    try {
      rows = readRows(await statement.query(limit, 0));
    } finally {
      await statement.close();
    }

    return { columns, rows, totalRows, ordinal };
  });
}

/** Re-reads a later page of the last query result without re-running the query. */
export async function readQueryPage(
  dataset: DatasetRef,
  offset: number,
  limit: number,
  ordinal: string,
): Promise<PageResult> {
  return withGridConnection(dataset, async (connection) => {
    const statement = await connection.prepare(buildPageSql(QUERY_TABLE, ordinal));
    try {
      return { rows: readRows(await statement.query(limit, offset)) };
    } finally {
      await statement.close();
    }
  });
}
