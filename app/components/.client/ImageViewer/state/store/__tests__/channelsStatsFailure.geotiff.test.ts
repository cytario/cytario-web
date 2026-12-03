import { fromCustomClient, writeArrayBuffer } from "geotiff";

import { SignalRoutedTiffSource } from "../../transport/SignalRoutedTiffSource";
import type { Image, Loader } from "../core/ome.tif.types";
import { createViewerStore } from "../createViewerStore";

// 1024×1024 spans several 64 KiB blocks, so the stats raster read really
// reaches the transport for the pixel data.
const pixels = Array.from({ length: 1024 * 1024 }, (_, index) => index % 251);
const file = writeArrayBuffer(pixels, { width: 1024, height: 1024 }) as ArrayBuffer;

/** A loader whose client serves the open, then fails every later request 403. */
const makeFailingLoader = async (): Promise<{ loader: Loader; metadata: Image }> => {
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
  const loader = [
    {
      dtype: "Uint8",
      shape: [1, 1, 1024, 1024],
      labels: ["t", "c", "y", "x"],
      tileSize: 1024,
      getRaster: ({ signal }: { signal?: AbortSignal }) => image.readRasters({ signal }),
    },
  ] as unknown as Loader;
  const metadata = {
    ID: "Image:0",
    Pixels: {
      Type: "Uint8",
      DimensionOrder: "XYZCT",
      SizeX: 1024,
      SizeY: 1024,
      SizeC: 1,
      SizeZ: 1,
      SizeT: 1,
      PhysicalSizeXUnit: "",
      PhysicalSizeYUnit: "",
      PhysicalSizeZUnit: "",
      Channels: [{ ID: "Channel:0", Name: "DAPI" }],
    },
  } as Image;
  return { loader, metadata };
};

describe("channel stats failure through the real geotiff transport", () => {
  test("the toast names the HTTP status of the failed raster read", async () => {
    const { loader, metadata } = await makeFailingLoader();
    const showToast = vi.fn();
    const store = createViewerStore("test-viewer-stats-403", "user-a", showToast);

    store.getState().setMetadata(metadata);
    store.getState().setLoader(loader);
    store.getState().setSharedViewsLoaded(true);
    await store.getState().initChannelsState();

    await store.getState().setChannelVisibility("DAPI" as never, true);

    expect(showToast).toHaveBeenCalledWith({
      variant: "error",
      message: "Cannot compute channel statistics: Tile range request failed with status 403",
    });
  });
});
