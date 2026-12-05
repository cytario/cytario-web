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
        urls: Array.from({ length: partCount }, (_, i) => `https://s3/part-${i + 1}`),
        ...(uploaded ? { uploaded_parts: uploaded, resumable: true } : {}),
      }),
      { status: 200 },
    );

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

  test("single-part file: exactly one PUT with the full size", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 1));
      }
      return Promise.resolve(completeResponse());
    });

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
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(
          beginResponse("upload-1", 3, [
            { partNumber: 1, etag: "etag-1" },
            { partNumber: 2, etag: "etag-2" },
          ]),
        );
      }
      return Promise.resolve(completeResponse());
    });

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

  test("resume with one uploaded part plus this session's PUT completes both", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 2, [{ partNumber: 1, etag: "etag-1" }]));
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
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 1));
      }
      return Promise.resolve(completeResponse());
    });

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
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 1));
      }
      return Promise.resolve(completeResponse());
    });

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
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(beginResponse("upload-1", 1));
      }
      if (String(url).endsWith("/abort")) {
        return Promise.resolve(abortResponse());
      }
      return Promise.resolve(completeResponse());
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
    fetchMock.mockImplementation((url: string) => {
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
