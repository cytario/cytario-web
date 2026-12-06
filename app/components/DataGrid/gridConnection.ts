import type { ParquetColumn } from "./getParquetSchema";
import {
  buildCountSql,
  buildDatasetMaterializationSql,
  buildDescribePageSql,
  buildDescribeSourceSql,
  buildPageSql,
  buildQueryMaterializationSql,
  buildSourceSql,
  buildTableExistsSql,
  DATASET_RELATION,
  QUERY_TABLE,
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

/** Arrow rows arrive as `toJSON()` records; BigInt stays a BigInt so the grid's
 *  formatter can print it without a precision-losing `Number()` round-trip. */
const readRows = (reader: {
  numRows: number;
  get: (index: number) => { toJSON: () => Record<string, unknown> } | null;
}): Record<string, unknown>[] => {
  const rows: Record<string, unknown>[] = [];
  for (let index = 0; index < reader.numRows; index += 1) {
    const row = reader.get(index);
    if (row) rows.push(row.toJSON());
  }
  return rows;
};

const readFirstValue = async (
  connection: { query: (sql: string) => Promise<unknown> },
  sql: string,
): Promise<unknown> => {
  const reader = (await connection.query(sql)) as {
    numRows: number;
    get: (index: number) => { toJSON: () => Record<string, unknown> } | null;
  };
  if (reader.numRows === 0) return undefined;
  const row = reader.get(0);
  return row ? Object.values(row.toJSON())[0] : undefined;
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
}

/** Resolve everything the grid needs to talk to DuckDB for one object. */
export function resolveDataset(resourceId: string): DatasetRef {
  const { s3Uri } = resolveResourceId(resourceId);
  const fileType = getFileType(resourceId);
  return { resourceId, s3Uri, fileType, sourceSql: buildSourceSql(s3Uri, fileType) };
}

/**
 * Runs `work` against the grid's isolated connection. The `data` view is
 * (re)created inside the same borrow as the first query: `CREATE OR REPLACE
 * TEMP VIEW` is session-scoped and an LRU-evicted instance comes back empty.
 */
async function withGridConnection<T>(
  dataset: DatasetRef,
  work: (connection: Awaited<ReturnType<typeof createIsolatedDatabase>>) => Promise<T>,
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
}

/** Top-level columns plus the unfiltered row count and file size. */
export async function getGridSchema(dataset: DatasetRef): Promise<GridSchema> {
  return withGridConnection(dataset, async (connection) => {
    const describe = await connection.query(buildDescribeSourceSql(dataset.sourceSql));
    const columns = readRows(describe as never).map((row) => ({
      name: String(row.column_name),
      type: String(row.column_type),
    }));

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

    return { columns, totalRows, fileSizeBytes };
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
          }),
        );
        materializedKeys.set(connection, stateKey);
      } else if (createView) {
        await connection.query(
          `CREATE OR REPLACE TEMP VIEW ${DATASET_RELATION} AS SELECT * FROM ${dataset.sourceSql}`,
        );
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
    const statement = await connection.prepare(buildPageSql(ROW_TABLE));
    try {
      const reader = await statement.query(limit, offset);
      return { rows: readRows(reader as never) };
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
    if (SPATIAL_CALL.test(sql)) {
      await ensureSpatialLoaded(connection);
    }

    await connection.query(buildQueryMaterializationSql(sql));

    const describe = await connection.query(buildDescribePageSql(QUERY_TABLE));
    const columns = readRows(describe as never).map((row) => ({
      name: String(row.column_name),
      type: String(row.column_type),
    }));

    const totalRows = asCount(await readFirstValue(connection, buildCountSql(QUERY_TABLE)));

    const statement = await connection.prepare(buildPageSql(QUERY_TABLE));
    let rows: Record<string, unknown>[] = [];
    try {
      const reader = await statement.query(limit, 0);
      rows = readRows(reader as never);
    } finally {
      await statement.close();
    }

    return { columns, rows, totalRows };
  });
}

/** Re-reads a later page of the last query result without re-running the query. */
export async function readQueryPage(
  dataset: DatasetRef,
  offset: number,
  limit: number,
): Promise<PageResult> {
  return withGridConnection(dataset, async (connection) => {
    const statement = await connection.prepare(buildPageSql(QUERY_TABLE));
    try {
      const reader = await statement.query(limit, offset);
      return { rows: readRows(reader as never) };
    } finally {
      await statement.close();
    }
  });
}
