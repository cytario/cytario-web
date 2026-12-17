import { SignalRoutedTiffSource } from "../../transport/SignalRoutedTiffSource";
import { loadOmeTiffWithCredentials } from "../loadOmeTiffWithCredentials";
import type { LoadOptions } from "@cytario/plugin-api";

const blockedSource = { fetch: vi.fn(async () => [new ArrayBuffer(4)]), fileSize: 100 };
const geotiff = {
  source: blockedSource as unknown,
  getImage: async () => ({
    fileDirectory: {
      hasTag: () => false,
      loadValue: async () => undefined,
    },
  }),
};
let sourceSeenByViv: unknown;

vi.mock("geotiff", () => ({
  globals: { tags: { ImageDescription: 270 } },
  // BaseDecoder: the decoder module the loader now warms up extends it.
  BaseDecoder: class {
    async decode(buffer: ArrayBuffer) {
      return buffer;
    }
  },
  fromCustomClient: vi.fn(async () => geotiff),
}));

vi.mock("@cytario/viv", () => ({
  loadOmeTiff: vi.fn(async (_url: string, { source }: { source: typeof geotiff }) => {
    sourceSeenByViv = source.source;
    return { data: [{}, {}], metadata: { Pixels: { Type: "uint16", Channels: [] } } };
  }),
}));

describe("loadOmeTiffWithCredentials tile reads", () => {
  test("routes tile reads around geotiff's block cache and opts every level in to aborts", async () => {
    const signedFetch = vi.fn(async () => new Response(new ArrayBuffer(10), { status: 206 }));
    signedFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));

    const { data } = await loadOmeTiffWithCredentials("s3://bucket/image.ome.tif", {
      signedFetch,
    } as unknown as LoadOptions);

    expect(data.map((level) => level.supportsAbortableTileReads)).toEqual([true, true]);

    expect(sourceSeenByViv).toBeInstanceOf(SignalRoutedTiffSource);

    const controller = new AbortController();
    await (sourceSeenByViv as SignalRoutedTiffSource).fetch(
      [{ offset: 20, length: 10 }],
      controller.signal,
    );

    const [, init] = signedFetch.mock.calls.at(-1) as unknown as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // Tile reads ask for the fixed 64 KiB block holding the strip — merged,
    // deterministic range-cache keys — with a signal the read can cancel.
    expect((init.headers as Record<string, string>).Range).toBe("bytes=0-65535");
    expect(blockedSource.fetch).not.toHaveBeenCalled();
  });
});
