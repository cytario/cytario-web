import { decompress } from "lzw-tiff-decoder";

import { markBufferSignal } from "../../transport/bufferSignals";
import { __testHooks, shutdownDecoderPool } from "../genericDecoder";
import { LZWDecoder } from "../lzwDecoder";

// happy-dom has no Web Workers: the stub decodes synchronously in the main
// thread; the pool's queue and eviction logic is what runs under test.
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

/** Literal-coded TIFF LZW of `bytes` one-byte pixels — decodeable. */
const lzwStrip = (bytes: number): ArrayBuffer => {
  const row = new Uint8Array(bytes);
  for (let index = 0; index < row.length; index += 1) row[index] = index % 251;
  const codes: number[] = [256, ...row, 257];
  let bits = 0;
  let bitCount = 0;
  const out: number[] = [];
  for (const code of codes) {
    bits = (bits << 9) | code;
    bitCount += 9;
    while (bitCount >= 8) {
      out.push((bits >> (bitCount - 8)) & 0xff);
      bitCount -= 8;
    }
  }
  if (bitCount > 0) out.push((bits << (8 - bitCount)) & 0xff);
  return new Uint8Array(out).buffer;
};

const STRIP = 8 * 1024;

afterEach(() => {
  shutdownDecoderPool();
  __testHooks.reset();
});

describe("decode overflow eviction through the real decodeBlock path", () => {
  test("a buffer the tile source marked carries its signal into the pool", async () => {
    const decoder = new LZWDecoder({
      tileWidth: 64,
      tileHeight: STRIP / 64,
      predictor: 1,
      bitsPerSample: [8],
      planarConfiguration: 1,
      samplesPerPixel: 1,
    });

    // The tile signal the source attached: this tile was cancelled before
    // its decode was reached, as in a fast zoom.
    const controller = new AbortController();
    controller.abort();

    // 4,300 strips of 8 KB ≈ 33.5 MB queued input — past the pool's 32 MB
    // byte ceiling. decodeBlock is called exactly as geotiff calls it, with
    // NO signal argument: the buffer mark is the pool's only source of
    // cancellation.
    const cancelled = Array.from({ length: 4_300 }, () => {
      const buffer = lzwStrip(STRIP);
      markBufferSignal(buffer, controller.signal);
      return decoder.decodeBlock(buffer).then(
        () => "completed" as const,
        (error: unknown) => (error as Error).message,
      );
    });

    // The cancelled strips overflowed the queue; a live, unmarked strip
    // must still decode — evictAborted freed the marked room.
    const live = decoder.decodeBlock(lzwStrip(STRIP));
    const outcome = await Promise.race([
      live.then(
        () => "decoded" as const,
        (error: Error) => error.message,
      ),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
    ]);
    expect(outcome).toBe("decoded");

    const settled = await Promise.all(cancelled);
    expect(settled.some((message) => message.includes("cancelled"))).toBe(true);
    // Everything settles — nothing is parked forever.
    expect(settled.every((message) => message === "completed" || typeof message === "string")).toBe(
      true,
    );
  });
});
