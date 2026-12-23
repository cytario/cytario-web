import {
  TILE_SIZE,
  getTileBoundingBox,
  screenTileSpan,
  snapToTileGrid,
  tileZoomFor,
} from "../getTileBoundingBox";

describe("getTileBoundingBox", () => {
  test("returns correct bounding box for z=0, x=0, y=0", () => {
    const bbox = getTileBoundingBox({ z: 0, x: 0, y: 0 });
    expect(bbox).toEqual([0, 0, 512, 512]);
  });
});

describe("tileZoomFor", () => {
  test("rounds a fractional zoom up to the level deck tiles at", () => {
    expect(tileZoomFor(-4.2)).toBe(-4);
    expect(tileZoomFor(-4)).toBe(-4);
  });

  test("clamps to the layer's min/max zoom", () => {
    expect(tileZoomFor(-5, -3, 2)).toBe(-3);
    expect(tileZoomFor(5, -3, 2)).toBe(2);
  });
});

describe("screenTileSpan", () => {
  test("is the level-0 width of one on-screen tile, matching getTileBoundingBox", () => {
    // z = -4: deck's 512px tile covers 512 * 2^4 = 8192 level-0 px.
    expect(screenTileSpan(-4)).toBe(8192);
    expect(getTileBoundingBox({ z: -4, x: 1, y: 0 })[0]).toBe(8192);
  });

  test("grows with zoom-out", () => {
    expect(screenTileSpan(-2)).toBeLessThan(screenTileSpan(-5));
  });
});

describe("snapToTileGrid", () => {
  test("grows a frame outward to whole tile squares", () => {
    // A 3000×2000 frame starting at the origin spans one tile in each direction
    // at span 4096; its far edge grows to the tile boundary.
    expect(snapToTileGrid([0, 0, 3000, 2000], 4096)).toEqual([0, 0, 4096, 4096]);
  });

  test("snaps both edges of a frame that starts mid-tile", () => {
    expect(snapToTileGrid([-4000, 100, 4200, 5000], 4096)).toEqual([-4096, 0, 8192, 8192]);
  });

  test("leaves a frame already aligned to the grid unchanged", () => {
    expect(snapToTileGrid([0, 0, 8192, 4096], 4096)).toEqual([0, 0, 8192, 4096]);
  });

  test("snaps to the same grid whose squares the filters use", () => {
    expect(TILE_SIZE).toBe(256);
    expect(snapToTileGrid([1, 1, 2, 2], screenTileSpan(-4))).toEqual([0, 0, 8192, 8192]);
  });
});
