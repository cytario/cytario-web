import { Loader } from "../../state/store/core/ome.tif.types";
import { getSelectionStats } from "../getSelectionStats";

const mockData = new Uint16Array(2 ** 16);
for (let i = 0; i < mockData.length; i++) {
  mockData[i] = i;
}
const mockLoader = {
  dtype: "Uint16",
  getRaster: vi.fn(
    () => new Promise((resolve) => resolve({ data: mockData, width: 1024, height: 1024 })),
  ),
} as unknown as Loader[number];

describe("getSelectionStats()", () => {
  test("returns correct stats for a full-range 16-bit ramp", async () => {
    expect(
      await getSelectionStats({
        loader: [mockLoader],
        selection: { c: 0, x: 0, y: 0, z: 0, t: 0 },
      }),
    ).toEqual({
      domain: [0, 65535],
      contrastLimits: [45874, 65528],
      histogram: expect.any(Array),
    });
  });

  test("forwards the signal to the raster read", async () => {
    const controller = new AbortController();

    await getSelectionStats({
      loader: [mockLoader],
      selection: { c: 0, x: 0, y: 0, z: 0, t: 0 },
      signal: controller.signal,
    });

    expect(mockLoader.getRaster).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  test("rejects a released (empty) loader instead of dereferencing undefined", async () => {
    await expect(
      getSelectionStats({
        loader: [],
        selection: { c: 0, x: 0, y: 0, z: 0, t: 0 },
      }),
    ).rejects.toThrow("Cannot read channel stats without a loaded image level");
  });
});
