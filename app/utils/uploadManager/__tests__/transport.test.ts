import { afterEach, describe, expect, test, vi } from "vitest";

import { withRetries } from "../retry";
import { transport, TransportHttpError } from "../transport";
type ProgressHandler = (event: { loaded: number }) => void;

interface FakeXhr {
  status: number;
  response: string;
  upload: { onprogress: ProgressHandler | null };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  abort: () => void;
  getResponseHeader: (name: string) => string | null;
  openedMethod: string;
  openedUrl: string;
  sentBody?: Blob;
  responseHeaders: { etag: string | null };
}

/** Stubs the global XHR with a caller-driven fake; returns every sent instance. */
function stubXhr(): FakeXhr[] {
  const instances: FakeXhr[] = [];

  class FakeXhrImplementation {
    status = 0;
    response = "";
    openedMethod = "";
    openedUrl = "";
    sentBody?: Blob;
    upload: FakeXhr["upload"] = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    responseHeaders: { etag: string | null } = { etag: null };

    open(method: string, url: string) {
      this.openedMethod = method;
      this.openedUrl = url;
    }

    send(body: Blob) {
      this.sentBody = body;
      instances.push(this as unknown as FakeXhr);
    }

    abort() {
      this.onabort?.();
    }

    getResponseHeader(name: string) {
      if (name.toLowerCase() === "etag") return this.responseHeaders.etag;
      return null;
    }
  }

  vi.stubGlobal("XMLHttpRequest", FakeXhrImplementation);
  return instances;
}

const drive = (instances: FakeXhr[]): FakeXhr => {
  const xhr = instances.at(-1);
  if (!xhr) throw new Error("no XHR was sent");
  return xhr;
};

const fireProgress = (xhr: FakeXhr, loaded: number) =>
  xhr.upload.onprogress?.({ loaded } as ProgressEvent);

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

describe("XHR transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("PUTs via XHR and resolves the ETag stripped of quotes", async () => {
    const instances = stubXhr();
    const blob = new Blob(["part-bytes"]);

    const pending = transport.putPart("https://s3/part-1", blob);
    const xhr = drive(instances);
    expect(xhr.openedMethod).toBe("PUT");
    expect(xhr.openedUrl).toBe("https://s3/part-1");
    expect(xhr.sentBody).toBe(blob);

    xhr.responseHeaders = { etag: '"etag-abc"' };
    xhr.status = 200;
    xhr.onload?.();

    await expect(pending).resolves.toBe("etag-abc");
  });

  test("non-2xx onload rejects with status and body for retry classification", async () => {
    const instances = stubXhr();

    const pending = transport.putPart("https://s3/part-1", new Blob(["x"]));
    const xhr = drive(instances);
    xhr.status = 503;
    xhr.response = "slow down";
    xhr.onload?.();

    const error = await pending.catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(TransportHttpError);
    expect((error as TransportHttpError).status).toBe(503);
    expect((error as TransportHttpError).body).toBe("slow down");
  });

  test("onerror rejects with a network TypeError", async () => {
    const instances = stubXhr();

    const pending = transport.putPart("https://s3/part-1", new Blob(["x"]));
    drive(instances).onerror?.();

    await expect(pending).rejects.toThrow(TypeError);
  });

  test("abort wiring: the signal aborts the XHR and rejects with AbortError", async () => {
    const instances = stubXhr();
    const controller = new AbortController();

    const pending = transport.putPart("https://s3/part-1", new Blob(["x"]), {
      signal: controller.signal,
    });
    const xhr = drive(instances);
    const abortSpy = vi.spyOn(xhr, "abort");

    controller.abort();

    expect(abortSpy).toHaveBeenCalled();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  test("an already-aborted signal rejects without sending", async () => {
    const instances = stubXhr();
    const controller = new AbortController();
    controller.abort();

    await expect(
      transport.putPart("https://s3/part-1", new Blob(["x"]), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(instances).toHaveLength(0);
  });

  test("timeout rejects with the timeout message after the window elapses", async () => {
    vi.useFakeTimers();
    const instances = stubXhr();

    const pending = transport.putPart("https://s3/part-1", new Blob(["x"]), {
      timeoutMs: 1000,
    });
    const rejection = expect(pending).rejects.toThrow(/timed out after 1000ms/);
    drive(instances);

    await vi.advanceTimersByTimeAsync(1000);
    await rejection;
    vi.useRealTimers();
  });

  test("the timeout timer is cleared once the request settles", async () => {
    vi.useFakeTimers();
    const instances = stubXhr();

    const pending = transport.putPart("https://s3/part-1", new Blob(["x"]), {
      timeoutMs: 1000,
    });
    const xhr = drive(instances);
    const abortSpy = vi.spyOn(xhr, "abort");

    xhr.responseHeaders = { etag: '"etag-1"' };
    xhr.status = 200;
    xhr.onload?.();

    await expect(pending).resolves.toBe("etag-1");
    await vi.advanceTimersByTimeAsync(5000);
    expect(abortSpy).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  test("a failed attempt retried from scratch reports per-attempt deltas, not doubles", async () => {
    const instances = stubXhr();
    const deltas: number[] = [];
    const blob = new Blob([new ArrayBuffer(100)]);

    let attempt = 0;
    const etag = await withRetries(
      () => {
        attempt += 1;
        const pending = transport.putPart("https://s3/part-1", blob, {
          onProgress: (delta) => deltas.push(delta),
        });
        const xhr = drive(instances);
        if (attempt === 1) {
          // Absolute 90 of 100 bytes before the failure.
          fireProgress(xhr, 90);
          xhr.status = 503;
          xhr.response = "slow down";
          xhr.onload?.();
        } else {
          // The retry restarts from zero absolute progress.
          fireProgress(xhr, 100);
          xhr.responseHeaders = { etag: '"etag-2"' };
          xhr.status = 200;
          xhr.onload?.();
        }
        return pending;
      },
      { attempts: 2, sleep: vi.fn() },
    );

    expect(etag).toBe("etag-2");
    expect(deltas).toEqual([90, 100]);
  });
});
