import { describe, expect, test, vi } from "vitest";

import { transport, TransportHttpError } from "../transport";

describe("transport fallback", () => {
  test("uses fetch when XHR is unavailable and strips ETag quotes", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("", {
          status: 200,
          headers: { ETag: '"abc123"' },
        }),
    );
    vi.stubGlobal("XMLHttpRequest", undefined);
    vi.stubGlobal("fetch", fetchMock);

    const etag = await transport.putPart("https://s3/part-1", new Blob(["x"]));
    expect(etag).toBe("abc123");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://s3/part-1");
    expect(init.method).toBe("PUT");

    vi.unstubAllGlobals();
  });

  test("fetch fallback surfaces status and body for retry classification", async () => {
    vi.stubGlobal("XMLHttpRequest", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("denied", { status: 403 })),
    );

    const error = await transport
      .putPart("https://s3/part-1", new Blob(["x"]))
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(TransportHttpError);
    expect((error as TransportHttpError).status).toBe(403);
    expect((error as TransportHttpError).body).toBe("denied");

    vi.unstubAllGlobals();
  });

  test("missing ETag rejects with a clear error", async () => {
    vi.stubGlobal("XMLHttpRequest", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 200 })),
    );

    await expect(transport.putPart("https://s3/part-1", new Blob(["x"]))).rejects.toThrow(
      /no ETag/i,
    );
    vi.unstubAllGlobals();
  });
});
