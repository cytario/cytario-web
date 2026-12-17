import { getDecoder } from "geotiff";
import { describe, expect, test, vi } from "vitest";

import { registerDecoders } from "../registerDecoders";

// geotiff 3 binds the decoder parameters up front; the decoders only need a
// well-formed parameter object to be constructed and identified.
const PARAMETERS = {
  tileWidth: 512,
  tileHeight: 512,
  predictor: 1,
  bitsPerSample: [16],
  planarConfiguration: 1,
  samplesPerPixel: 1,
};

const decoderId = (decoder: unknown) => (decoder as { getDecoderId(): string }).getDecoderId();

vi.mock("../lzwDecoder", () => ({
  LZWDecoder: class MockLZWDecoder {
    getDecoderId() {
      return "lzw-decoder";
    }
  },
}));

vi.mock("../jp2k-decoder", () => ({
  JP2KDecoder: class MockJP2KDecoder {
    getDecoderId() {
      return "jp2k-decoder";
    }
  },
}));

vi.mock("./genericDecoder", () => ({
  GenericDecoder: class MockGenericDecoder {},
  trimDecoderCache: () => {},
  shutdownDecoderPool: () => {},
}));

vi.mock("./decoder.worker.js?worker&url", () => ({ default: "worker-url" }));

const JP2K_CODES = [33003, 33005, 34712];

describe("registerDecoders", () => {
  test("registers the JP2K decoder for every JPEG 2000 compression code", async () => {
    registerDecoders();

    for (const compression of JP2K_CODES) {
      const decoder = await getDecoder(compression, PARAMETERS);
      expect(decoderId(decoder)).toBe("jp2k-decoder");
    }
  });

  test("is idempotent — repeat calls do not throw", () => {
    expect(() => {
      registerDecoders();
      registerDecoders();
    }).not.toThrow();
  });

  test("LZW (compression 5) still resolves to the LZW worker decoder", async () => {
    const decoder = await getDecoder(5, PARAMETERS);
    expect(decoderId(decoder)).toBe("lzw-decoder");
  });
});
