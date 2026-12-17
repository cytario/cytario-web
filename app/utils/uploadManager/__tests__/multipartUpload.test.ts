import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  __resetUploadRuntimes,
  PART_SIZE_BYTES,
  setUploadRuntime,
  uploadFile,
} from "../multipartUpload";
import type { PartTransport } from "../transport";
import { TransportHttpError } from "../transport";
import { __resetUploadStore, useUploadStore } from "../uploadStore";

const API_BASE = "/api/v1/org1";

const statusOf = (entryId: string) =>
  useUploadStore.getState().entries.find((entry) => entry.id === entryId)?.status;

const entryOf = (entryId: string) =>
  useUploadStore.getState().entries.find((entry) => entry.id === entryId);

const PART = PART_SIZE_BYTES;

function makeFile(sizeBytes: number): File {
  return new File([new ArrayBuffer(sizeBytes)], "slide.ome.tiff", {
    type: "image/tiff",
  });
}

const expiredError = () =>
  new TransportHttpError(403, "<Error><Message>Request has expired</Message></Error>");

const fakeTransport = (handler: (url: string, blob: Blob) => Promise<string>): PartTransport => ({
  putPart: (url, blob) => handler(url, blob),
});

function seedUpload(
  entryId: string,
  size: number,
  transport: PartTransport,
  objectPath = "slide.ome.tiff",
) {
  useUploadStore.getState().enqueue([
    {
      id: entryId,
      fileName: "slide.ome.tiff",
      objectPath,
      size,
      sentBytes: 0,
      status: "queued",
    },
  ]);
  setUploadRuntime(entryId, {
    file: makeFile(size),
    controller: new AbortController(),
    transport,
  });
}

interface BeginCall {
  body: Record<string, unknown>;
}

describe("uploadFile", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    __resetUploadStore();
    __resetUploadRuntimes();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const beginResponse = (
    uploadId: string,
    partCount: number,
    uploaded?: { partNumber: number; etag: string }[],
  ) =>
    new Response(
      JSON.stringify({
        upload_id: uploadId,
        part_count: partCount,
        url_expires_seconds: 3000,
        ...(uploaded ? { uploaded_parts: uploaded, resumable: true } : {}),
      }),
      { status: 200 },
    );

  /** A part-URL page: every requested part number gets a distinct URL. */
  const partUrlsResponse = (uploadId: string, from: number, count: number) =>
    new Response(
      JSON.stringify({
        urls: Array.from({ length: count }, (_, i) => ({
          part_number: from + i,
          url: `https://s3/${uploadId}/part-${from + i}`,
        })),
      }),
      { status: 200 },
    );

  /**
   * The part-URL endpoint rejects a page that runs past the upload's part
   * count (the real route 400s on `from + count - 1 > partCount`), so the
   * mock enforces the same bound — a client that over-asks fails here.
   */
  const partUrlsPage = (uploadId: string, partCount: number, url: string): Response => {
    const params = new URL(url, "https://api").searchParams;
    const from = Number.parseInt(params.get("from") ?? "1", 10);
    const count = Number.parseInt(params.get("count") ?? "50", 10);
    if (from + count - 1 > partCount) {
      return new Response(
        JSON.stringify({ error: "The requested part range exceeds the upload's part count" }),
        { status: 400 },
      );
    }
    return partUrlsResponse(uploadId, from, count);
  };

  /** Default control-plane router: begin + one URL page per request, complete/abort. */
  const routeControlPlane =
    (uploadId: string, partCount: number, uploaded?: { partNumber: number; etag: string }[]) =>
    (url: string): Promise<Response> => {
      if (url.endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse(uploadId, partCount, uploaded));
      }
      if (url.includes("/part-urls")) {
        return Promise.resolve(partUrlsPage(uploadId, partCount, url));
      }
      if (url.endsWith("/complete")) return Promise.resolve(completeResponse());
      return Promise.resolve(abortResponse());
    };

  const completeResponse = () =>
    new Response(JSON.stringify({ version_id: "v1" }), { status: 200 });

  const abortResponse = () => new Response(JSON.stringify({ status: "aborted" }), { status: 200 });

  test("multi-part happy path: all parts PUT, sorted, completed", async () => {
    const calls: BeginCall[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ body });
      const path = String(_url);
      if (path.endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 3));
      }
      if (path.includes("/part-urls")) {
        return Promise.resolve(partUrlsPage("upload-1", 3, path));
      }
      if (path.endsWith("/complete")) return Promise.resolve(completeResponse());
      return Promise.resolve(abortResponse());
    });

    const putPart = vi.fn(async (url: string) => `etag-${url.slice(-1)}`);
    const etagProgress: number[] = [];
    seedUpload(
      "u1",
      PART * 2 + PART / 2,
      fakeTransport((url, blob) => {
        etagProgress.push(blob.size);
        return putPart(url);
      }),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(statusOf("u1")).toBe("completed");
    expect(putPart).toHaveBeenCalledTimes(3);
    expect(etagProgress).toEqual([PART, PART, PART / 2]);

    const completeCall = calls.find((call) => "parts" in call.body);
    expect(completeCall?.body.parts).toEqual([
      { ETag: "etag-1", PartNumber: 1 },
      { ETag: "etag-2", PartNumber: 2 },
      { ETag: "etag-3", PartNumber: 3 },
    ]);
    expect(completeCall?.body.upload_id).toBe("upload-1");
    const beginCall = calls.find((call) => "objectPath" in call.body);
    expect(beginCall?.body).toMatchObject({
      connectionId: "conn-1",
      objectPath: "slide.ome.tiff",
      size: PART * 2 + PART / 2,
    });
  });

  test("the part-URL page request is clamped to the file's own part count", async () => {
    const pageRequests: { from: number; count: number }[] = [];
    fetchMock.mockImplementation((url: string) => {
      const path = String(url);
      if (path.endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 3));
      }
      if (path.includes("/part-urls")) {
        const params = new URL(path, "https://api").searchParams;
        pageRequests.push({
          from: Number.parseInt(params.get("from") ?? "1", 10),
          count: Number.parseInt(params.get("count") ?? "50", 10),
        });
        return Promise.resolve(partUrlsResponse("upload-1", 1, 3));
      }
      if (path.endsWith("/complete")) return Promise.resolve(completeResponse());
      return Promise.resolve(abortResponse());
    });

    seedUpload(
      "u1",
      PART * 2 + PART / 2,
      fakeTransport(async () => "etag"),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(statusOf("u1")).toBe("completed");
    expect(pageRequests).toEqual([{ from: 1, count: 3 }]);
  });

  test("single-part file: exactly one PUT with the full size", async () => {
    fetchMock.mockImplementation(routeControlPlane("upload-1", 1));

    const sizes: number[] = [];
    seedUpload(
      "u1",
      PART / 4,
      fakeTransport((_url, blob) => {
        sizes.push(blob.size);
        return Promise.resolve("etag-a");
      }),
    );

    await uploadFile("u1", API_BASE, "conn-1");
    expect(statusOf("u1")).toBe("completed");
    expect(sizes).toEqual([PART / 4]);
  });

  test("resume skips server-reported uploaded parts but keeps their ETags", async () => {
    fetchMock.mockImplementation(
      routeControlPlane("upload-1", 3, [
        { partNumber: 1, etag: "etag-1" },
        { partNumber: 2, etag: "etag-2" },
      ]),
    );

    const putPart = vi.fn(async () => "etag-3");
    seedUpload(
      "u1",
      PART * 3,
      fakeTransport(() => putPart()),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(putPart).toHaveBeenCalledTimes(1);
    expect(statusOf("u1")).toBe("completed");
    const completeBody = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      parts: { ETag: string; PartNumber: number }[];
    };
    expect(completeBody.parts).toEqual([
      { ETag: "etag-1", PartNumber: 1 },
      { ETag: "etag-2", PartNumber: 2 },
      { ETag: "etag-3", PartNumber: 3 },
    ]);
  });

  test("URL expiry mid-transfer re-begins and completes every planned part", async () => {
    let beginCalls = 0;
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        beginCalls += 1;
        if (beginCalls === 1) {
          return Promise.resolve(beginResponse("upload-1", 2));
        }
        return Promise.resolve(beginResponse("upload-1", 2, [{ partNumber: 1, etag: "etag-1" }]));
      }
      if (String(url).includes("/part-urls")) {
        return Promise.resolve(partUrlsPage("upload-1", 2, String(url)));
      }
      return Promise.resolve(completeResponse());
    });

    let expiredOnce = false;
    seedUpload(
      "u1",
      PART * 2,
      fakeTransport((url) => {
        if (!expiredOnce) {
          expiredOnce = true;
          return Promise.reject(expiredError());
        }
        return Promise.resolve(`etag-${url.slice(-1)}`);
      }),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(beginCalls).toBe(2);
    expect(statusOf("u1")).toBe("completed");
    const completeBody = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      parts: { ETag: string; PartNumber: number }[];
    };
    expect(completeBody.parts).toEqual([
      { ETag: "etag-1", PartNumber: 1 },
      { ETag: "etag-2", PartNumber: 2 },
    ]);
  });

  test("a re-begin rebases progress to the parts already on storage", async () => {
    let beginCalls = 0;
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        beginCalls += 1;
        if (beginCalls === 1) {
          return Promise.resolve(beginResponse("upload-1", 2));
        }
        return Promise.resolve(beginResponse("upload-1", 2, [{ partNumber: 1, etag: "etag-1" }]));
      }
      if (String(url).includes("/part-urls")) {
        return Promise.resolve(partUrlsPage("upload-1", 2, String(url)));
      }
      return Promise.resolve(completeResponse());
    });

    let sentBytesAtRebegin: number | undefined;
    seedUpload(
      "u1",
      PART * 2,
      // Attempts relay real upload progress so the over-count is observable:
      // attempt 1 fully “sends" part 1, half-sends part 2, then the URL
      // expires — 1.5×PART progress for only 1×PART actually on storage.
      {
        putPart: (url, blob, options) => {
          const partNumber = Number(url.slice(-1));
          if (beginCalls === 2 && sentBytesAtRebegin === undefined) {
            sentBytesAtRebegin = entryOf("u1")?.sentBytes;
          }
          if (beginCalls === 1 && partNumber === 2) {
            options?.onProgress?.(blob.size / 2);
            return Promise.reject(expiredError());
          }
          options?.onProgress?.(blob.size);
          return Promise.resolve(`etag-${partNumber}`);
        },
      },
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(beginCalls).toBe(2);
    // Part 2's half-reported bytes from attempt 1 must be forgotten: only
    // part 1 (the re-begin's reported set) counts. Without the rebase the
    // entry would carry 1.5×PART here.
    expect(sentBytesAtRebegin).toBe(PART);
    expect(entryOf("u1")?.sentBytes).toBe(PART * 2);
    expect(statusOf("u1")).toBe("completed");
  });

  test("an ExpiredToken part failure (the credential died first) re-begins and completes", async () => {
    let beginCalls = 0;
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        beginCalls += 1;
        if (beginCalls === 1) {
          return Promise.resolve(beginResponse("upload-1", 1));
        }
        return Promise.resolve(beginResponse("upload-1", 1, [{ partNumber: 1, etag: "etag-1" }]));
      }
      if (String(url).includes("/part-urls")) {
        return Promise.resolve(partUrlsPage("upload-1", 1, String(url)));
      }
      return Promise.resolve(completeResponse());
    });

    let expiredOnce = false;
    seedUpload("u1", PART, {
      putPart: () => {
        if (!expiredOnce) {
          expiredOnce = true;
          return Promise.reject(
            new TransportHttpError(
              400,
              "<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>",
            ),
          );
        }
        return Promise.resolve("etag-after");
      },
    });

    await uploadFile("u1", API_BASE, "conn-1");

    expect(beginCalls).toBe(2);
    expect(statusOf("u1")).toBe("completed");
  });

  test("resume with one uploaded part plus this session's PUT completes both", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 2, [{ partNumber: 1, etag: "etag-1" }]));
      }
      if (String(url).includes("/part-urls")) {
        return Promise.resolve(partUrlsPage("upload-1", 2, String(url)));
      }
      return Promise.resolve(completeResponse());
    });

    const putPart = vi.fn(async () => "etag-2");
    seedUpload(
      "u1",
      PART * 2,
      fakeTransport(() => putPart()),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(putPart).toHaveBeenCalledTimes(1);
    expect(statusOf("u1")).toBe("completed");
    const completeBody = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      parts: { ETag: string; PartNumber: number }[];
    };
    expect(completeBody.parts).toEqual([
      { ETag: "etag-1", PartNumber: 1 },
      { ETag: "etag-2", PartNumber: 2 },
    ]);
  });

  test("non-retryable part failure after attempts marks the file failed", async () => {
    fetchMock.mockImplementation(routeControlPlane("upload-1", 1));

    seedUpload(
      "u1",
      PART,
      fakeTransport(() => Promise.reject(new TransportHttpError(400, "bad"))),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(statusOf("u1")).toBe("failed");
    expect(entryOf("u1")?.error).toContain("400");
  });

  test("part retry succeeds before exhaustion", async () => {
    fetchMock.mockImplementation(routeControlPlane("upload-1", 1));

    let attempts = 0;
    seedUpload(
      "u1",
      PART,
      fakeTransport(() => {
        attempts += 1;
        if (attempts < 3) return Promise.reject(new TransportHttpError(503, "slow down"));
        return Promise.resolve("etag-retry");
      }),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(attempts).toBe(3);
    expect(statusOf("u1")).toBe("completed");
  });

  test("cancel mid-part aborts the session endpoint and marks cancelled", async () => {
    const route = routeControlPlane("upload-1", 1);
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/part-urls")) return route(String(url));
      if (String(url).endsWith("/abort")) {
        return Promise.resolve(abortResponse());
      }
      return route(String(url));
    });

    const runtimeHolder: { abort: () => void } = { abort: () => {} };
    useUploadStore.getState().enqueue([
      {
        id: "u1",
        fileName: "slide.ome.tiff",
        objectPath: "slide.ome.tiff",
        size: PART,
        sentBytes: 0,
        status: "queued",
      },
    ]);
    const controller = new AbortController();
    runtimeHolder.abort = () => controller.abort();
    setUploadRuntime("u1", {
      file: makeFile(PART),
      controller,
      transport: fakeTransport(
        () =>
          new Promise((_resolve, reject) => {
            controller.signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    });

    const pending = uploadFile("u1", API_BASE, "conn-1");
    await Promise.resolve();
    await Promise.resolve();
    runtimeHolder.abort();
    await pending;

    expect(statusOf("u1")).toBe("cancelled");
    const abortCalled = fetchMock.mock.calls.some(([url]) => String(url).endsWith("/abort"));
    expect(abortCalled).toBe(true);
  });

  test("complete retries on 5xx then succeeds", async () => {
    let completeCalls = 0;
    const route = routeControlPlane("upload-1", 1);
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/part-urls")) return route(String(url));
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 1));
      }
      completeCalls += 1;
      if (completeCalls === 1) {
        return Promise.resolve(new Response("storage hiccup", { status: 502 }));
      }
      return Promise.resolve(completeResponse());
    });

    seedUpload(
      "u1",
      PART,
      fakeTransport(() => Promise.resolve("etag-c")),
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(completeCalls).toBe(2);
    expect(statusOf("u1")).toBe("completed");
  });

  test("begin denial surfaces the server message naming connection and path", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: 'Connection "aws-mock-bucket" does not permit general write at path "folder/x"',
          }),
          { status: 403 },
        ),
      ),
    );

    seedUpload(
      "u1",
      PART,
      fakeTransport(() => Promise.resolve("etag-x")),
      "folder/x",
    );

    await uploadFile("u1", API_BASE, "conn-1");

    expect(statusOf("u1")).toBe("failed");
    expect(entryOf("u1")?.error).toContain("does not permit general write");
  });
});
