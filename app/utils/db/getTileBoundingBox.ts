import { type BBox } from "geojson";

interface TileIndex {
  x: number;
  y: number;
  z: number;
}

export function getTileBoundingBox({ z, x, y }: TileIndex, tileSize: number = 256): BBox {
  const zoom = z * -1 + 1;
  const projectedTileSize = tileSize * 2 ** zoom;

  const minX = x * projectedTileSize;
  const minY = y * projectedTileSize;
  const maxX = (x + 1) * projectedTileSize;
  const maxY = (y + 1) * projectedTileSize;

  return [minX, minY, maxX, maxY];
}

/** Zoom level at which deck tiles the viewport: rounded up, then clamped to the
 *  layer's own min/max zoom — the same clamp `Tileset2D.getTileIndices` applies. */
export function tileZoomFor(zoom: number, minZoom?: number, maxZoom?: number): number {
  let z = Math.ceil(zoom);
  if (Number.isFinite(minZoom)) z = Math.max(z, Math.ceil(minZoom as number));
  if (Number.isFinite(maxZoom)) z = Math.min(z, Math.floor(maxZoom as number));
  return z;
}

/** Level-0 width of one on-screen overlay tile at a view zoom: deck tiles the
 *  viewport at `tileZoomFor(zoom)` and every tile spans this much of the slide,
 *  so a density measured against a tile is measured against this square. */
export function screenTileSpan(zoom: number, minZoom?: number, maxZoom?: number): number {
  return 256 * 2 ** (1 - tileZoomFor(zoom, minZoom, maxZoom));
}
