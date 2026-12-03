import { fromCustomClient, writeArrayBuffer } from "geotiff";

import type { Loader } from "../../state/store/core/ome.tif.types";
import { SignalRoutedTiffSource } from "../../state/transport/SignalRoutedTiffSource";
import { getSelectionStats } from "../getSelectionStats";

// 1024×1024 spans several 64 KiB blocks, so the stats raster read really
// reaches the transport for the pixel data.
const pixels = Array.from({ length: 1024 * 1024 }, (_, index) => index % 251);
const file = writeArrayBuffer(pixels, { width: 1024, height: 1024 }) as ArrayBuffer;

/** A loader whose client serves the open, then fails every later request 403. */
const makeFailingLoader = async (): Promise<Loader> => {
  let failing = false;
  const client = {
    url: "memory://image.tif",
    async request({ headers }: { headers?: Record<string, string> }) {
      const range = headers!.Range;
      const [, startText, endText] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(startText);
      const end = Math.min(Number(endText), file.byteLength - 1);
      if (failing) {
        return {
          ok: false,
          status: 403,
          getHeader: () => "",
          getData: async () => new ArrayBuffer(0),
        };
      }
      return {
        ok: true,
        status: 206,
        getHeader: (name: string) =>
          name.toLowerCase() === "content-range" ? `bytes ${start}-${end}/${file.byteLength}` : "",
        getData: async () => file.slice(start, end + 1),
      };
    },
  };
  const tiff = await fromCustomClient(client as never, { cacheSize: Number.POSITIVE_INFINITY });
  tiff.source = new SignalRoutedTiffSource(tiff.source, client);
  const image = await tiff.getImage(0);
  failing = true;
  return [
    {
      dtype: "Uint8",
      shape: [1, 1, 1024, 1024],
      labels: ["t", "c", "y", "x"],
      tileSize: 1024,
      getRaster: ({ signal }: { signal?: AbortSignal }) => image.readRasters({ signal }),
    },
  ] as unknown as Loader;
};

describe("getSelectionStats() through the real geotiff transport", () => {
  test("a failed raster read names the HTTP status", async () => {
    const loader = await makeFailingLoader();

    await expect(
      getSelectionStats({
        loader,
        selection: { c: 0, x: 0, y: 0, z: 0, t: 0 },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Tile range request failed with status 403");
  });
});
