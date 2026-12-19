import { BaseDecoder } from "geotiff";
import { LRUCache } from "lru-cache";
import { decompress } from "lzw-tiff-decoder";

import { decodeJPEG2000 } from "./decodeJPEG2000";
// eslint-disable-next-line import/default
import DecoderWorkerUrl from "./decoder.worker.js?worker&url";
import { WorkerPool, type DecodeFallback } from "./workerPool";
import { signalOfBuffer } from "../transport/bufferSignals";

const DEFAULT_WORKER_POOL_SIZE = 8;
/** Cached decoded blocks per image: ~256 MB of decoded pixel data. */
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRY_BYTES = 64 * 1024 * 1024;

// The same decodes the worker runs, on the main thread — the pool's last
// resort when no worker can start or stay alive, so a broken worker never
// hangs the viewer.
const mainThreadFallback: DecodeFallback = {
  decode: async ({ buffer, maxUncompressedSize, decoderId }) => {
    const bytes = new Uint8Array(buffer);
    if (decoderId === "lzw-decoder") {
      return (await decompress(bytes, maxUncompressedSize)).buffer as ArrayBuffer;
    }
    if (decoderId === "jp2k-decoder") {
      return (await decodeJPEG2000(bytes)).pixels.buffer as ArrayBuffer;
    }
    throw new Error(`Unknown decoder type: ${decoderId}`);
  },
};

let workerPool: WorkerPool | null = null;
/**
 * Creates the decode pool: one worker up front, the rest started as tiles
 * queue, up to DEFAULT_WORKER_POOL_SIZE. The viewer's loader setup calls this
 * before the first tile request so the first worker's script load — the one a
 * request storm can abort — happens before the storm; the later slots load a
 * hashed asset the first one already cached. The ceiling and the queued-byte
 * budget are unchanged, so peak memory is what it was with an eager pool.
 */
export const ensureDecoderPool = (): WorkerPool => {
  workerPool ??= new WorkerPool(DecoderWorkerUrl, DEFAULT_WORKER_POOL_SIZE, mainThreadFallback);
  return workerPool;
};

// Cache for decoded blocks with LRU eviction, bounded in bytes — decoded
// blocks scale with tile size (up to full frames for stripped TIFFs), so a
// count cap cannot bound memory.
const bufferCache = new LRUCache<number, ArrayBuffer>({
  maxSize: MAX_CACHE_BYTES,
  maxEntrySize: MAX_CACHE_ENTRY_BYTES,
  sizeCalculation: (buffer) => buffer.byteLength,
});

export type DecoderParameters = ConstructorParameters<typeof BaseDecoder>[0];

function bitsPerSampleList(bitsPerSample: DecoderParameters["bitsPerSample"]): number[] {
  if (typeof bitsPerSample === "number") return [bitsPerSample];
  return Array.from(bitsPerSample ?? []);
}

/**
 * Base decoder class for handling image block decoding with worker pool and caching
 */
export class GenericDecoder extends BaseDecoder {
  private readonly maxUncompressedSize: number;

  constructor(parameters: DecoderParameters) {
    super(parameters);

    const bitsPerSample = bitsPerSampleList(parameters.bitsPerSample);
    if (bitsPerSample.length === 0) {
      throw new Error("FileDirectory must have BitsPerSample defined");
    }

    const nbytes = bitsPerSample[0] / 8;
    const samplesPerPixel = parameters.samplesPerPixel ?? 1;

    this.maxUncompressedSize =
      parameters.tileWidth * parameters.tileHeight * nbytes * samplesPerPixel;
  }

  /** Decodes a compressed image block via the worker pool, caching by content hash. */
  async decodeBlock(inputBuffer: ArrayBuffer, signal?: AbortSignal): Promise<ArrayBuffer> {
    if (!inputBuffer || inputBuffer.byteLength === 0) {
      throw new Error("Invalid input buffer: empty or null");
    }

    const bufferHash = this.hashBuffer(inputBuffer);

    const cachedResult = bufferCache.get(bufferHash);
    if (cachedResult) {
      return cachedResult;
    }

    try {
      const outputBuffer = await ensureDecoderPool().runTask(
        {
          buffer: inputBuffer,
          maxUncompressedSize: this.maxUncompressedSize,
          decoderId: this.getDecoderId(),
        },
        signal ?? signalOfBuffer(inputBuffer),
      );

      bufferCache.set(bufferHash, outputBuffer);
      return outputBuffer;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to decode block: ${errorMessage}`);
    }
  }

  public getDecoderId(): string {
    return "uninitialized-decoder";
  }

  /** FNV-1a — faster and better distributed than a simple hash. */
  private hashBuffer(buffer: ArrayBuffer): number {
    const FNV_OFFSET_BASIS = 2166136261;
    const FNV_PRIME = 16777619;

    let hash = FNV_OFFSET_BASIS;
    const view = new Uint8Array(buffer);
    const len = view.length;

    for (let i = 0; i < len; i++) {
      hash ^= view[i];
      hash = Math.imul(hash, FNV_PRIME);
    }

    return hash >>> 0; // unsigned 32-bit
  }
}

/** Memory-pressure reaction: drops cached decoded blocks without tearing down the pool. */
export function trimDecoderCache(): void {
  bufferCache.clear();
}

/** Terminates the worker pool and releases resources. */
export function shutdownDecoderPool(): void {
  workerPool?.terminate();
  workerPool = null;
  bufferCache.clear();
}

export const __testHooks = {
  cacheSize: () => bufferCache.size,
  cachedBytes: () => bufferCache.calculatedSize,
  cacheGet: (hash: number) => bufferCache.get(hash),
  cacheSet: (hash: number, buffer: ArrayBuffer) => bufferCache.set(hash, buffer),
  reset: () => bufferCache.clear(),
};
