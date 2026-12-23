import { OVERLAY_POLYGON_TILE_LIMIT, getGeomQuery } from "../getGeomQuery";

describe("getGeomQuery", () => {
  const tileIndex = { z: 0, x: 0, y: 0 };
  const s3Uri = "s3://test-bucket/data/results.parquet";

  test("projects WKB geometry guarded by the tile's polygon count", () => {
    const markerColumns = ["marker_positive_pd-1", "marker_positive_cd4"];
    const sql = getGeomQuery(s3Uri, tileIndex, markerColumns);
    expect(sql).toContain("object as id");
    expect(sql).toContain(
      `CASE WHEN count(*) OVER () <= ${OVERLAY_POLYGON_TILE_LIMIT} THEN ST_AsWKB(ST_GeomFromText(geom)) ELSE NULL END as geom`,
    );
    expect(sql).toContain("x");
    expect(sql).toContain("y");
    expect(sql).toContain("marker_bitmask");
    expect(sql).toContain("x BETWEEN 0 AND 512");
    expect(sql).toContain("y BETWEEN 0 AND 512");
    expect(sql).not.toContain("ST_Simplify");
  });

  test("keeps the geometry projection at any zoom — density, not zoom, decides", () => {
    const markerColumns = ["marker_positive_pd-1", "marker_positive_cd4"];
    const sql = getGeomQuery(s3Uri, { z: -5, x: 0, y: 0 }, markerColumns);
    expect(sql).toContain("object as id");
    expect(sql).toContain("ST_AsWKB(ST_GeomFromText(geom))");
    expect(sql).toContain("marker_bitmask");
    expect(sql).not.toContain("BIT_OR");
  });

  test("uses x/y based filtering instead of ST_Contains", () => {
    const sql = getGeomQuery(s3Uri, tileIndex);
    expect(sql).not.toContain("ST_Contains");
    expect(sql).toContain("x BETWEEN");
    expect(sql).toContain("y BETWEEN");
  });

  test("calculates correct bounds for tile coordinates", () => {
    const sql = getGeomQuery(s3Uri, { z: 1, x: 2, y: 3 });
    expect(sql).toContain("x BETWEEN 512 AND 768");
    expect(sql).toContain("y BETWEEN 768 AND 1024");
  });

  test("embeds the S3 URI in the query", () => {
    const sql = getGeomQuery(s3Uri, tileIndex);
    expect(sql).toContain("read_parquet('s3://test-bucket/data/results.parquet')");
  });

  test("queries the given rectangle instead of the tile's own box", () => {
    const sql = getGeomQuery(s3Uri, { z: -4, x: 0, y: 0 }, [], null, [-8590, -3917, 43241, 50532]);
    expect(sql).toContain("x BETWEEN -8590 AND 43241");
    expect(sql).toContain("y BETWEEN -3917 AND 50532");
  });

  test("a frame query guards the geometry per on-screen tile bucket, not per frame", () => {
    const sql = getGeomQuery(s3Uri, { z: -4, x: 0, y: 0 }, [], null, [0, 0, 16384, 16384], {
      span: 4096,
    });

    expect(sql).toContain(
      `CASE WHEN __bucket_rows <= ${OVERLAY_POLYGON_TILE_LIMIT} THEN __geom ELSE NULL END as geom`,
    );
    expect(sql).toContain(
      "PARTITION BY CAST(FLOOR(x / 4096) AS INTEGER), CAST(FLOOR(y / 4096) AS INTEGER)",
    );
    expect(sql).not.toContain(`count(*) OVER () <= ${OVERLAY_POLYGON_TILE_LIMIT}`);
  });

  test("a live tile query keeps the whole-tile guard and no bucketing", () => {
    const sql = getGeomQuery(s3Uri, tileIndex, [], null, undefined, null);

    expect(sql).toContain(`count(*) OVER () <= ${OVERLAY_POLYGON_TILE_LIMIT}`);
    expect(sql).not.toContain("__bucket_rows");
  });
});
