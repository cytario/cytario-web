import { markBufferSignal } from "./bufferSignals";

interface Slice {
  offset: number;
  length: number;
}

/** geotiff's source contract (`BaseSource`), which it does not export as a type. */
export interface TiffSource {
  fetch(slices: Slice[], signal?: AbortSignal): Promise<ArrayBuffer[]>;
  readonly fileSize: number | null;
}

/** geotiff's client contract, satisfied by `SigV4TiffClient` and `BlobTiffClient`. */
export interface TiffClient {
  request(options: { headers?: HeadersInit; signal?: AbortSignal }): Promise<{
    ok: boolean;
    status: number;
    getData: () => Promise<ArrayBuffer> | ArrayBuffer;
  }>;
}

interface PendingBatch {
  signal: AbortSignal;
  slices: Slice[];
  deferred: { resolve: (buffer: ArrayBuffer) => void; reject: (error: Error) => void }[];
}

interface InFlightBlock {
  controller: AbortController;
  promise: Promise<ArrayBuffer>;
  /** Live waiters: the shared request aborts only when every one has fired. */
  waiters: Set<AbortSignal>;
  /** Waiter abort-listeners still attached; dropped when the block settles. */
  detach: Set<() => void>;
  settled: boolean;
}

/**
 * Merge block size. Every signal-carrying read maps to the fixed blocks it
 * touches, so a request's range — and with it the range cache's key —
 * depends only on the data, never on batching timing: a warm reload
 * re-requests exactly the blocks the cold load stored. Neighbouring tiles
 * share blocks, and a read over-fetches at most one block at each end.
 */
const BLOCK_SIZE = 64 * 1024;

/**
 * Most recent client-request failure, keyed by the client it went through.
 * geotiff's block cache awaits its requests with allSettled and reports a
 * failed read as an AggregateError of undefined entries, so this record is
 * the only channel the real cause (e.g. the HTTP status of a failed range
 * request) survives in.
 */
const lastRequestFailures = new WeakMap<object, Error>();

/** The most recent client-request failure recorded for this client, if any. */
export function getLastRequestFailure(client: object): Error | undefined {
  return lastRequestFailures.get(client);
}

/** Records a client-request failure. Called by the client implementations,
 *  which are the only code that sees the failing response. */
export function recordRequestFailure(client: object, error: unknown): void {
  lastRequestFailures.set(client, error instanceof Error ? error : new Error(String(error)));
}

/**
 * Sends tile reads straight to the client, everything else through geotiff's
 * block cache, and merges the single-strip reads of one raster call.
 *
 * geotiff passes a signal only when reading tile data (`getTileOrStrip`),
 * never for IFD or header reads; each tile read is one `fetch([strip],
 * signal)` call, and one `readRasters` fans out all of them within a single
 * tick. Those same-signal slices map to fixed blocks — a 1,080-strip level
 * is ~7 block requests instead of ~1,080 strip requests (which the browser
 * refuses with ERR_INSUFFICIENT_RESOURCES). Blocks already in flight are
 * shared across callers and ticks: a block is fetched once no matter how
 * many tiles want it, and the shared request is cancelled only when every
 * waiter has cancelled.
 */
export class SignalRoutedTiffSource implements TiffSource {
  private readonly batches = new Map<AbortSignal, PendingBatch>();
  private readonly inflightBlocks = new Map<number, InFlightBlock>();

  constructor(
    private readonly blockedSource: TiffSource,
    private readonly client: TiffClient,
  ) {}

  get fileSize(): number | null {
    return this.blockedSource.fileSize;
  }

  fetch(slices: Slice[], signal?: AbortSignal): Promise<ArrayBuffer[]> {
    if (signal) return this.fetchRouted(slices, signal);

    // Signal-less reads go through geotiff's block cache, whose failures are
    // AggregateErrors of undefined entries; carry the recorded client cause
    // so the caller can name it instead of the bare "Request failed".
    return this.blockedSource.fetch(slices).catch((error: unknown) => {
      throw attachRecordedCause(this.client, error);
    });
  }

  private fetchRouted(slices: Slice[], signal: AbortSignal): Promise<ArrayBuffer[]> {
    let batch = this.batches.get(signal);
    if (!batch) {
      batch = { signal, slices: [], deferred: [] };
      this.batches.set(signal, batch);
      const owned = batch;
      queueMicrotask(() => {
        this.batches.delete(signal);
        void this.fetchMerged(owned).catch((error) => {
          for (const entry of owned.deferred) entry.reject(error);
        });
      });
    }

    const results = slices.map(
      () =>
        new Promise<ArrayBuffer>((resolve, reject) => {
          batch!.deferred[batch!.slices.length] = { resolve, reject };
        }),
    );
    for (const slice of slices) batch.slices.push(slice);

    return Promise.all(results);
  }

  private async fetchMerged(batch: PendingBatch): Promise<void> {
    // A batch whose signal fired never issues or consumes requests — its
    // block may legitimately keep running for another batch's waiter.
    if (batch.signal.aborted) {
      rejectAll(batch.deferred);
      return;
    }
    const blocksOf = new Map<number, number[]>();
    batch.slices.forEach((slice, index) => {
      const lastByte = slice.offset + slice.length - 1;
      for (
        let block = Math.floor(slice.offset / BLOCK_SIZE);
        block <= Math.floor(lastByte / BLOCK_SIZE);
        block += 1
      ) {
        const members = blocksOf.get(block) ?? [];
        members.push(index);
        blocksOf.set(block, members);
      }
    });

    const bodies = await Promise.all(
      [...blocksOf.keys()].map((block) => this.fetchBlockShared(block, batch.signal)),
    );
    if (batch.signal.aborted) {
      rejectAll(batch.deferred);
      return;
    }

    // A strip spanning block boundaries is reassembled from its blocks.
    const chunks = new Map<number, ArrayBuffer[]>();
    [...blocksOf.entries()].forEach(([block, members], bodyIndex) => {
      const body = bodies[bodyIndex];
      const bodyStart = block * BLOCK_SIZE;
      for (const member of members) {
        const slice = batch.slices[member];
        const from = slice.offset - bodyStart;
        const to = from + slice.length;
        const chunk = body.slice(Math.max(0, from), Math.min(body.byteLength, to));
        chunks.set(member, [...(chunks.get(member) ?? []), chunk]);
      }
    });

    for (const [member, memberChunks] of chunks) {
      const buffer =
        memberChunks.length === 1
          ? memberChunks[0]
          : concatBuffers(memberChunks, batch.slices[member].length);
      // The tile's signal travels with its buffer: geotiff calls
      // decode(fileDirectory, buffer) with no signal, so the buffer is the
      // only channel the decode pool's overflow eviction can see.
      markBufferSignal(buffer, batch.signal);
      batch.deferred[member].resolve(buffer);
    }
  }

  /**
   * One fetch per block, shared across every caller and tick: a request for
   * a block already in flight joins it, and the shared request is cancelled
   * only once every waiter's signal has fired — one tile's abort never kills
   * another tile's data.
   */
  private fetchBlockShared(block: number, signal: AbortSignal): Promise<ArrayBuffer> {
    const existing = this.inflightBlocks.get(block);
    // A block whose shared request already aborted (its last waiter fired)
    // must not be joined: a late caller would inherit a rejection it never
    // caused. The dead entry keeps settling for its own waiters while a
    // fresh request takes its place.
    if (existing && !existing.controller.signal.aborted) {
      this.joinWaiter(existing, signal);
      return existing.promise;
    }

    const controller = new AbortController();
    const entry: InFlightBlock = {
      controller,
      waiters: new Set(),
      detach: new Set(),
      settled: false,
      promise: this.fetchRange(
        block * BLOCK_SIZE,
        (block + 1) * BLOCK_SIZE - 1,
        controller.signal,
      ).finally(() => {
        entry.settled = true;
        for (const detach of [...entry.detach]) detach();
        entry.detach.clear();
        if (this.inflightBlocks.get(block) === entry) this.inflightBlocks.delete(block);
      }),
    };
    this.inflightBlocks.set(block, entry);
    this.joinWaiter(entry, signal);
    return entry.promise;
  }

  /** Registers a caller on a block: its abort only cancels the shared request when it was the last live waiter. */
  private joinWaiter(entry: InFlightBlock, signal: AbortSignal): void {
    entry.waiters.add(signal);
    const detach = () => {
      entry.detach.delete(detach);
      entry.waiters.delete(signal);
      if (entry.waiters.size === 0 && !entry.settled) entry.controller.abort();
    };
    entry.detach.add(detach);
    if (signal.aborted) {
      detach();
      return;
    }
    signal.addEventListener("abort", detach, { once: true });
  }

  private async fetchRange(start: number, end: number, signal: AbortSignal): Promise<ArrayBuffer> {
    const response = await this.client.request({
      headers: { Range: `bytes=${start}-${end}` },
      signal,
    });
    if (!response.ok || response.status !== 206) {
      throw new Error(`Tile range request failed with status ${response.status}`);
    }
    return await response.getData();
  }
}

/**
 * Carries the recorded client failure onto a causeless block-cache error so
 * its message names the real cause. A non-geotiff error passes through
 * untouched; without a recorded cause the message stays as geotiff wrote it.
 */
function attachRecordedCause(client: object, error: unknown): unknown {
  if (!(error instanceof Error) || error.message !== "Request failed") return error;
  const recorded = getLastRequestFailure(client);
  if (recorded) {
    error.message = `${error.message}: ${recorded.message}`;
  }
  return error;
}

/** Concatenates block chunks into one strip-length buffer. */
const concatBuffers = (blockChunks: ArrayBuffer[], length: number): ArrayBuffer => {
  const buffer = new ArrayBuffer(length);
  const view = new Uint8Array(buffer);
  let written = 0;
  for (const chunk of blockChunks) {
    const bytes = new Uint8Array(chunk);
    view.set(bytes.subarray(0, Math.min(bytes.length, length - written)), written);
    written += bytes.length;
  }
  return buffer;
};

const rejectAll = (
  deferred: { resolve: (buffer: ArrayBuffer) => void; reject: (error: Error) => void }[],
): void => {
  for (const entry of deferred) entry.reject(new DOMException("aborted", "AbortError"));
};
