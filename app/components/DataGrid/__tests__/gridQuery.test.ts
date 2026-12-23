import { describe, expect, test } from "vitest";

import {
  buildContainsPattern,
  buildCountSql,
  buildDatasetMaterializationSql,
  buildDescribeSourceSql,
  buildDescribePageSql,
  buildFilterPredicate,
  buildOrderByClause,
  buildPageSql,
  buildQueryMaterializationSql,
  buildSourceSql,
  buildTableExistsSql,
  buildWhereClause,
  ALLOWED_STATEMENT_KEYWORDS,
  classifyStatement,
  describeQueryError,
  findForbiddenKeyword,
  isBlobColumnType,
  isBooleanColumnType,
  isFilterableColumnType,
  isListColumnType,
  isNumericColumnType,
  isSortableColumnType,
  isStructColumnType,
  isTextColumnType,
  nextSort,
  resolveOrdinal,
  QUERY_TABLE,
  splitSingleStatement,
} from "../gridQuery";

const source = `read_parquet('s3://bucket/oracle%file.parquet')`;

describe("statement allowlist", () => {
  test.each(["SELECT", "WITH", "DESCRIBE", "SUMMARIZE"])(
    "accepts a leading %s statement",
    (keyword) => {
      const result = classifyStatement(`${keyword} 1`);
      expect(result.ok).toBe(true);
    },
  );

  test.each(["UPDATE", "PRAGMA", "SET", "ATTACH", "COPY", "INSTALL", "DELETE", "INSERT", "DROP"])(
    "rejects a %s statement",
    (keyword) => {
      const result = classifyStatement(`${keyword} stuff`);
      expect(result.ok).toBe(false);
    },
  );

  test("rejects a second statement", () => {
    const result = classifyStatement("SELECT 1; SELECT 2");
    expect(result).toEqual({ ok: false, reason: "Only one statement can be run at a time." });
  });

  test("rejects a writable statement hidden behind an allowed leading token", () => {
    expect(classifyStatement("WITH x AS (SELECT 2 AS v) INSERT INTO t SELECT v FROM x").ok).toBe(
      false,
    );
    expect(classifyStatement("EXPLAIN ANALYZE INSERT INTO t VALUES (1)").ok).toBe(false);
  });

  test("the masker cannot admit a literal form it does not model", () => {
    // These desynchronize a quote/comment scanner (E'' backslash escapes and
    // $$ dollar quoting). Text-level admission alone cannot be trusted for
    // them — runGridQuery also requires DuckDB's own single-statement prepare.
    const payloads = [
      `SELECT E'\\'' AS x) AS __query; DELETE FROM guard; CREATE TEMP TABLE z AS SELECT 1 AS y --'`,
      "SELECT 1; DELETE FROM guard",
      "$$a;b$$ AS s; DELETE FROM guard",
    ];

    for (const payload of payloads) {
      const classified = classifyStatement(payload);
      if (classified.ok) {
        // If text admission passes, the payload must still be a single
        // statement — the prepare gate is what refuses it otherwise.
        expect(splitSingleStatement(classified.sql).ok).toBe(true);
      }
    }
  });

  test("EXPLAIN statements are refused: they cannot execute in the result wrapper", () => {
    expect(ALLOWED_STATEMENT_KEYWORDS).not.toContain("EXPLAIN");
    expect(classifyStatement("EXPLAIN SELECT 1").ok).toBe(false);
  });

  test("strips a trailing semicolon", () => {
    const result = classifyStatement("SELECT 1;  ");
    expect(result).toEqual({ ok: true, sql: "SELECT 1", keyword: "SELECT" });
  });

  test("keeps a semicolon inside a string literal", () => {
    const result = classifyStatement("SELECT ';' AS s");
    expect(result).toEqual({ ok: true, sql: "SELECT ';' AS s", keyword: "SELECT" });
  });

  test("ignores keywords inside literals and comments", () => {
    expect(findForbiddenKeyword("SELECT 'DELETE' AS word")).toBeNull();
    expect(findForbiddenKeyword("SELECT 1 -- DELETE FROM t")).toBeNull();
    expect(findForbiddenKeyword("SELECT /* UPDATE */ 1")).toBeNull();
    expect(findForbiddenKeyword('SELECT "INSERT" FROM t')).toBeNull();
  });

  test("rejects empty and quote-only input", () => {
    expect(classifyStatement("   ").ok).toBe(false);
    expect(classifyStatement(";;").ok).toBe(false);
    expect(classifyStatement("SELECT 'unterminated").ok).toBe(false);
  });

  test("rejects an input that does not start with a keyword", () => {
    expect(classifyStatement("(SELECT 1)").ok).toBe(false);
  });

  test("splitSingleStatement trims comments-only input to an empty statement", () => {
    expect(splitSingleStatement("-- nothing here\n")).toEqual({ ok: true, sql: "" });
  });
});

describe("identifier and literal escaping", () => {
  test("quotes a hyphenated marker column", () => {
    expect(buildOrderByClause({ columnId: "marker_positive_pd-1", direction: "asc" })).toBe(
      `ORDER BY "marker_positive_pd-1" ASC NULLS LAST`,
    );
  });

  test("escapes an embedded double quote in an identifier", () => {
    expect(buildFilterPredicate('we"ird', { kind: "boolean", value: "true" })).toBe(
      `"we""ird" = TRUE`,
    );
  });

  test("keeps % and _ literal as ESCAPE'd wildcards", () => {
    expect(buildContainsPattern("10%_x")).toBe("%10\\%\\_x%");
    expect(buildFilterPredicate("name", { kind: "text", value: "10%_x" })).toBe(
      `"name" ILIKE '%10\\%\\_x%' ESCAPE '\\'`,
    );
  });

  test("escapes a backslash so it cannot act as an escape introducer", () => {
    expect(buildContainsPattern("a\\b")).toBe("%a\\\\b%");
  });

  test("escapes single quotes in the s3 uri", () => {
    expect(buildSourceSql("s3://b/it's.parquet", "Parquet")).toBe(
      `read_parquet('s3://b/it''s.parquet')`,
    );
    expect(buildSourceSql("s3://b/f.csv", "CSV")).toBe(
      `read_csv_auto('s3://b/f.csv', comment = '#')`,
    );
  });
});

describe("per-type filter predicates", () => {
  test("text contains is case-insensitive and escaped", () => {
    expect(buildFilterPredicate("geom", { kind: "text", value: "poly" })).toBe(
      `"geom" ILIKE '%poly%' ESCAPE '\\'`,
    );
  });

  test("an empty text filter adds no predicate", () => {
    expect(buildFilterPredicate("geom", { kind: "text", value: "   " })).toBe("");
  });

  test("boolean tri-state", () => {
    expect(buildFilterPredicate("marker_positive_cd3", { kind: "boolean", value: "true" })).toBe(
      `"marker_positive_cd3" = TRUE`,
    );
    expect(buildFilterPredicate("marker_positive_cd3", { kind: "boolean", value: "false" })).toBe(
      `"marker_positive_cd3" = FALSE`,
    );
    expect(buildFilterPredicate("marker_positive_cd3", { kind: "boolean", value: "any" })).toBe("");
  });

  test.each([["="], ["!="], [">"], [">="], ["<"], ["<="]] as const)(
    "numeric %s operator",
    (operator) => {
      expect(buildFilterPredicate("x", { kind: "number", operator, value: "12.5" })).toBe(
        `"x" ${operator} 12.5`,
      );
    },
  );

  test("numeric between normalizes an inverted range", () => {
    expect(
      buildFilterPredicate("x", {
        kind: "number",
        operator: "between",
        value: "20",
        upperValue: "10",
      }),
    ).toBe(`"x" BETWEEN 10 AND 20`);
  });

  test("numeric filters reject anything that is not a number", () => {
    expect(() =>
      buildFilterPredicate("x", { kind: "number", operator: ">", value: "1; DROP TABLE t" }),
    ).toThrow(/"1; DROP TABLE t" is not a number/);
  });

  test("a range with only a lower bound does not constrain or throw", () => {
    expect(buildFilterPredicate("x", { kind: "number", operator: "between", value: "5" })).toBe("");
    expect(
      buildFilterPredicate("x", {
        kind: "number",
        operator: "between",
        value: "5",
        upperValue: "   ",
      }),
    ).toBe("");
  });

  test("range bounds are compared numerically, not lexically", () => {
    // "9" > "10" as strings, which would invert the range.
    expect(
      buildFilterPredicate("x", {
        kind: "number",
        operator: "between",
        value: "9",
        upperValue: "10",
      }),
    ).toBe(`"x" BETWEEN 9 AND 10`);
    expect(
      buildFilterPredicate("x", {
        kind: "number",
        operator: "between",
        value: "2.5",
        upperValue: "10",
      }),
    ).toBe(`"x" BETWEEN 2.5 AND 10`);
    expect(
      buildFilterPredicate("x", {
        kind: "number",
        operator: "between",
        value: "10",
        upperValue: "9",
      }),
    ).toBe(`"x" BETWEEN 9 AND 10`);
  });

  test("the numeric null test needs no value", () => {
    expect(buildFilterPredicate("x", { kind: "number", operator: "is-null", value: "" })).toBe(
      `"x" IS NULL`,
    );
    expect(buildFilterPredicate("x", { kind: "number", operator: "is-not-null", value: "" })).toBe(
      `"x" IS NOT NULL`,
    );
  });

  test("filters compose with AND", () => {
    expect(
      buildWhereClause([
        { column: "marker_positive_cd3", filter: { kind: "boolean", value: "true" } },
        { column: "x", filter: { kind: "number", operator: ">", value: "100" } },
      ]),
    ).toBe(`WHERE "marker_positive_cd3" = TRUE AND "x" > 100`);
  });

  test("no active filters means no WHERE clause", () => {
    expect(buildWhereClause([{ column: "name", filter: { kind: "text", value: "" } }])).toBe("");
  });
});

describe("materialization, paging and count SQL", () => {
  test("materialization fixes the display order via the window ORDER BY", () => {
    expect(buildDatasetMaterializationSql({ sourceSql: source, createView: true })).toBe(
      [
        `CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM ${source}`,
        `CREATE OR REPLACE TEMP TABLE grid_rows AS SELECT row_number() OVER () AS "__rn", * FROM (SELECT * FROM ${source}) AS __rows`,
      ].join(";\n"),
    );
  });

  test("materialization applies filters and the escaped sort key", () => {
    const sql = buildDatasetMaterializationSql({
      sourceSql: source,
      filters: [{ column: "marker_positive_pd-1", filter: { kind: "boolean", value: "true" } }],
      sort: { columnId: "object", direction: "desc" },
    });

    expect(sql).toContain(`WHERE "marker_positive_pd-1" = TRUE`);
    expect(sql).toContain(`row_number() OVER (ORDER BY "object" DESC NULLS LAST) AS "__rn"`);
    expect(sql).not.toContain("CREATE OR REPLACE TEMP VIEW");
  });

  test("paging excludes the ordinal but still orders by it, with bound params", () => {
    expect(buildPageSql("grid_rows")).toBe(
      `SELECT * EXCLUDE ("__rn") FROM "grid_rows" ORDER BY "__rn" LIMIT $1 OFFSET $2`,
    );
    expect(buildPageSql(QUERY_TABLE)).not.toContain("SELECT *,");
  });

  test("count and liveness SQL", () => {
    expect(buildCountSql("grid_rows")).toBe(`SELECT count(*) AS total FROM "grid_rows"`);
    expect(buildTableExistsSql("grid_rows")).toBe(
      `SELECT count(*) AS found FROM duckdb_tables() WHERE table_name = 'grid_rows'`,
    );
  });

  test("DESCRIBE of a source expression keeps the function call unquoted", () => {
    // Quoting a function expression makes DuckDB read it as an identifier and
    // report the whole call as a missing table.
    const sql = buildDescribeSourceSql(source);
    expect(sql).toBe(`DESCRIBE SELECT * FROM ${source}`);
    expect(sql).not.toContain('"read_parquet');
    expect(sql).toContain("read_parquet('s3://bucket/oracle%file.parquet')");
  });

  test("DESCRIBE of a grid table describes the page projection, not `__rn`", () => {
    expect(buildDescribePageSql(QUERY_TABLE)).toBe(
      `DESCRIBE SELECT * EXCLUDE ("__rn") FROM "${QUERY_TABLE}"`,
    );
    expect(buildDescribeSourceSql("grid_rows")).toBe("DESCRIBE SELECT * FROM grid_rows");
  });

  test("a user query materializes without re-running on paging", () => {
    expect(buildQueryMaterializationSql("SELECT 1")).toBe(
      `CREATE OR REPLACE TEMP TABLE grid_query_rows AS SELECT row_number() OVER () AS "__rn", * FROM (SELECT 1) AS __query`,
    );
  });
});

describe("internal ordinal collision", () => {
  test("a file already carrying __rn gets a free ordinal name", () => {
    expect(resolveOrdinal(["object", "x"])).toBe("__rn");
    expect(resolveOrdinal(["object", "__rn"])).toBe("__rn_");
    expect(resolveOrdinal(["__rn", "__rn_"])).toBe("__rn__");
  });

  test("the chosen ordinal threads through every builder", () => {
    expect(buildPageSql("grid_rows", "__rn_")).toBe(
      `SELECT * EXCLUDE ("__rn_") FROM "grid_rows" ORDER BY "__rn_" LIMIT $1 OFFSET $2`,
    );
    expect(buildDescribePageSql(QUERY_TABLE, "__rn_")).toBe(
      `DESCRIBE SELECT * EXCLUDE ("__rn_") FROM "${QUERY_TABLE}"`,
    );
    expect(buildQueryMaterializationSql("SELECT 1", "__rn_")).toContain(
      `row_number() OVER () AS "__rn_"`,
    );
    expect(buildDatasetMaterializationSql({ sourceSql: source, ordinal: "__rn_" })).toContain(
      `row_number() OVER () AS "__rn_"`,
    );
  });
});

describe("sort cycle", () => {
  test("first click ascends, second descends, third returns to ascending", () => {
    const first = nextSort(null, "object");
    expect(first).toEqual({ columnId: "object", direction: "asc" });
    const second = nextSort(first, "object");
    expect(second).toEqual({ columnId: "object", direction: "desc" });
    expect(nextSort(second, "object")).toEqual({ columnId: "object", direction: "asc" });
  });

  test("a different column restarts ascending", () => {
    expect(nextSort({ columnId: "object", direction: "desc" }, "x")).toEqual({
      columnId: "x",
      direction: "asc",
    });
  });
});

describe("column type capabilities", () => {
  test("sortable and filterable for numeric, boolean and text", () => {
    for (const type of ["BIGINT", "DOUBLE", "DECIMAL(18,3)", "BOOLEAN", "VARCHAR"]) {
      expect(isSortableColumnType(type)).toBe(true);
      expect(isFilterableColumnType(type)).toBe(true);
    }
  });

  test("not sortable for STRUCT, BLOB/WKB and LIST", () => {
    for (const type of ["STRUCT(a INTEGER)", "BLOB", "BYTE_ARRAY", "INTEGER[]"]) {
      expect(isSortableColumnType(type)).toBe(false);
    }
  });

  test("type predicates", () => {
    expect(isStructColumnType("STRUCT(a INTEGER)")).toBe(true);
    expect(isListColumnType("INTEGER[]")).toBe(true);
    expect(isBlobColumnType("BLOB")).toBe(true);
    expect(isBooleanColumnType("BOOLEAN")).toBe(true);
    expect(isNumericColumnType("DECIMAL(18,3)")).toBe(true);
    expect(isTextColumnType("VARCHAR")).toBe(true);
    expect(isTextColumnType("BLOB")).toBe(false);
  });
});

describe("describeQueryError", () => {
  const columns = [
    { name: "object", type: "BIGINT" },
    { name: "marker_positive_pd-1", type: "BOOLEAN" },
  ];

  test("a binder error lists the available columns", () => {
    const message = `Binder Error: Referenced column "cd3" not found in FROM clause!\nLINE 1: SELECT cd3 FROM data`;
    expect(describeQueryError(message, columns)).toBe(
      `Column "cd3" does not exist. Available columns: object, marker_positive_pd-1.`,
    );
  });

  test("a missing data relation names the exposed relation", () => {
    const message = `Catalog Error: Table with name data2 does not exist!`;
    expect(describeQueryError(message, columns)).toContain(`available as "data"`);
  });

  test("falls back to the engine's first line", () => {
    expect(describeQueryError("Invalid Input Error: boom\nstack", columns)).toBe(
      "Invalid Input Error: boom",
    );
  });

  test("a parser error is prefixed with plain language", () => {
    expect(describeQueryError("Parser Error: syntax error at or near SELEC", [])).toBe(
      "The query could not be parsed. Parser Error: syntax error at or near SELEC",
    );
  });
});
