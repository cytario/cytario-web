import { fromCustomClient, writeArrayBuffer } from "geotiff";
import { decompress } from "lzw-tiff-decoder";

import { registerDecoders } from "../registerDecoders";

// happy-dom has no Web Workers: the stub worker decodes synchronously in the
// main thread, which serves the test — the pool's queue logic (the thing
// under test) is identical.
vi.stubGlobal(
  "Worker",
  class {
    private listeners = new Map<string, ((event: never) => void)[]>();

    addEventListener(type: string, listener: (event: never) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }

    private dispatch(type: string, event: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) {
        (listener as unknown as (e: unknown) => void)(event);
      }
    }

    constructor() {
      queueMicrotask(() => this.dispatch("message", { data: { ready: true } }));
    }

    postMessage(message: { taskId: string; buffer: ArrayBuffer; maxUncompressedSize: number }) {
      queueMicrotask(async () => {
        const decoded = await decompress(
          new Uint8Array(message.buffer),
          message.maxUncompressedSize,
        );
        this.dispatch("message", {
          data: { taskId: message.taskId, result: decoded.buffer, error: null },
        });
      });
    }

    terminate() {
      // Intentional no-op.
    }
  },
);

/**
 * A warm cache serves an entire stripped level in one burst — a 1,080-row
 * level is ~1,000+ strips — and geotiff submits one decode task per strip
 * through Promise.all. This test proves the decode pool absorbs that burst
 * (the old task-count cap rejected everything past 128 tasks, so channels
 * after the first never initialised).
 */

/** Literal-only TIFF LZW: CLEAR, every byte as its own code, EOI. */
const lzwEncode = (data: Uint8Array): Uint8Array => {
  const codes: number[] = [256, ...data, 257];
  let bits = 0;
  let bitCount = 0;
  const bytes: number[] = [];
  const codeWidth = 9;
  for (const code of codes) {
    bits = (bits << codeWidth) | code;
    bitCount += codeWidth;
    while (bitCount >= 8) {
      bytes.push((bits >> (bitCount - 8)) & 0xff);
      bitCount -= 8;
    }
  }
  if (bitCount > 0) {
    bytes.push((bits << (8 - bitCount)) & 0xff);
  }
  return new Uint8Array(bytes);
};

/**
 * Builds a one-sample uint8 TIFF whose rows are split into `stripCount`
 * LZW strips — the storage shape of the slide that exposed the burst.
 */
const buildStrippedTiff = (width: number, stripCount: number, rowsPerStrip: number) => {
  const strips: Uint8Array[] = [];
  const offsets: number[] = [];
  const counts: number[] = [];

  // TIFF layout: header (8) + IFD. Write strips first to know their sizes,
  // then assemble: header, strip data, then the IFD pointing at them.
  for (let strip = 0; strip < stripCount; strip += 1) {
    const row = new Uint8Array(width * rowsPerStrip);
    for (let index = 0; index < row.length; index += 1) {
      row[index] = (strip + index) % 251;
    }
    strips.push(lzwEncode(row));
  }

  const entries = 12; // tags below
  const ifdOffset = 8;
  const ifdSize = 2 + entries * 12 + 4;
  const stripDataBegin = ifdOffset + ifdSize;
  let stripDataOffset = stripDataBegin;
  for (const strip of strips) {
    offsets.push(stripDataOffset);
    counts.push(strip.byteLength);
    stripDataOffset += strip.byteLength;
  }
  const offsetsFieldOffset = stripDataOffset;
  const countsFieldOffset = offsetsFieldOffset + offsets.length * 4;
  const total = countsFieldOffset + counts.length * 4;

  const buffer = new ArrayBuffer(total);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // Little-endian classic TIFF header.
  view.setUint16(0, 0x4949, true);
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  let cursor = ifdOffset;
  view.setUint16(cursor, entries, true);
  cursor += 2;

  // tag, type, count, value/offset — value fits inline when 4 bytes.
  const entry = (
    tag: number,
    type: number,
    count: number,
    valueOrOffset: number,
    inline: number,
  ) => {
    view.setUint16(cursor, tag, true);
    view.setUint16(cursor + 2, type, true);
    view.setUint32(cursor + 4, count, true);
    if (inline >= 0) {
      view.setUint32(cursor + 8, inline, true);
    } else {
      view.setUint32(cursor + 8, valueOrOffset, true);
    }
    cursor += 12;
  };

  entry(256, 3, 1, width, width); // ImageWidth (SHORT)
  entry(257, 3, 1, stripCount * rowsPerStrip, stripCount * rowsPerStrip); // ImageLength
  entry(258, 3, 1, 8, 8); // BitsPerSample
  entry(259, 3, 1, 5, 5); // Compression = LZW
  entry(262, 3, 1, 1, 1); // PhotometricInterpretation = BlackIsZero
  entry(273, 4, stripCount, offsetsFieldOffset, -1); // StripOffsets (out-of-line)
  entry(277, 3, 1, 1, 1); // SamplesPerPixel
  entry(278, 3, 1, rowsPerStrip, rowsPerStrip); // RowsPerStrip
  entry(279, 4, stripCount, countsFieldOffset, -1); // StripByteCounts (out-of-line)
  entry(282, 5, 1, 0, 0); // XResolution (offset unused — RATIONAL inline 0)
  entry(283, 5, 1, 0, 0); // YResolution
  entry(339, 3, 1, 1, 1); // SampleFormat = uint

  view.setUint32(cursor, 0, true); // next IFD = none

  let stripCursor = stripDataBegin;
  for (const strip of strips) {
    bytes.set(strip, stripCursor);
    stripCursor += strip.byteLength;
  }
  for (let index = 0; index < offsets.length; index += 1) {
    view.setUint32(offsetsFieldOffset + index * 4, offsets[index], true);
  }
  for (let index = 0; index < counts.length; index += 1) {
    view.setUint32(countsFieldOffset + index * 4, counts[index], true);
  }

  return buffer;
};

/** Serves every byte from memory — no network pacing, like a warm cache. */
const memoryClient = (file: ArrayBuffer) => ({
  url: "memory://stripped.tif",
  async request({ headers }: { headers?: Record<string, string> }) {
    const range = headers?.Range ?? "";
    const [, startText, endText] = /bytes=(\d+)-(\d+)/.exec(range) ?? [];
    const start = startText ? Number(startText) : 0;
    const end = Math.min(Number(endText), file.byteLength - 1);
    return {
      ok: true,
      status: 206,
      getData: () => file.slice(start, end + 1),
      getHeader: (name: string) =>
        name.toLowerCase() === "content-range" ? `bytes ${start}-${end}/${file.byteLength}` : "",
    };
  },
});

describe("decode pool under a warm-cache strip burst", () => {
  test("geotiff readRasters decodes 1,200 LZW strips from memory without rejection", async () => {
    registerDecoders();
    // The failing slide: 1,080 rows at ~1 strip per row. 1,200 strips, one
    // row each, 64 px wide — every strip decodes through the worker pool.
    const file = buildStrippedTiff(64, 1_200, 1);

    const tiff = await fromCustomClient(memoryClient(file) as never, {
      cacheSize: Number.POSITIVE_INFINITY,
    });
    const image = await tiff.getImage(0);
    const rasters = await image.readRasters();

    expect(rasters.width).toBe(64);
    expect(rasters.height).toBe(1_200);
    const pixels = rasters[0] as Uint8Array;
    expect(pixels.length).toBe(64 * 1_200);
    // Spot-check strip boundaries decode to the right bytes.
    expect(pixels[0]).toBe(0 % 251);
    expect(pixels[64]).toBe(1 % 251);
    expect(pixels[64 * 1_199]).toBe(1_199 % 251);

    void writeArrayBuffer;
  });
});
