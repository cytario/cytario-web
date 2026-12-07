// @vitest-environment node

import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ParquetColumn } from "../getParquetSchema";
import {
  buildCountSql,
  buildDatasetMaterializationSql,
  buildDescribeSourceSql,
  buildDescribePageSql,
  buildPageSql,
  buildQueryMaterializationSql,
  buildSourceSql,
  buildTableExistsSql,
  resolveOrdinal,
  classifyStatement,
  QUERY_TABLE,
  ROW_TABLE,
} from "../gridQuery";
import type { ColumnFilter, GridSort } from "../gridQuery";
import { escapeSqlString } from "~/utils/db/escapeSqlString";

/**
 * Executes the generated SQL against a real DuckDB. Unit strings cannot catch a
 * binder error, a wrong ESCAPE clause, or a window ORDER BY that silently does
 * not order — this tier can.
 */

let instance: DuckDBInstance;
let connection: DuckDBConnection;
let directory: string;
let parquetPath: string;
let sourceSql: string;
let columns: ParquetColumn[];

const scalar = async (sql: string): Promise<unknown> => {
  const reader = await connection.runAndReadAll(sql);
  const [row] = reader.getRowObjects();
  return row ? Object.values(row)[0] : undefined;
};

const asNumber = (value: unknown): number =>
  typeof value === "bigint" ? Number(value) : Number(value);

const rows = async (sql: string) => {
  const reader = await connection.runAndReadAll(sql);
  return reader.getRowObjectsJson();
};

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "grid-query-"));
  parquetPath = path.join(directory, "results.parquet");

  instance = await DuckDBInstance.create(":memory:");
  connection = await instance.connect();

  // 300 rows: `object` deliberately out of order, so a page-local sort or a
  // lost ORDER BY is visible, plus text with a literal % and _ to escape.
  await connection.run(`
    COPY (
      SELECT
        (299 - i)::BIGINT AS object,
        (i * 1.5)::DOUBLE AS x,
        'label_' || (i % 5) || CASE WHEN i = 7 THEN '%_x' ELSE '' END AS name,
        (i % 2 = 0) AS marker_positive_cd3,
        (i % 3 = 0) AS "marker_positive_pd-1",
        CASE WHEN i = 11 THEN NULL ELSE (i % 4 = 0) END AS marker_positive_nullable
      FROM range(300) tbl(i)
    ) TO '${parquetPath}' (FORMAT PARQUET)
  `);

  sourceSql = buildSourceSql(parquetPath, "Parquet");

  const describe = await connection.runAndReadAll(buildDescribeSourceSql(sourceSql));
  columns = describe.getRowObjects().map((row) => ({
    name: String(row.column_name),
    type: String(row.column_type),
  }));
}, 60_000);

afterAll(async () => {
  connection?.closeSync();
  instance?.closeSync();
  await rm(directory, { recursive: true, force: true });
});

const materialize = async (filters: ColumnFilter[] = [], sort: GridSort | null = null) => {
  await connection.run(buildDatasetMaterializationSql({ sourceSql, filters, sort }));
};

const runPage = async (table: string, ordinal: string, limit: number, offset: number) => {
  const statement = await connection.prepare(buildPageSql(table, ordinal));
  statement.bindInteger(1, limit);
  statement.bindInteger(2, offset);
  const reader = await statement.runAndReadAll();
  statement.destroySync();
  return reader.getRowObjectsJson();
};

const page = async (limit: number, offset: number) => {
  const statement = await connection.prepare(buildPageSql(ROW_TABLE));
  statement.bindInteger(1, limit);
  statement.bindInteger(2, offset);
  const reader = await statement.runAndReadAll();
  statement.destroySync();
  return reader.getRowObjectsJson();
};

describe("real DuckDB: schema path (getGridSchema)", () => {
  test("DESCRIBE a source expression reports the file's columns", async () => {
    // getGridSchema describes `dataset.sourceSql`, a function expression rather
    // than a table name. Quoting it here would fail the DESCRIBE.
    const freshSource = buildSourceSql(parquetPath, "Parquet");
    const reader = await connection.runAndReadAll(buildDescribeSourceSql(freshSource));

    expect(reader.getRowObjects().map((row) => String(row.column_name))).toEqual([
      "object",
      "x",
      "name",
      "marker_positive_cd3",
      "marker_positive_pd-1",
      "marker_positive_nullable",
    ]);
  });

  test("the count and metadata queries the schema path runs both execute", async () => {
    const freshSource = buildSourceSql(parquetPath, "Parquet");

    expect(asNumber(await scalar(`SELECT count(*) FROM ${freshSource}`))).toBe(300);

    const metadata = await connection.runAndReadAll(
      `SELECT file_size_bytes FROM parquet_file_metadata('${escapeSqlString(parquetPath)}')`,
    );
    const [row] = metadata.getRowObjects();
    expect(asNumber(row.file_size_bytes)).toBeGreaterThan(0);
  });
});

describe("real DuckDB: materialization and paging", () => {
  test("the generated DESCRIBE reports the top-level columns", () => {
    expect(columns.map((column) => column.name)).toEqual([
      "object",
      "x",
      "name",
      "marker_positive_cd3",
      "marker_positive_pd-1",
      "marker_positive_nullable",
    ]);
  });

  test("sorting ascending pages monotonically with no duplicates or gaps", async () => {
    await materialize([], { columnId: "object", direction: "asc" });

    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(300);

    const collected: number[] = [];
    for (let offset = 0; offset < 300; offset += 40) {
      const batch = await page(40, offset);
      collected.push(...batch.map((row) => Number(row.object)));
    }

    expect(collected).toHaveLength(300);
    expect(new Set(collected).size).toBe(300);
    expect(collected[0]).toBe(0);
    expect(collected.at(-1)).toBe(299);
    expect([...collected].sort((left, right) => left - right)).toEqual(collected);
  });

  test("descending puts the maximum first — the sort is not page-local", async () => {
    await materialize([], { columnId: "object", direction: "desc" });
    const first = await page(5, 0);
    expect(Number(first[0].object)).toBe(299);
    expect(first.map((row) => Number(row.object))).toEqual([299, 298, 297, 296, 295]);
  });

  test("nulls sort last in both directions", async () => {
    await materialize([], { columnId: "marker_positive_nullable", direction: "desc" });
    const descending = await page(300, 0);
    expect(descending.at(-1)?.marker_positive_nullable).toBeNull();

    await materialize([], { columnId: "marker_positive_nullable", direction: "asc" });
    const ascending = await page(300, 0);
    expect(ascending.at(-1)?.marker_positive_nullable).toBeNull();
  });

  test("the liveness probe reports a live table and a missing one", async () => {
    await materialize();
    expect(asNumber(await scalar(buildTableExistsSql(ROW_TABLE)))).toBe(1);
    expect(asNumber(await scalar(buildTableExistsSql("no_such_table")))).toBe(0);
  });
});

describe("real DuckDB: filters", () => {
  test("boolean tri-state", async () => {
    await materialize([
      { column: "marker_positive_cd3", filter: { kind: "boolean", value: "true" } },
    ]);
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(150);

    await materialize([
      { column: "marker_positive_cd3", filter: { kind: "boolean", value: "false" } },
    ]);
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(150);

    await materialize([
      { column: "marker_positive_cd3", filter: { kind: "boolean", value: "any" } },
    ]);
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(300);
  });

  test("composed filters AND together", async () => {
    await materialize([
      { column: "marker_positive_cd3", filter: { kind: "boolean", value: "true" } },
      { column: "marker_positive_pd-1", filter: { kind: "boolean", value: "true" } },
    ]);
    // cd3 true on even i (150), pd-1 true on i % 3 == 0 (100); both → multiples of 6.
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(50);
  });

  test("a hyphenated boolean column filters through the quoted identifier", async () => {
    await materialize([
      { column: "marker_positive_pd-1", filter: { kind: "boolean", value: "true" } },
    ]);
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(100);
  });

  test("numeric operators", async () => {
    await materialize([{ column: "x", filter: { kind: "number", operator: ">=", value: "300" } }]);
    // x = i * 1.5 ≥ 300 → i ≥ 200 → 100 rows.
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(100);

    await materialize([
      {
        column: "x",
        filter: { kind: "number", operator: "between", value: "10", upperValue: "1.5" },
      },
    ]);
    // Normalized to 1.5..10 → i in {1..6} → 6 rows.
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(6);
  });

  test("VARCHAR contains treats % and _ in the input as literals", async () => {
    await materialize([{ column: "name", filter: { kind: "text", value: "%" } }]);
    // Only the one row whose label literally contains '%'.
    const matched = await rows(`SELECT name FROM ${ROW_TABLE}`);
    expect(matched).toHaveLength(1);
    expect(matched[0].name).toContain("%_x");

    await materialize([{ column: "name", filter: { kind: "text", value: "label_1" } }]);
    // A literal underscore: matches label_1 (one row per 5-cycle), not label_10.
    const underscored = await rows(`SELECT name FROM ${ROW_TABLE}`);
    expect(underscored.every((row) => String(row.name).startsWith("label_1"))).toBe(true);
    expect(underscored.length).toBe(60);
  });

  test("VARCHAR contains is case-insensitive", async () => {
    await materialize([{ column: "name", filter: { kind: "text", value: "LABEL_3" } }]);
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(60);
  });

  test("a filtered sort keeps the filtered order", async () => {
    await materialize(
      [{ column: "marker_positive_cd3", filter: { kind: "boolean", value: "true" } }],
      { columnId: "object", direction: "desc" },
    );
    // cd3 is true on even i, so object = 299 - i is odd.
    const batch = await page(5, 0);
    expect(batch.map((row) => Number(row.object))).toEqual([299, 297, 295, 293, 291]);
  });
});

describe("real DuckDB: admission refuses what text matching misses", () => {
  const admit = async (sql: string) => {
    // The grid's own gate: prepare the materialization body. DuckDB's parser
    // sees real statement boundaries, so a smuggled second statement fails here.
    try {
      const statement = await connection.prepare(buildQueryMaterializationSql(sql));
      statement.destroySync();
      return { admitted: true as const };
    } catch (error) {
      return { admitted: false as const, message: String((error as Error).message ?? error) };
    }
  };

  test.each([
    [
      "E-string breakout",
      `SELECT E'\\'' AS x) AS __query; DELETE FROM guard; CREATE TEMP TABLE z AS SELECT 1 AS y --'`,
    ],
    ["plain second statement", "SELECT 1; DELETE FROM guard"],
    ["dollar-quoted breakout", "$$a;b$$ AS s; DELETE FROM guard"],
  ])("refuses %s", async (_label, payload) => {
    await connection.run("CREATE OR REPLACE TEMP TABLE guard_at (a INTEGER)");
    await connection.run("INSERT INTO guard_at VALUES (1)");

    const outcome = await admit(payload);
    expect(outcome.admitted).toBe(false);

    // Nothing ran: the guard row is untouched.
    expect(asNumber(await scalar("SELECT count(*) FROM guard_at"))).toBe(1);
  });

  test.each([
    ["SELECT", "SELECT 1 AS ok"],
    ["WITH", "WITH x AS (SELECT 1 AS v) SELECT * FROM x"],
    ["DESCRIBE", "DESCRIBE SELECT 1 AS v"],
    ["SUMMARIZE", "SUMMARIZE SELECT 1 AS v"],
  ])("admits a legitimate %s statement", async (_label, sql) => {
    const outcome = await admit(sql);
    expect(outcome.admitted).toBe(true);
  });

  test("EXPLAIN cannot be wrapped, which is why it is not admitted", async () => {
    const outcome = await admit("EXPLAIN SELECT 1");
    expect(outcome.admitted).toBe(false);
  });

  test("DESCRIBE and SUMMARIZE yield real tabular results through the wrapper", async () => {
    await connection.run(`CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM ${sourceSql}`);

    await connection.run(buildQueryMaterializationSql("DESCRIBE SELECT * FROM data"));
    const described = await rows(`SELECT * EXCLUDE ("__rn") FROM grid_query_rows`);
    expect(Object.keys(described[0])).toContain("column_name");
    expect(described.length).toBe(6);

    await connection.run(buildQueryMaterializationSql("SUMMARIZE SELECT * FROM data"));
    const summarized = await rows(`SELECT * EXCLUDE ("__rn") FROM grid_query_rows`);
    expect(Object.keys(summarized[0])).toContain("approx_unique");
    expect(summarized.length).toBeGreaterThan(0);
  });
});

describe("real DuckDB: CSV source and null tests", () => {
  let csvSource: string;

  beforeAll(async () => {
    const csvPath = path.join(directory, "results.csv");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(csvPath, "object,x,marker_positive_cd3\n1,1.5,true\n2,,false\n3,4.5,\n");
    csvSource = buildSourceSql(csvPath, "CSV");
  });

  test("DESCRIBE works on the CSV source expression", async () => {
    const describe = await connection.runAndReadAll(buildDescribeSourceSql(csvSource));
    const columns = describe.getRowObjects().map((row) => String(row.column_name));
    expect(columns).toEqual(["object", "x", "marker_positive_cd3"]);
  });

  test("a CSV dataset materializes and pages", async () => {
    await connection.run(buildDatasetMaterializationSql({ sourceSql: csvSource }));
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(3);
    expect((await page(2, 0)).length).toBe(2);
  });

  test("the numeric null test selects rows with a missing value", async () => {
    await connection.run(
      buildDatasetMaterializationSql({
        sourceSql: csvSource,
        filters: [{ column: "x", filter: { kind: "number", operator: "is-null", value: "" } }],
      }),
    );
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(1);

    await connection.run(
      buildDatasetMaterializationSql({
        sourceSql: csvSource,
        filters: [{ column: "x", filter: { kind: "number", operator: "is-not-null", value: "" } }],
      }),
    );
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(2);
  });

  test("a numeric range compares bounds numerically", async () => {
    await connection.run(
      buildDatasetMaterializationSql({
        sourceSql: csvSource,
        filters: [
          {
            column: "object",
            filter: { kind: "number", operator: "between", value: "9", upperValue: "10" },
          },
        ],
      }),
    );
    // No object is 9..10 in a 1..3 file — but the important part is that it
    // did not throw and did not invert.
    expect(asNumber(await scalar(buildCountSql(ROW_TABLE)))).toBe(0);
  });
});

describe("real DuckDB: a file that already has __rn", () => {
  test("the resolved ordinal keeps the file column and preserves paging", async () => {
    const collidingPath = path.join(directory, "colliding.parquet");
    await connection.run(`
      COPY (
        SELECT (10 - i)::BIGINT AS __rn, i::INTEGER AS n FROM range(5) tbl(i)
      ) TO '${collidingPath}' (FORMAT PARQUET)
    `);
    const collidingSource = buildSourceSql(collidingPath, "Parquet");

    const describe = await connection.runAndReadAll(buildDescribeSourceSql(collidingSource));
    const names = describe.getRowObjects().map((row) => String(row.column_name));
    const ordinal = resolveOrdinal(names);
    expect(ordinal).toBe("__rn_");

    await connection.run(buildDatasetMaterializationSql({ sourceSql: collidingSource, ordinal }));

    // The file's own __rn ascends 6..10; paging follows the internal ordinal,
    // so rows keep file order and every page is distinct.
    const first = await runPage(ROW_TABLE, ordinal, 3, 0);
    const second = await runPage(ROW_TABLE, ordinal, 3, 3);
    expect(first.map((row) => Number(row.__rn))).toEqual([10, 9, 8]);
    expect(second.map((row) => Number(row.__rn))).toEqual([7, 6]);
  });
});

describe("real DuckDB: user SQL", () => {
  test("a result that already has __rn needs a resolved ordinal, not the default", async () => {
    // The default ordinal collides with the query's own column: DuckDB mints a
    // second one (`__rn_1`), and the page's EXCLUDE then strips the user's
    // column. Resolving the ordinal from the DESCRIBE avoids both.
    const defaultOrdinal = buildQueryMaterializationSql(`SELECT 1 AS "__rn", 'a' AS other`);
    await connection.run(defaultOrdinal);
    const collided = await connection.runAndReadAll("DESCRIBE grid_query_rows");
    expect(collided.getRowObjects().map((row) => String(row.column_name))).toEqual([
      "__rn",
      "__rn_1",
      "other",
    ]);

    const described = await connection.runAndReadAll(
      buildDescribeSourceSql(`(SELECT 1 AS "__rn", 'a' AS other) AS __probe`),
    );
    const ordinal = resolveOrdinal(described.getRowObjects().map((row) => String(row.column_name)));
    expect(ordinal).toBe("__rn_");

    await connection.run(buildQueryMaterializationSql(`SELECT 1 AS "__rn", 'a' AS other`, ordinal));
    const resolved = await connection.runAndReadAll(buildDescribePageSql(QUERY_TABLE, ordinal));
    expect(resolved.getRowObjects().map((row) => String(row.column_name))).toEqual([
      "__rn",
      "other",
    ]);
  });

  test("a scalar query result summarizes to one row", async () => {
    const statement = classifyStatement(
      "SELECT COUNT(*) FILTER (WHERE marker_positive_cd3) AS positives FROM data",
    );
    if (!statement.ok) throw new Error(statement.reason);

    await connection.run(`CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM ${sourceSql}`);
    await connection.run(buildQueryMaterializationSql(statement.sql));

    const result = await rows("SELECT * FROM grid_query_rows");
    expect(result).toHaveLength(1);
    expect(Number(result[0].positives)).toBe(150);
  });

  test("a query on the pd-1 column works only when the identifier is quoted", async () => {
    await connection.run(`CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM ${sourceSql}`);

    const quoted = classifyStatement(
      `SELECT count(*) AS n FROM data WHERE "marker_positive_pd-1" = true`,
    );
    expect(quoted.ok).toBe(true);

    const unquoted = classifyStatement(
      `SELECT count(*) AS n FROM data WHERE marker_positive_pd-1 = true`,
    );
    expect(unquoted.ok).toBe(true);
    // The allowlist passes it; the engine is the one that rejects the bare
    // hyphen — which is why the error surface must be able to explain it.
    await expect(connection.runAndReadAll(unquoted.ok ? unquoted.sql : "")).rejects.toThrow();
  });

  test("an allowed statement that writes at runtime is still rejected before execution", async () => {
    await connection.run(`CREATE TABLE guard (a INTEGER)`);
    await connection.run(`INSERT INTO guard VALUES (1)`);

    const smuggled = classifyStatement("EXPLAIN ANALYZE INSERT INTO guard VALUES (2)");
    expect(smuggled.ok).toBe(false);

    const cte = classifyStatement("WITH x AS (SELECT 2 AS v) INSERT INTO guard SELECT v FROM x");
    expect(cte.ok).toBe(false);

    expect(asNumber(await scalar("SELECT count(*) FROM guard"))).toBe(1);
  });

  test("a rejected statement never reaches the engine", async () => {
    for (const sql of [
      "UPDATE data SET object = 0",
      "PRAGMA database_list",
      "SET threads = 1",
      "ATTACH 'x.db'",
      "COPY data TO 'x.csv'",
      "INSTALL spatial",
      "DELETE FROM data",
      "SELECT 1; DELETE FROM data",
      "CREATE TABLE x AS SELECT 1",
      "LOAD httpfs",
    ]) {
      expect(classifyStatement(sql).ok).toBe(false);
    }
  });

  test("the query result's column list excludes the internal ordinal", async () => {
    await connection.run(`CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM ${sourceSql}`);
    await connection.run(buildQueryMaterializationSql("SELECT object, x FROM data"));

    // The grid describes the page projection, so `__rn` must not surface as a
    // column — it is only an ordering device.
    const describe = await connection.runAndReadAll(buildDescribePageSql("grid_query_rows"));
    expect(describe.getRowObjects().map((row) => String(row.column_name))).toEqual(["object", "x"]);

    // …and the page rows carry no `__rn` key either.
    const statement = await connection.prepare(buildPageSql("grid_query_rows"));
    statement.bindInteger(1, 5);
    statement.bindInteger(2, 0);
    const reader = await statement.runAndReadAll();
    statement.destroySync();
    expect(Object.keys(reader.getRowObjectsJson()[0])).toEqual(["object", "x"]);
  });

  test("a scalar query result is a single column and a single row", async () => {
    await connection.run(`CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM ${sourceSql}`);
    await connection.run(
      buildQueryMaterializationSql("SELECT COUNT(*) FILTER (WHERE marker_positive_cd3) FROM data"),
    );

    const describe = await connection.runAndReadAll(buildDescribePageSql("grid_query_rows"));
    const columns = describe.getRowObjects().map((row) => ({
      name: String(row.column_name),
      type: String(row.column_type),
    }));
    const resultRows = await rows("SELECT * EXCLUDE (__rn) FROM grid_query_rows");

    // What the grid's scalar detector keys on: one column, one row.
    expect(columns).toHaveLength(1);
    expect(columns[0].type).toBe("BIGINT");
    expect(resultRows).toHaveLength(1);
    expect(Number(resultRows[0][columns[0].name])).toBe(150);
  });

  test("a DOUBLE column round-trips its fraction through the page read", async () => {
    await connection.run(
      buildQueryMaterializationSql(`SELECT 4099.0::DOUBLE AS a, 2527.5214767456055::DOUBLE AS b`),
    );
    const resultRows = await rows("SELECT * EXCLUDE (__rn) FROM grid_query_rows");

    expect(resultRows[0].a).toBe(4099);
    expect(resultRows[0].b).toBe(2527.5214767456055);
  });

  test("an empty query result still has columns from DESCRIBE", async () => {
    await connection.run(`CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM ${sourceSql}`);
    await connection.run(
      buildQueryMaterializationSql("SELECT object, x FROM data WHERE object < 0"),
    );

    expect(await rows("SELECT * FROM grid_query_rows")).toHaveLength(0);

    const describe = await connection.runAndReadAll("DESCRIBE SELECT * FROM grid_query_rows");
    expect(
      describe.getRowObjects().map((row: Record<string, unknown>) => String(row.column_name)),
    ).toEqual(["__rn", "object", "x"]);
  });
});
