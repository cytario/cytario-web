import { fromCustomClient } from "geotiff";

import { SignalRoutedTiffSource } from "../SignalRoutedTiffSource";

// A hand-built TIFF with one strip per row — the shape a stripped OME-TIFF
// (e.g. LuCa-class scans) presents to a whole-image stats read: thousands of
// single-row strips.
const width = 512;
const height = 2048;
const pixels = Uint8Array.from({ length: width * height }, (_, index) => index % 251);

interface LoggedRequest {
  range: string;
  signal?: AbortSignal;
}

/** Minimal little-endian 8-bit single-sample stripped TIFF, one strip per row.
 *  Layout: header (8) + IFD (2 + 9*12 + 4) + StripOffsets array + StripByteCounts
 *  array + pixel data. */
const buildStrippedTiff = (): ArrayBuffer => {
  const bytesPerStrip = width;
  const stripCount = height;
  const ifdOffset = 8;
  const ifdLength = 2 + 9 * 12 + 4;
  const stripOffsetsArray = ifdOffset + ifdLength;
  const stripByteCountsArray = stripOffsetsArray + stripCount * 4;
  const dataStart = stripByteCountsArray + stripCount * 4;
  const totalLength = dataStart + bytesPerStrip * stripCount;

  const buffer = new ArrayBuffer(totalLength);
  const view = new DataView(buffer);

  view.setUint16(0, 0x4949, true); // little endian
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  view.setUint16(ifdOffset, 9, true); // entry count

  // [tag, type, count, value | offset-to-value]
  const entries: Array<[number, number, number, number]> = [
    [256, 3, 1, width], // ImageWidth
    [257, 3, 1, height], // ImageLength
    [258, 3, 1, 8], // BitsPerSample
    [259, 3, 1, 1], // Compression: none
    [262, 3, 1, 1], // Photometric: BlackIsZero
    [273, 4, stripCount, stripOffsetsArray], // StripOffsets (LONG array)
    [277, 3, 1, 1], // SamplesPerPixel
    [278, 3, 1, 1], // RowsPerStrip: one row per strip
    [279, 4, stripCount, stripByteCountsArray], // StripByteCounts (LONG array)
  ];
  entries.forEach(([tag, type, count, value], index) => {
    const entryOffset = ifdOffset + 2 + index * 12;
    view.setUint16(entryOffset, tag, true);
    view.setUint16(entryOffset + 2, type, true);
    view.setUint32(entryOffset + 4, count, true);
    view.setUint32(entryOffset + 8, value, true);
  });
  // Next-IFD offset after the last entry: 0 (no more IFDs).
  view.setUint32(ifdOffset + 2 + 9 * 12, 0, true);

  for (let strip = 0; strip < stripCount; strip += 1) {
    view.setUint32(stripOffsetsArray + strip * 4, dataStart + strip * bytesPerStrip, true);
    view.setUint32(stripByteCountsArray + strip * 4, bytesPerStrip, true);
    new Uint8Array(buffer).set(
      pixels.subarray(strip * width, (strip + 1) * width),
      dataStart + strip * bytesPerStrip,
    );
  }

  return buffer;
};

const file = buildStrippedTiff();

const openRouted = async (log: LoggedRequest[]) => {
  const client = {
    url: "memory://image.tif",
    async request({ headers, signal }: { headers?: Record<string, string>; signal?: AbortSignal }) {
      const range = headers!.Range;
      log.push({ range, signal });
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
  };
  const tiff = await fromCustomClient(client as never, { cacheSize: Number.POSITIVE_INFINITY });
  tiff.source = new SignalRoutedTiffSource(tiff.source, client);
  return tiff.getImage(0);
};

describe("signal-carrying whole-image read of a stripped TIFF", () => {
  test("merges strips into few block requests, not one per strip", async () => {
    const log: LoggedRequest[] = [];
    const image = await openRouted(log);
    const stripCount = image.fileDirectory.StripOffsets?.length ?? 0;
    expect(stripCount).toBe(2048);

    const rasters = await image.readRasters({ signal: new AbortController().signal });

    expect(Array.from(rasters[0] as Uint8Array)).toEqual(Array.from(pixels));
    // The signal-carrying read fans out one request per 64 KiB block, not one
    // per strip: 1 MB of data is ~17 blocks, not 2,048 requests.
    expect(log.length).toBeLessThanOrEqual(25);
  });
});
