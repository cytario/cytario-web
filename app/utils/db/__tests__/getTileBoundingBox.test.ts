import { getTileBoundingBox, screenTileSpan, tileZoomFor } from "../getTileBoundingBox";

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
