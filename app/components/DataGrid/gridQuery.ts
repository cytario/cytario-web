import type { ParquetColumn } from "./getParquetSchema";
import { escapeSqlIdentifier } from "~/utils/db/escapeSqlIdentifier";
import { escapeSqlString } from "~/utils/db/escapeSqlString";

/** Default name of the internal display-order ordinal. */
export const DEFAULT_ORDINAL = "__rn";

/** Temp view the loaded dataset is exposed under, for the SQL toolbar. */
export const DATASET_RELATION = "data";
/** Materialized, sorted + filtered rows of the dataset, in display order. */
export const ROW_TABLE = "grid_rows";
/** Materialized rows of a user SQL query, in display order. */
export const QUERY_TABLE = "grid_query_rows";

export const NUMERIC_FILTER_OPERATORS = [
  "=",
  "!=",
  ">",
  ">=",
  "<",
  "<=",
  "between",
  "is-null",
  "is-not-null",
] as const;
export type NumericFilterOperator = (typeof NUMERIC_FILTER_OPERATORS)[number];

export type BooleanFilterValue = "true" | "false" | "any";

export type GridFilter =
  | { kind: "text"; value: string }
  | { kind: "number"; operator: NumericFilterOperator; value: string; upperValue?: string }
  | { kind: "boolean"; value: BooleanFilterValue };

export type GridSortDirection = "asc" | "desc";

export interface GridSort {
  columnId: string;
  direction: GridSortDirection;
}

export interface ColumnFilter {
  column: string;
  filter: GridFilter;
}

const NUMERIC_LITERAL = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

const normalizeType = (type: string) => type.trim().toUpperCase();

export const isStructColumnType = (type: string) => /^STRUCT\s*\(/.test(normalizeType(type));

export const isListColumnType = (type: string) => /\[\]$|^LIST\s*\(/.test(normalizeType(type));

export const isBlobColumnType = (type: string) =>
  /^(BLOB|BYTE_ARRAY|BINARY)$/.test(normalizeType(type));

export const isBooleanColumnType = (type: string) => /^(BOOL|BOOLEAN)$/.test(normalizeType(type));

export const isNumericColumnType = (type: string) =>
  /^(U?TINYINT|U?SMALLINT|U?INTEGER|U?BIGINT|U?HUGEINT|INT8|INT16|INT32|INT64|FLOAT|FLOAT4|FLOAT8|DOUBLE|REAL|DECIMAL.*)$/.test(
    normalizeType(type),
  );

export const isTextColumnType = (type: string) =>
  /^(VARCHAR|UTF8|STRING|TEXT|CHAR|BPCHAR)$/.test(normalizeType(type));

/** Numeric, BOOLEAN and text columns sort and filter; STRUCT, BLOB/WKB and LIST
 *  render with an honest non-interactive header. */
export const isSortableColumnType = (type: string) =>
  isNumericColumnType(type) || isBooleanColumnType(type) || isTextColumnType(type);

export const isFilterableColumnType = isSortableColumnType;

/** Two-state cycle (asc ⇄ desc): a newly sorted column starts ascending. */
export function nextSort(current: GridSort | null, columnId: string): GridSort {
  if (!current || current.columnId !== columnId) {
    return { columnId, direction: "asc" };
  }
  return { columnId, direction: current.direction === "asc" ? "desc" : "asc" };
}

/** Case-insensitive contains: `%`, `_` and `\` in the user's text stay literal. */
export function buildContainsPattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

function numericLiteral(value: string): string {
  const trimmed = value.trim();
  if (!NUMERIC_LITERAL.test(trimmed)) {
    throw new Error(`"${value}" is not a number`);
  }
  return trimmed;
}

/** One column's predicate; an empty string when the filter does not constrain. */
export function buildFilterPredicate(column: string, filter: GridFilter): string {
  const identifier = escapeSqlIdentifier(column);

  if (filter.kind === "text") {
    const value = filter.value.trim();
    if (!value) return "";
    const pattern = escapeSqlString(buildContainsPattern(value));
    return `${identifier} ILIKE '${pattern}' ESCAPE '\\'`;
  }

  if (filter.kind === "boolean") {
    if (filter.value === "any") return "";
    return `${identifier} = ${filter.value === "true" ? "TRUE" : "FALSE"}`;
  }

  if (filter.operator === "is-null") return `${identifier} IS NULL`;
  if (filter.operator === "is-not-null") return `${identifier} IS NOT NULL`;

  const value = numericLiteral(filter.value);
  if (filter.operator !== "between") {
    return `${identifier} ${filter.operator} ${value}`;
  }
  // A range with no upper bound yet is not a completed filter: it must not
  // constrain (or throw) until both bounds are present.
  const upperValue = filter.upperValue?.trim() ?? "";
  if (!upperValue) return "";
  const other = numericLiteral(upperValue);
  // Compare numerically: "9" > "10" lexically, which would invert the range.
  const [lower, upper] = Number(value) <= Number(other) ? [value, other] : [other, value];
  return `${identifier} BETWEEN ${lower} AND ${upper}`;
}

/** `WHERE …` for the composed filters (AND), or an empty string. */
export function buildWhereClause(filters: ColumnFilter[]): string {
  const predicates = filters
    .map(({ column, filter }) => buildFilterPredicate(column, filter))
    .filter(Boolean);
  return predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
}

/** Map-shaped filter state (column → filter) to the ordered builder input. */
export function normalizeFilters(filters: Record<string, GridFilter>): ColumnFilter[] {
  return Object.entries(filters).map(([column, filter]) => ({ column, filter }));
}

/** Stable identity for a sort/filter state, used to cache the materialization. */
export function queryStateKey(sort: GridSort | null, filters: Record<string, GridFilter>): string {
  const normalized = normalizeFilters(filters)
    .map(({ column, filter }) => [column, filter])
    .sort(([left], [right]) => String(left).localeCompare(String(right)));
  return JSON.stringify([sort, normalized]);
}

/** `"col" ASC NULLS LAST` — the ordering terms without the `ORDER BY` keyword. */
export function orderByKeys(sort: GridSort): string {
  const direction = sort.direction === "desc" ? "DESC" : "ASC";
  return `${escapeSqlIdentifier(sort.columnId)} ${direction} NULLS LAST`;
}

export function buildOrderByClause(sort: GridSort | null | undefined): string {
  if (!sort) return "";
  return `ORDER BY ${orderByKeys(sort)}`;
}

/** `read_parquet('…')` / `read_csv_auto('…', comment = '#')` for the object. */
export function buildSourceSql(s3Uri: string, fileType: string): string {
  const uri = escapeSqlString(s3Uri);
  return fileType === "CSV" ? `read_csv_auto('${uri}', comment = '#')` : `read_parquet('${uri}')`;
}

export interface DatasetMaterializationSqlOptions {
  sourceSql: string;
  filters?: ColumnFilter[];
  sort?: GridSort | null;
  /** The dataset view is re-created in the same borrow as the first query, so
   *  an LRU-evicted instance still exposes `data` to the SQL toolbar. */
  createView?: boolean;
  /** Internal display-order ordinal; see `resolveOrdinal`. */
  ordinal?: string;
}

/** The `data` relation the SQL toolbar queries: the loaded file, as a view. */
export function buildDataViewSql(sourceSql: string): string {
  return `CREATE OR REPLACE TEMP VIEW ${DATASET_RELATION} AS SELECT * FROM ${sourceSql}`;
}

/**
 * Materializes the dataset once per sort/filter state: `row_number()` fixes the
 * display order into `__rn`, so paging reads a stable ordinal instead of
 * re-sorting (and re-filtering) the file on every page.
 */
export function buildDatasetMaterializationSql({
  sourceSql,
  filters = [],
  sort = null,
  createView = false,
  ordinal = DEFAULT_ORDINAL,
}: DatasetMaterializationSqlOptions): string {
  const content = ["SELECT *", `FROM ${sourceSql}`, buildWhereClause(filters)]
    .filter(Boolean)
    .join(" ");
  // The window's own ORDER BY is what fixes the rank: a subquery ORDER BY is
  // not guaranteed to survive the projection.
  const windowOrder = sort ? ` (${buildOrderByClause(sort)})` : " ()";
  const statements = [
    createView ? buildDataViewSql(sourceSql) : "",
    `CREATE OR REPLACE TEMP TABLE ${ROW_TABLE} AS SELECT row_number() OVER${windowOrder} AS ${escapeSqlIdentifier(ordinal)}, * FROM (${content}) AS __rows`,
  ].filter(Boolean);
  return statements.join(";\n");
}

/** Materializes a user query's result so paging does not re-run the query. */
export function buildQueryMaterializationSql(sql: string, ordinal = DEFAULT_ORDINAL): string {
  return `CREATE OR REPLACE TEMP TABLE ${QUERY_TABLE} AS SELECT row_number() OVER () AS ${escapeSqlIdentifier(ordinal)}, * FROM (${sql}) AS __query`;
}

/** One page in display order, without the internal ordinal.
 *  `$1` = limit, `$2` = offset. */
export function buildPageSql(table: string, ordinal = DEFAULT_ORDINAL): string {
  return `${buildPageProjectionSql(table, ordinal)} ORDER BY ${escapeSqlIdentifier(ordinal)} LIMIT $1 OFFSET $2`;
}

/** The page's row projection — also what `DESCRIBE` must see, so the hidden
 *  ordinal never reaches the column list. */
export function buildPageProjectionSql(table: string, ordinal = DEFAULT_ORDINAL): string {
  return `SELECT * EXCLUDE (${escapeSqlIdentifier(ordinal)}) FROM ${escapeSqlIdentifier(table)}`;
}

/** `DESCRIBE` of the page projection: columns exactly as the grid shows them. */
export function buildDescribePageSql(table: string, ordinal = DEFAULT_ORDINAL): string {
  return `DESCRIBE ${buildPageProjectionSql(table, ordinal)}`;
}

/**
 * A dataset column may already be called `__rn`. `CREATE TEMP TABLE … AS SELECT
 * row_number() AS __rn, *` would then fail (duplicate column) or, worse, rename
 * the file's own column and drop the real ordinal, so the internal name is
 * bumped until it is free.
 */
export function resolveOrdinal(columnNames: string[]): string {
  const taken = new Set(columnNames);
  let ordinal = DEFAULT_ORDINAL;
  while (taken.has(ordinal)) ordinal += "_";
  return ordinal;
}

export function buildCountSql(table: string): string {
  return `SELECT count(*) AS total FROM ${escapeSqlIdentifier(table)}`;
}

/**
 * `DESCRIBE` of a source expression such as `read_parquet('…')`: it must stay
 * unquoted, or DuckDB reads `"read_parquet('…')"` as an identifier and reports
 * the whole call as a missing table. `sourceSql` comes from `buildSourceSql`,
 * which already single-quote-escapes the URI.
 */
export function buildDescribeSourceSql(sourceSql: string): string {
  return `DESCRIBE SELECT * FROM ${sourceSql}`;
}

/** Liveness probe: the materialized table vanishes when the LRU resurrects a
 *  fresh DuckDB instance, which is when the dataset must be re-materialized. */
export function buildTableExistsSql(table: string): string {
  return `SELECT count(*) AS found FROM duckdb_tables() WHERE table_name = '${escapeSqlString(table)}'`;
}

/**
 * Statements the grid can execute. `EXPLAIN` is absent deliberately: the
 * result is materialized inside a `SELECT … FROM (<statement>)` wrapper and
 * `EXPLAIN` cannot be nested that way (Parser Error), so admitting it only
 * produced an error state.
 */
export const ALLOWED_STATEMENT_KEYWORDS = ["SELECT", "WITH", "DESCRIBE", "SUMMARIZE"] as const;

/** Keywords that mutate data or engine state. The leading-token allowlist alone
 *  is not enough: `WITH x AS (…) INSERT …` starts with an allowed token and
 *  still writes. */
export const FORBIDDEN_STATEMENT_KEYWORDS = [
  "ALTER",
  "ATTACH",
  "BEGIN",
  "CALL",
  "CHECKPOINT",
  "COMMIT",
  "COPY",
  "CREATE",
  "DELETE",
  "DETACH",
  "DROP",
  "EXPORT",
  "FORCE",
  "GRANT",
  "IMPORT",
  "INSERT",
  "INSTALL",
  "LOAD",
  "MERGE",
  "PRAGMA",
  "RESET",
  "REVOKE",
  "ROLLBACK",
  "SET",
  "TRUNCATE",
  "UPDATE",
  "USE",
  "VACUUM",
] as const;

export type StatementKeyword = (typeof ALLOWED_STATEMENT_KEYWORDS)[number];

export type StatementClassification =
  { ok: true; sql: string; keyword: StatementKeyword } | { ok: false; reason: string };

interface StatementScan {
  /** Index of the last statement separator outside quotes and comments. */
  lastSeparator: number;
  unterminated: boolean;
  /** Slice indexes of significant, non-comment characters. */
  significant: number[];
}

/** Single pass that knows about quotes and comments, so `;` or `--` inside a
 *  string literal is never read as syntax. */
function scanStatement(sql: string): StatementScan {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let lastSeparator = -1;
  const significant: number[] = [];

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const nextChar = sql[index + 1];

    if (inLineComment) {
      if (char === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && nextChar === "/") {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }
    if (inSingleQuote) {
      if (char === "'") {
        if (nextChar === "'") index += 1;
        else inSingleQuote = false;
      }
      continue;
    }
    if (inDoubleQuote) {
      if (char === '"') inDoubleQuote = false;
      continue;
    }

    if (char === "'") {
      inSingleQuote = true;
      significant.push(index);
    } else if (char === '"') {
      inDoubleQuote = true;
      significant.push(index);
    } else if (char === "-" && nextChar === "-") {
      inLineComment = true;
      index += 1;
    } else if (char === "/" && nextChar === "*") {
      inBlockComment = true;
      index += 1;
    } else if (char === ";") {
      lastSeparator = index;
      significant.push(index);
    } else if (!/\s/.test(char)) {
      significant.push(index);
    }
  }

  return {
    lastSeparator,
    unterminated: inSingleQuote || inDoubleQuote || inBlockComment,
    significant,
  };
}

/** Blanks out string literals, quoted identifiers and comments so keyword
 *  scanning never reads query text as syntax. */
export function maskSqlLiterals(sql: string): string {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let masked = "";

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const nextChar = sql[index + 1];

    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        masked += " ";
      }
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && nextChar === "/") {
        inBlockComment = false;
        index += 1;
        masked += "  ";
      }
      continue;
    }
    if (inSingleQuote) {
      if (char === "'") {
        if (nextChar === "'") {
          index += 1;
          masked += "  ";
          continue;
        }
        inSingleQuote = false;
        masked += "'";
      }
      continue;
    }
    if (inDoubleQuote) {
      if (char === '"') {
        inDoubleQuote = false;
        masked += '"';
      }
      continue;
    }

    if (char === "'") {
      inSingleQuote = true;
      masked += "'";
    } else if (char === '"') {
      inDoubleQuote = true;
      masked += '"';
    } else if (char === "-" && nextChar === "-") {
      inLineComment = true;
      index += 1;
    } else if (char === "/" && nextChar === "*") {
      inBlockComment = true;
      index += 1;
    } else {
      masked += char;
    }
  }

  return masked;
}

/** First forbidden mutating keyword in the statement, or null. */
export function findForbiddenKeyword(sql: string): string | null {
  const words =
    maskSqlLiterals(sql)
      .toUpperCase()
      .match(/[A-Z_]+/g) ?? [];
  return (
    words.find((word) => (FORBIDDEN_STATEMENT_KEYWORDS as readonly string[]).includes(word)) ?? null
  );
}

/** Strips a trailing `;` and rejects a second statement. */
export function splitSingleStatement(
  sql: string,
): { ok: true; sql: string } | { ok: false; reason: string } {
  const scan = scanStatement(sql);

  if (scan.unterminated) {
    return {
      ok: false,
      reason: "The query ends inside a quote or comment — check for a missing closing quote.",
    };
  }

  if (scan.significant.length === 0) {
    return { ok: true, sql: "" };
  }

  if (scan.lastSeparator !== -1 && scan.significant.some((index) => index > scan.lastSeparator)) {
    return { ok: false, reason: "Only one statement can be run at a time." };
  }

  const trimmed = (scan.lastSeparator === -1 ? sql : sql.slice(0, scan.lastSeparator)).trim();
  return { ok: true, sql: trimmed };
}

/** Fail-closed allowlist: the leading keyword must be a read-only statement. */
export function classifyStatement(sql: string): StatementClassification {
  const single = splitSingleStatement(sql);
  if (!single.ok) return { ok: false, reason: single.reason };
  if (!single.sql) return { ok: false, reason: "Enter a SQL query to run." };

  const leadingIndex = scanStatement(single.sql).significant[0];
  const body = leadingIndex === undefined ? "" : single.sql.slice(leadingIndex);
  const keyword = /^[A-Za-z]+/.exec(body)?.[0]?.toUpperCase();

  if (!keyword) {
    return {
      ok: false,
      reason: "The query must start with SELECT, WITH, DESCRIBE or SUMMARIZE.",
    };
  }
  if (!(ALLOWED_STATEMENT_KEYWORDS as readonly string[]).includes(keyword)) {
    return {
      ok: false,
      reason: `"${keyword}" statements are not allowed here. Start the query with SELECT, WITH, DESCRIBE or SUMMARIZE.`,
    };
  }

  const forbidden = findForbiddenKeyword(single.sql);
  if (forbidden) {
    return {
      ok: false,
      reason: `This query contains "${forbidden}". Only read-only queries are allowed in the grid.`,
    };
  }

  return { ok: true, sql: single.sql, keyword: keyword as StatementKeyword };
}

/**
 * Turns an engine message into a first line a researcher can act on; the raw
 * message stays available as the secondary line.
 */
export function describeQueryError(message: string, columns: ParquetColumn[]): string {
  const firstLine = message.split("\n")[0]?.trim() ?? "";
  const available = columns.map((column) => column.name).join(", ");

  const binderColumn = /Binder Error: Referenced column "([^"]+)" not found/i.exec(message);
  if (binderColumn) {
    return `Column "${binderColumn[1]}" does not exist. Available columns: ${available}.`;
  }

  const unknownColumn =
    /(?:Catalog|Binder) Error: (?:Column|column) with name "?([\w-]+)"? not found/i.exec(message);
  if (unknownColumn) {
    return `Column "${unknownColumn[1]}" does not exist. Available columns: ${available}.`;
  }

  const missingTable = /Catalog Error: Table with name "?([\w-]+)"? does not exist/i.exec(message);
  if (missingTable) {
    return `Table "${missingTable[1]}" does not exist. The loaded dataset is available as "${DATASET_RELATION}".`;
  }

  if (/Parser Error/i.test(message)) {
    return `The query could not be parsed. ${firstLine}`;
  }

  return firstLine || "The query failed.";
}
