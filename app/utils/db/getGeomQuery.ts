import type { _TileLoadProps } from "@deck.gl/geo-layers";

import { escapeSqlIdentifier } from "./escapeSqlIdentifier";
import { getTileBoundingBox } from "./getTileBoundingBox";
import {
  type OverlayClassConfig,
  type OverlayColumnsConfig,
  type OverlayGeometryAnchor,
  OVERLAY_CLASS_BIT_LIMIT,
} from "./overlayConfig";

/** TileIndex isn't re-exported from the package entry — derive it from the public props type. */
type TileIndex = _TileLoadProps["index"];

/** Polygons per tile past which the tile draws cell centroids instead. */
export const OVERLAY_POLYGON_TILE_LIMIT = 2000;

/** Level-0 side of one on-screen overlay tile — the grid the viewer tiled the
 *  viewport into. A frame query measures density against this square so its
 *  polygon-versus-centroid choice per region matches the tiles on screen. */
export interface FrameDensity {
  span: number;
}

/** WKB geometry projection, NULL once the tile exceeds the polygon cap.
 *  The renderer draws such a tile as centroids instead. */
const polygonGeomProjection = (
  geomExpression: string,
  { guarded = true, alias = "geom" }: { guarded?: boolean; alias?: string } = {},
): string =>
  guarded
    ? `CASE WHEN count(*) OVER () <= ${OVERLAY_POLYGON_TILE_LIMIT} THEN ST_AsWKB(${geomExpression}) ELSE NULL END as ${alias}`
    : `ST_AsWKB(${geomExpression}) as ${alias}`;

/**
 * A frame query returns every row of the framed rectangle from one scan, so its
 * row count is the whole frame's — not the count the viewer had in any one
 * tile, which is what the polygon cap is a budget for. Bucket the rows by the
 * on-screen tile grid the viewer drew and guard the geometry on that per-bucket
 * count: the cap still bounds one drawn region, and the capture draws as
 * polygons exactly the regions the viewer showed as polygons. Rows come out
 * ordered by bucket, so each bucket is one contiguous slice to render.
 */
const bucketFrame = (inner: string, span: number): string => {
  const bucketX = `CAST(FLOOR(x / ${span}) AS INTEGER)`;
  const bucketY = `CAST(FLOOR(y / ${span}) AS INTEGER)`;
  return /*sql*/ `
    SELECT
      id,
      CASE WHEN __bucket_rows <= ${OVERLAY_POLYGON_TILE_LIMIT} THEN __geom ELSE NULL END as geom,
      x,
      y,
      marker_bitmask
    FROM (
      SELECT
        *,
        ${bucketX} as __bucket_x,
        ${bucketY} as __bucket_y,
        count(*) OVER (PARTITION BY ${bucketX}, ${bucketY}) as __bucket_rows
      FROM (${inner})
    )
    ORDER BY __bucket_x, __bucket_y
  `;
};

function classBitExpression(cls: OverlayClassConfig, bitIndex: number): string {
  const source = escapeSqlIdentifier(cls.sourceColumn);
  const bit =
    cls.mode === "threshold"
      ? `(${source} ${cls.operator} ${cls.threshold})`
      : `CAST(${source} AS BOOLEAN)`;
  return `(CAST(${bit} AS INTEGER) << ${bitIndex})`;
}

/**
 * Build the SQL expression computing the marker bitmask: one shifted bit per
 * class, OR-ed together. Column names are quoted to handle special characters
 * (e.g. "marker_positive_pd-1"); the boolean→integer cast ensures each bit is
 * 0 or 1.
 */
function buildBitmaskExpression(markerColumns: string[]): string {
  if (markerColumns.length === 0) return "0";

  const limitedMarkers = markerColumns.slice(0, OVERLAY_CLASS_BIT_LIMIT);

  const expressions = limitedMarkers.map(
    (col, idx) => `(CAST(CAST("${col}" AS BOOLEAN) AS INTEGER) << ${idx})`,
  );

  return `(${expressions.join(" | ")})`;
}

function buildBitmaskExpressionFromClasses(classes: OverlayClassConfig[]): string {
  if (classes.length === 0) return "0";
  const limited = classes.slice(0, OVERLAY_CLASS_BIT_LIMIT);
  return `(${limited.map((cls, idx) => classBitExpression(cls, idx)).join(" | ")})`;
}

function selectColumns(columns: OverlayColumnsConfig): {
  id: string;
  geom?: string;
  x: string;
  y: string;
} {
  return {
    id: escapeSqlIdentifier(columns.id),
    geom: columns.geometry ? escapeSqlIdentifier(columns.geometry) : undefined,
    x: escapeSqlIdentifier(columns.x),
    y: escapeSqlIdentifier(columns.y),
  };
}

type Config = {
  columns: OverlayColumnsConfig;
  anchor?: OverlayGeometryAnchor;
  classes: OverlayClassConfig[];
};

/** Level-0 rectangle a query covers; derived from the tile index when omitted. */
export type QueryBounds = [number, number, number, number];

/** Geometry parsed from its stored encoding into a GEOMETRY value. */
function geomExpression(anchor: OverlayGeometryAnchor, geomColumn: string): string {
  return anchor.encoding === "wkb"
    ? `ST_GeomFromWKB(${geomColumn})`
    : `ST_GeomFromText(${geomColumn})`;
}

/** Quote a possibly-dotted column path as separate identifiers — struct
 * subfield access (`bbox.xmin`) must reach SQL as "bbox"."xmin", one quoted
 * identifier per segment, not "bbox.xmin". */
function escapeColumnPath(path: string): string {
  return path
    .split(".")
    .map((segment) => escapeSqlIdentifier(segment))
    .join(".");
}

/**
 * Geometry-anchored tile predicate + position synthesis. The covering columns
 * are plain numerics so parquet row-group statistics prune the scan; x/y
 * derive from the geometry via ST_Centroid for the rows that survive.
 */
function buildAnchoredSelect(
  s3Uri: string,
  config: Config,
  anchor: OverlayGeometryAnchor,
  geomColumn: string,
  bitmaskExpression: string,
  tileIndex: TileIndex,
  idColumn: string,
  bounds?: QueryBounds,
  projection: { guarded?: boolean; alias?: string } = {},
): string {
  const geom = geomExpression(anchor, geomColumn);
  const [minX, minY, maxX, maxY] = bounds ?? getTileBoundingBox(tileIndex);
  const c = anchor.covering;
  // Overlap prefilter (row-group pruning) + centroid ownership: a polygon
  // straddling a tile boundary would match both tiles' overlap predicate and
  // be drawn twice; the half-open centroid interval assigns it one owner tile.
  const centroidX = `ST_X(ST_Centroid(${geom}))`;
  const centroidY = `ST_Y(ST_Centroid(${geom}))`;
  const where = `
      ${escapeColumnPath(c.xmax)} >= ${minX}
      AND ${escapeColumnPath(c.xmin)} <= ${maxX}
      AND ${escapeColumnPath(c.ymax)} >= ${minY}
      AND ${escapeColumnPath(c.ymin)} <= ${maxY}
      AND ${centroidX} >= ${minX} AND ${centroidX} < ${maxX}
      AND ${centroidY} >= ${minY} AND ${centroidY} < ${maxY}`;

  return /*sql*/ `
    SELECT
      ${idColumn} as id,
      ${polygonGeomProjection(geom, projection)},
      ST_X(ST_Centroid(${geom})) as x,
      ST_Y(ST_Centroid(${geom})) as y,
      ${bitmaskExpression} AS marker_bitmask
    FROM read_parquet('${s3Uri}')
    WHERE ${where}
  `;
}
/**
 * Get geometries query based on zoom level.
 * @param markerColumns - ALL marker column names from the dataset (not just enabled ones)
 */
export function getGeomQuery(
  s3Uri: string,
  tileIndex: TileIndex,
  markerColumns: string[] = [],
  config?: Config | null,
  bounds?: QueryBounds,
  density?: FrameDensity | null,
): string {
  const [minX, minY, maxX, maxY] = bounds ?? getTileBoundingBox(tileIndex);
  const span = density && Number.isFinite(density.span) && density.span > 0 ? density.span : null;
  // With a density span the guard moves into the bucket wrapper, so the inner
  // query projects the geometry unguarded under a private name.
  const projection = span === null ? {} : { guarded: false, alias: "__geom" };
  const framed = (inner: string, hasGeometry: boolean): string =>
    span === null || !hasGeometry ? inner : bucketFrame(inner, span);

  if (config) {
    const bitmaskExpression = buildBitmaskExpressionFromClasses(config.classes);
    const { id, geom, x, y } = selectColumns(config.columns);

    if (config.anchor && geom && !config.columns.x && !config.columns.y) {
      return framed(
        buildAnchoredSelect(
          s3Uri,
          config,
          config.anchor,
          geom,
          bitmaskExpression,
          tileIndex,
          id,
          bounds,
          projection,
        ),
        true,
      );
    }

    if (!geom) {
      return framed(
        /*sql*/ `
        SELECT
          ${id} as id,
          ${x} as x,
          ${y} as y,
          ${bitmaskExpression} AS marker_bitmask
        FROM read_parquet('${s3Uri}')
        WHERE ${x} BETWEEN ${minX} AND ${maxX}
          AND ${y} BETWEEN ${minY} AND ${maxY}
      `,
        false,
      );
    }

    const geomParsed =
      config.columns.geometryEncoding === "wkb"
        ? `ST_GeomFromWKB(${geom})`
        : `ST_GeomFromText(${geom})`;

    return framed(
      /*sql*/ `
      SELECT
        ${id} as id,
        ${polygonGeomProjection(geomParsed, projection)},
        ${x} as x,
        ${y} as y,
        ${bitmaskExpression} AS marker_bitmask
      FROM read_parquet('${s3Uri}')
      WHERE ${x} BETWEEN ${minX} AND ${maxX}
        AND ${y} BETWEEN ${minY} AND ${maxY}
    `,
      true,
    );
  }

  const bitmaskExpression = buildBitmaskExpression(markerColumns);

  return framed(
    /*sql*/ `
    SELECT
      object as id,
      ${polygonGeomProjection("ST_GeomFromText(geom)", projection)},
      x,
      y,
      ${bitmaskExpression} AS marker_bitmask
    FROM read_parquet('${s3Uri}')
    WHERE x BETWEEN ${minX} AND ${maxX}
      AND y BETWEEN ${minY} AND ${maxY}
  `,
    true,
  );
}
