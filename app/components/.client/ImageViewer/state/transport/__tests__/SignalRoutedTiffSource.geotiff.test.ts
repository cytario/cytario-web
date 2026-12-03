import { fromCustomClient, writeArrayBuffer } from "geotiff";

import { SignalRoutedTiffSource } from "../SignalRoutedTiffSource";
import { SigV4TiffClient } from "../SigV4TiffClient";

// geotiff's writer emits 8-bit samples in a single strip. 1024×1024 spans
// several 64 KiB blocks, so a signal-less read reaches geotiff's block cache
// for the pixel data (the header block alone serves the open).
const pixels = Array.from({ length: 1024 * 1024 }, (_, index) => index % 251);
const file = writeArrayBuffer(pixels, { width: 1024, height: 1024 }) as ArrayBuffer;

interface LoggedRequest {
  range: string;
  signal?: AbortSignal;
}

const makeClient = (log: LoggedRequest[], delayMs = 0) => ({
  url: "memory://image.tif",
  async request({ headers, signal }: { headers?: Record<string, string>; signal?: AbortSignal }) {
    const range = headers!.Range;
    log.push({ range, signal });
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const [, startText, endText] = /bytes=(\d+)-(\d+)/.exec(range)!;
    const start = Number(startText);
    const end = Math.min(Number(endText), file.byteLength - 1);
    return {
      ok: true,
      status: 206,
      getHeader: (name: string) =>
        name.toLowerCase() === "content-range" ? `bytes ${start}-${end}/${file.byteLength}` : "",
      getData: async () => file.slice(start, end + 1),
    };
  },
});

const openRouted = async (log: LoggedRequest[], delayMs = 0) => {
  const client = makeClient(log, delayMs);
  const tiff = await fromCustomClient(client as never, { cacheSize: Number.POSITIVE_INFINITY });
  tiff.source = new SignalRoutedTiffSource(tiff.source, client);
  return tiff.getImage(0);
};

/** A client that serves the open, then fails every later request — running
 *  through geotiff's real BlockedSource, the exact stats-read path. Uses the
 *  real SigV4TiffClient so the failure is recorded the way production does. */
const openFailing = async () => {
  let failing = false;
  const signedFetch = (async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const [, startText, endText] = /bytes=(\d+)-(\d+)/.exec(range)!;
    const start = Number(startText);
    const end = Math.min(Number(endText), file.byteLength - 1);
    if (failing) {
      return new Response("denied", { status: 403 });
    }
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${file.byteLength}` },
    });
  }) as never;
  const client = new SigV4TiffClient("memory://image.tif", signedFetch);
  const tiff = await fromCustomClient(client as never, { cacheSize: Number.POSITIVE_INFINITY });
  tiff.source = new SignalRoutedTiffSource(tiff.source, client);
  const image = await tiff.getImage(0);
  failing = true;
  return image;
};

describe("SignalRoutedTiffSource with geotiff", () => {
  test("metadata reads use the block cache and pixel reads request their exact range", async () => {
    const log: LoggedRequest[] = [];
    const image = await openRouted(log);
    const metadataRequestCount = log.length;
    const controller = new AbortController();

    const rasters = await image.readRasters({ signal: controller.signal });

    expect(log.slice(0, metadataRequestCount).every(({ signal }) => !signal)).toBe(true);
    // Pixel reads carry their own signal and ask for the fixed 64 KiB
    // blocks holding the strip, not the strip's exact range.
    const pixelRequests = log.slice(metadataRequestCount);
    expect(pixelRequests.length).toBe(17);
    expect(pixelRequests[0]).toMatchObject({
      range: "bytes=0-65535",
      signal: expect.any(AbortSignal),
    });
    expect(pixelRequests.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
    expect(Array.from(rasters[0] as Uint8Array)).toEqual(pixels);
  });

  test("aborting one read leaves a concurrent read of the same bytes intact", async () => {
    const image = await openRouted([], 20);
    const abandoned = new AbortController();
    const kept = new AbortController();

    const abandonedRead = image.readRasters({
      signal: abandoned.signal,
      window: [0, 0, 1024, 512],
    });
    const keptRead = image.readRasters({
      signal: kept.signal,
      window: [0, 512, 1024, 1024],
    });
    abandoned.abort();

    await expect(abandonedRead).rejects.toMatchObject({ name: "AbortError" });
    const rasters = await keptRead;
    expect(Array.from(rasters[0] as Uint8Array)).toEqual(pixels.slice(512 * 1024));
  });

  test("a failed block read surfaces the recorded client cause, not a bare Request failed", async () => {
    const image = await openFailing();

    // Signal-less read: the stats path — through geotiff's BlockedSource,
    // which reports a failure as an AggregateError of undefined entries.
    await expect(image.readRasters()).rejects.toThrow(
      "Request failed: HTTP 403 reading memory://image.tif",
    );
  });
});
