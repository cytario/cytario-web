import { OrthographicViewport } from "@deck.gl/core";
import { describe, expect, test } from "vitest";

import { SingleFrameTileset, frameBoundsOf } from "../SingleFrameTileset";

/** A framed viewport: 1024×512 CSS px at zoom -4 around the given target. */
const viewportAround = (target: [number, number]) =>
  new OrthographicViewport({
    width: 1024,
    height: 512,
    target: [target[0], target[1], 0],
    zoom: -4,
  });

const tileset = (options: Record<string, unknown> = {}) =>
  new SingleFrameTileset({ getTileData: () => null, ...options });

describe("SingleFrameTileset", () => {
  test("selects one tile covering the whole viewport", () => {
    const viewport = viewportAround([0, 0]);
    const frame = tileset();
    frame.update(viewport);

    const indices = frame.getTileIndices({ viewport, zRange: null });

    expect(indices).toEqual([{ x: 0, y: 0, z: -4 }]);
  });

  test("stays empty when the viewport would select nothing", () => {
    const viewport = viewportAround([0, 0]);
    const frame = tileset({ minZoom: 10, maxZoom: 20 });
    frame.update(viewport);

    const indices = frame.getTileIndices({ viewport, zRange: null, minZoom: 10, maxZoom: 20 });

    expect(indices).toEqual([]);
  });

  test("reports the frame as the tile's bbox, so culling keeps it", () => {
    const viewport = viewportAround([4096, 2048]);
    const frame = tileset();
    frame.update(viewport);

    const [minX, minY, maxX, maxY] = viewport.getBounds() as number[];
    expect(frame.getTileMetadata()).toEqual({
      bbox: { left: minX, top: minY, right: maxX, bottom: maxY },
    });
  });

  test("keys the tile on the frame, so a new frame cannot reuse the old bbox", () => {
    const first = tileset();
    first.update(viewportAround([0, 0]));
    const firstId = first.getTileId({ x: 0, y: 0, z: -4 });

    const second = tileset();
    second.update(viewportAround([8192, 0]));
    const secondId = second.getTileId({ x: 0, y: 0, z: -4 });

    expect(firstId).not.toEqual(secondId);
    expect(firstId).toContain("-4-");
  });
});

describe("frameBoundsOf", () => {
  test("reads the level-0 rectangle out of a non-geospatial tile bbox", () => {
    expect(frameBoundsOf({ left: 10, top: 20, right: 30, bottom: 40 })).toEqual([10, 20, 30, 40]);
  });

  test("returns null for a geospatial bbox, which has no level-0 rectangle", () => {
    expect(frameBoundsOf({ west: 10, north: 20, east: 30, south: 40 })).toBeNull();
  });

  test("returns null when the bbox is missing", () => {
    expect(frameBoundsOf(undefined)).toBeNull();
  });
});
