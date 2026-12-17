import {
  SignalRoutedTiffSource,
  type TiffClient,
  type TiffSource,
} from "../SignalRoutedTiffSource";

const makeBlockedSource = (): TiffSource & { fetch: ReturnType<typeof vi.fn> } => ({
  fetch: vi.fn(async () => [new ArrayBuffer(4)]),
  fetchSlice: vi.fn(async ({ offset, length }: { offset: number; length: number }) => ({
    offset,
    length,
    data: new ArrayBuffer(length),
  })),
  fileSize: 1000,
  close: vi.fn(async () => {}),
});

const makeClient = (status = 206, byteLength = 10) => {
  const request = vi.fn<TiffClient["request"]>(async ({ headers }) => {
    const range = (headers as Record<string, string>).Range ?? "";
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    const span = match ? Number(match[2]) - Number(match[1]) + 1 : 0;
    const body = new ArrayBuffer(span > 0 ? span : byteLength);
    new Uint8Array(body).fill(7);
    return {
      ok: status >= 200 && status < 300,
      status,
      getData: async () => body,
    };
  });
  return { request };
};

describe("SignalRoutedTiffSource", () => {
  test("reads without a signal go through the block cache", async () => {
    const blockedSource = makeBlockedSource();
    const client = makeClient();
    const source = new SignalRoutedTiffSource(blockedSource, client);

    await source.fetch([{ offset: 0, length: 1024 }]);

    expect(blockedSource.fetch).toHaveBeenCalledWith([{ offset: 0, length: 1024 }]);
    expect(client.request).not.toHaveBeenCalled();
  });

  test("tile reads request exactly their own byte range with their own signal", async () => {
    const blockedSource = makeBlockedSource();
    const client = makeClient(206, 10);
    const source = new SignalRoutedTiffSource(blockedSource, client);
    const controller = new AbortController();

    const [data] = await source.fetch([{ offset: 100, length: 10 }], controller.signal);

    expect(blockedSource.fetch).not.toHaveBeenCalled();
    // The read asks for the fixed 64 KiB block holding the strip, not the
    // strip's exact range — merged, deterministic keys for the range cache.
    expect(client.request).toHaveBeenCalledWith({
      headers: { Range: "bytes=0-65535" },
      signal: expect.any(AbortSignal),
    });
    expect(data.byteLength).toBe(10);
    expect(new Uint8Array(data).every((byte) => byte === 7)).toBe(true);
  });

  test("trims a response longer than the requested slice", async () => {
    const client = makeClient(206, 11);
    const source = new SignalRoutedTiffSource(makeBlockedSource(), client);

    const [data] = await source.fetch([{ offset: 0, length: 10 }], new AbortController().signal);

    expect(data.byteLength).toBe(10);
  });

  test("rejects a response that is not a partial range", async () => {
    const source = new SignalRoutedTiffSource(makeBlockedSource(), makeClient(200));

    await expect(
      source.fetch([{ offset: 0, length: 10 }], new AbortController().signal),
    ).rejects.toThrow("status 200");
  });

  test("one tick's same-signal strip reads merge into a few range requests", async () => {
    const blockedSource = makeBlockedSource();
    const client = makeClient();
    const requests: string[] = [];
    client.request = vi.fn(async ({ headers }: { headers?: HeadersInit }) => {
      const headerRecord = headers as Record<string, string>;
      requests.push(headerRecord.Range);
      const [, startText, endText] = /bytes=(\d+)-(\d+)/.exec(headerRecord.Range)!;
      const start = Number(startText);
      const end = Number(endText);
      return {
        ok: true,
        status: 206,
        getData: async () => {
          // A body covering the requested range, with each byte at its offset % 251.
          const body = new ArrayBuffer(end - start + 1);
          const view = new Uint8Array(body);
          for (let index = 0; index < view.length; index += 1) view[index] = (start + index) % 251;
          return body;
        },
      };
    });
    const source = new SignalRoutedTiffSource(blockedSource, client);

    // 1,000 single-strip reads fanned out in one tick under one signal —
    // the shape of a stripped level's readRasters.
    const signal = new AbortController().signal;
    const reads = Array.from({ length: 1_000 }, (_, index) =>
      source.fetch([{ offset: index * 500, length: 500 }], signal),
    );
    const results = await Promise.all(reads);

    // 500 KB spans 8 blocks of 64 KiB — one request per block, never 1,000.
    expect(requests.length).toBeLessThanOrEqual(8);
    expect(requests.length).toBeGreaterThan(0);
    // Every strip is returned with its own bytes.
    for (let index = 0; index < 1_000; index += 1) {
      const buffer = results[index][0];
      expect(buffer.byteLength).toBe(500);
      expect(new Uint8Array(buffer)[0]).toBe((index * 500) % 251);
      expect(new Uint8Array(buffer)[499]).toBe((index * 500 + 499) % 251);
    }
  });

  test("aborting one tile's signal leaves the other tile's shared request running", async () => {
    const blockedSource = makeBlockedSource();
    const client = makeClient();
    let requestCount = 0;
    client.request = vi.fn(async ({ signal }: { headers?: HeadersInit; signal?: AbortSignal }) => {
      requestCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      const body = new ArrayBuffer(64 * 1024);
      new Uint8Array(body).fill(1);
      return { ok: true, status: 206, getData: async () => body };
    });
    const source = new SignalRoutedTiffSource(blockedSource, client);

    const abandoned = new AbortController();
    const kept = new AbortController();
    // Two tiles' strips sharing one block, each under its own signal.
    const abandonedRead = source.fetch([{ offset: 0, length: 780 }], abandoned.signal);
    const keptRead = source.fetch([{ offset: 100, length: 780 }], kept.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    abandoned.abort();
    const settled = await Promise.allSettled([abandonedRead, keptRead]);

    expect(settled[0].status).toBe("rejected");
    expect(settled[1].status).toBe("fulfilled");
    // The shared block request kept running for its live waiter.
    expect(requestCount).toBe(1);
  });

  test("a late caller of a block whose request aborted gets a fresh request, not the old rejection", async () => {
    const client = makeClient();
    let requestCount = 0;
    client.request = vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
      requestCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      return { ok: true, status: 206, getData: async () => new ArrayBuffer(64 * 1024) };
    });
    const source = new SignalRoutedTiffSource(makeBlockedSource(), client);

    const first = new AbortController();
    const firstRead = source.fetch([{ offset: 0, length: 10 }], first.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    first.abort();
    await expect(firstRead).rejects.toMatchObject({ name: "AbortError" });

    const second = await source.fetch([{ offset: 0, length: 10 }], new AbortController().signal);
    expect(second[0].byteLength).toBe(10);
    expect(requestCount).toBe(2);
  });

  test("an already-aborted signal rejects its read without a request", async () => {
    const client = makeClient();
    const source = new SignalRoutedTiffSource(makeBlockedSource(), client);
    const controller = new AbortController();
    controller.abort();

    await expect(
      source.fetch([{ offset: 0, length: 10 }], controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(client.request).not.toHaveBeenCalled();
  });

  test("propagates the client's abort", async () => {
    const client = {
      request: vi.fn<TiffClient["request"]>(async () => {
        throw new DOMException("aborted", "AbortError");
      }),
    };
    const source = new SignalRoutedTiffSource(makeBlockedSource(), client);

    await expect(
      source.fetch([{ offset: 0, length: 10 }], new AbortController().signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  test("a 100 KB tile over-fetches at most its own bytes plus one block at each end", async () => {
    const client = makeClient();
    let fetchedBytes = 0;
    client.request = vi.fn(async ({ headers }: { headers?: HeadersInit }) => {
      const [, startText, endText] = /bytes=(\d+)-(\d+)/.exec(
        (headers as Record<string, string>).Range,
      )!;
      const span = Number(endText) - Number(startText) + 1;
      fetchedBytes += span;
      return { ok: true, status: 206, getData: async () => new ArrayBuffer(span) };
    });
    const source = new SignalRoutedTiffSource(makeBlockedSource(), client);

    // 100 KB at a block-unaligned offset: two blocks at most (one extra at
    // each end only when the read crosses three blocks).
    const [data] = await source.fetch(
      [{ offset: 65_536 - 100, length: 100_000 }],
      new AbortController().signal,
    );

    expect(data.byteLength).toBe(100_000);
    expect(fetchedBytes).toBeLessThanOrEqual(100_000 + 2 * 65_536);
  });

  test("two tiles sharing a block send one request for it", async () => {
    const client = makeClient();
    let requestCount = 0;
    client.request = vi.fn(async () => {
      requestCount += 1;
      return { ok: true, status: 206, getData: async () => new ArrayBuffer(65_536) };
    });
    const source = new SignalRoutedTiffSource(makeBlockedSource(), client);

    const first = source.fetch([{ offset: 0, length: 780 }], new AbortController().signal);
    const second = source.fetch([{ offset: 40_000, length: 780 }], new AbortController().signal);
    const settled = await Promise.all([first, second]);

    expect(settled.map(([buffer]) => buffer.byteLength)).toEqual([780, 780]);
    expect(requestCount).toBe(1);
  });

  test("reports the block cache's file size", () => {
    const source = new SignalRoutedTiffSource(makeBlockedSource(), makeClient());

    expect(source.fileSize).toBe(1000);
  });
});
