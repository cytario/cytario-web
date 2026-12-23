import type { Viewport } from "@deck.gl/core";
import { _Tileset2D } from "@deck.gl/geo-layers";

/** One tile covering the whole viewport: a static surface never pans, and a
 *  tile grid would only multiply full scans of the parquet. */
export class SingleFrameTileset extends _Tileset2D {
  private frameBounds: [number, number, number, number] = [0, 0, 0, 0];

  update(viewport: Viewport, opts?: Parameters<_Tileset2D["update"]>[1]): number {
    this.frameBounds = viewport.getBounds() as [number, number, number, number];
    return super.update(viewport, opts);
  }

  /** The one tile, at the zoom level the viewport would have tiled at, so a
   *  frame renders what the same view would have tiled on screen. */
  getTileIndices(opts: Parameters<_Tileset2D["getTileIndices"]>[0]) {
    const indices = super.getTileIndices(opts);
    if (indices.length === 0) return indices;
    return [{ x: 0, y: 0, z: indices[0].z }];
  }

  /** Keyed on the frame: deck reuses a cached tile's metadata (the bbox), so a
   *  new frame at the same zoom would otherwise query the previous rectangle. */
  getTileId(index: Parameters<_Tileset2D["getTileId"]>[0]) {
    return `${index.z}-${this.frameBounds.join(",")}`;
  }

  /** The frame is the whole world: culling must never drop the one tile. */
  getTileMetadata() {
    const [minX, minY, maxX, maxY] = this.frameBounds;
    return { bbox: { left: minX, top: minY, right: maxX, bottom: maxY } };
  }
}

/** Level-0 rectangle of a non-geospatial tile bbox, or null for a geo box. */
export const frameBoundsOf = (bbox: unknown): [number, number, number, number] | null => {
  const { left, top, right, bottom } = (bbox ?? {}) as {
    left?: number;
    top?: number;
    right?: number;
    bottom?: number;
  };
  if (left === undefined || top === undefined || right === undefined || bottom === undefined) {
    return null;
  }
  return [left, top, right, bottom];
};
