import { handleImageViewerHover } from "../handleImageViewerHover";

/** A tile-layer hover pick for a 4x4 tile drawn at bbox [0, 4, 4, 0]. */
const tilePick = (coordinate: [number, number], overrides: Record<string, unknown> = {}) => ({
  coordinate,
  sourceLayer: { id: "Tiled-Image-channels-0", tileSize: 4 },
  tile: {
    index: { z: 0 },
    bbox: { left: 0, top: 0, right: 4, bottom: 4 },
    content: {
      // Two channels; index 5 is the 2nd row, 2nd column (x=1, y=1).
      data: [
        new Uint16Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
        new Uint16Array(16).fill(90),
      ],
      width: 4,
      height: 4,
    },
  },
  ...overrides,
});

describe("handleImageViewerHover", () => {
  test("a tile hover pick yields every channel's intensity at the cursor", () => {
    const result = handleImageViewerHover(tilePick([1, 1]));

    expect(result?.hoverData).toEqual([5, 90]);
    expect(result?.coordinate).toEqual([1, 1]);
  });

  test("the cursor position selects the pixel, not the tile origin", () => {
    const origin = handleImageViewerHover(tilePick([0, 0]));
    const corner = handleImageViewerHover(tilePick([3, 3]));

    expect(origin?.hoverData).toEqual([0, 90]);
    expect(corner?.hoverData).toEqual([15, 90]);
  });

  test("a pick without tile content yields no readout", () => {
    expect(
      handleImageViewerHover(
        tilePick([1, 1], {
          tile: { index: { z: 0 }, bbox: { left: 0, top: 0, right: 4, bottom: 4 } },
        }),
      ),
    ).toBeNull();
  });
});
