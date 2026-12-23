import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { OVERLAY_POLYGON_TILE_LIMIT, getGeomQuery } from "../getGeomQuery";

// Runs the generated SQL against a real DuckDB: the string assertions
// elsewhere cannot tell an invalid subquery from a valid one.
const DUCKDB_DIR = path.resolve(process.cwd(), "node_modules/@duckdb/duckdb-wasm/dist");
const EXTENSION_REPO = `file://${path.resolve(process.cwd(), "public/duckdb-extensions")}`;
// The mirror is gitignored and downloaded by `npm run prebuild`, so a bare
// `npm ci` runner (the QA job) has no spatial extension to install.
const HAS_EXTENSIONS = existsSync(
  path.join(
    process.cwd(),
    "public/duckdb-extensions/v1.4.3/wasm_mvp/spatial.duckdb_extension.wasm",
  ),
);

/** Emscripten reads the wasm extension with a sync XHR, which happy-dom's
 *  XMLHttpRequest cannot serve; a file-backed shim stands in for the read. */
class FileXhr {
  url = "";
  responseType = "";
  response: ArrayBuffer | null = null;
  status = 200;

  open(_method: string, url: string) {
    this.url = url;
  }

  send() {
    const file = this.url.startsWith("file://") ? fileURLToPath(this.url) : this.url;
    const buffer = readFileSync(file);
    this.response = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  }

  addEventListener() {}
  setRequestHeader() {}
}

type Rows = { toArray: () => Record<string, unknown>[]; numRows: number };
type Connection = { query: (sql: string) => Rows };

let tempDir: string;
let parquetUri: string;
let connection: Connection;

const run = (sql: string) => connection.query(sql).toArray();

describe.skipIf(!HAS_EXTENSIONS)("the frame query executes in DuckDB", () => {
  beforeAll(async () => {
    const globalScope = globalThis as unknown as { XMLHttpRequest: unknown };
    globalScope.XMLHttpRequest = FileXhr;

    const require = createRequire(import.meta.url);
    const duckdb = require(path.join(DUCKDB_DIR, "duckdb-node-blocking.cjs"));
    const db = await duckdb.createDuckDB(
      {
        mvp: {
          mainModule: path.join(DUCKDB_DIR, "duckdb-mvp.wasm"),
          mainWorker: path.join(DUCKDB_DIR, "duckdb-node-mvp.worker.cjs"),
        },
      },
      new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING),
      duckdb.NODE_RUNTIME,
    );
    await db.instantiate();
    connection = (await db.connect()) as Connection;
    connection.query(`SET custom_extension_repository='${EXTENSION_REPO}'`);
    connection.query("INSTALL spatial; LOAD spatial;");

    tempDir = mkdtempSync(path.join(os.tmpdir(), "overlay-buckets-"));
    parquetUri = path.join(tempDir, "cells.parquet");

    // Two buckets at span 100: rows 0..99 hold three cells (sparse, polygons);
    // rows 100..199 hold the cap + 1 cells (dense, centroids).
    const denseCount = OVERLAY_POLYGON_TILE_LIMIT + 1;
    connection.query(`
      COPY (
        WITH sparse AS (
          SELECT * FROM (VALUES
            (1, 'POLYGON((0 0,10 0,10 10,0 10,0 0))', 5.0, 5.0),
            (2, 'POLYGON((20 20,30 20,30 30,20 30,20 20))', 25.0, 25.0),
            (3, 'POLYGON((40 40,50 40,50 50,40 50,40 40))', 45.0, 45.0)
          ) AS t(object, geom, x, y)
        ),
        dense AS (
          SELECT
            CAST(1000 + i AS BIGINT) AS object,
            'POLYGON((100 100,110 100,110 110,100 110,100 100))' AS geom,
            105.0 AS x,
            105.0 AS y
          FROM range(${denseCount}) t(i)
        )
        SELECT * FROM sparse UNION ALL SELECT * FROM dense
      ) TO '${parquetUri}' (FORMAT PARQUET)
    `);
  }, 60_000);

  afterAll(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("buckets rows by the on-screen tile grid and guards each bucket", () => {
    const sql = getGeomQuery(parquetUri, { z: -4, x: 0, y: 0 }, [], null, [0, 0, 200, 200], {
      span: 100,
    });
    const rows = run(sql);

    expect(rows).toHaveLength(3 + OVERLAY_POLYGON_TILE_LIMIT + 1);
    // Ordered by bucket: the sparse bucket's three cells come first, with their
    // geometry present; every dense-bucket row has its geometry nulled.
    expect(rows.slice(0, 3).every((row) => row.geom !== null)).toBe(true);
    expect(rows.slice(3).every((row) => row.geom === null)).toBe(true);
  });

  test("a live tile query keeps the whole-table guard", () => {
    const sql = getGeomQuery(parquetUri, { z: -4, x: 0, y: 0 }, [], null, [0, 0, 200, 200]);
    const rows = run(sql);

    // One table-wide count: the dense bucket's rows push every geometry null.
    expect(rows.every((row) => row.geom === null)).toBe(true);
  });

  test("the anchored path's window guard executes inside the buckets", () => {
    const sql = getGeomQuery(
      parquetUri,
      { z: -4, x: 0, y: 0 },
      [],
      {
        columns: { id: "object", geometry: "geom", x: "", y: "" },
        anchor: { encoding: "wkt", covering: { xmin: "x", xmax: "x", ymin: "y", ymax: "y" } },
        classes: [],
      },
      [0, 0, 200, 200],
      { span: 100 },
    );
    const rows = run(sql);

    expect(rows).toHaveLength(3 + OVERLAY_POLYGON_TILE_LIMIT + 1);
    expect(rows.filter((row) => row.geom !== null)).toHaveLength(3);
  });

  test("a frame with no density keeps the un-bucketed query", () => {
    const sql = getGeomQuery(parquetUri, { z: -4, x: 0, y: 0 }, [], null, [0, 0, 50, 50]);
    const rows = run(sql);

    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.geom !== null)).toBe(true);
  });
});
