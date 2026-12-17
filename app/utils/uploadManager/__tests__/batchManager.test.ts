import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  clearListingStale,
  isListingStale,
  requestRouteRevalidation,
  setUploadRevalidator,
  startBatch,
} from "../batchManager";
import type { PickedFile } from "../directoryPicker";
import { __resetUploadRuntimes, uploadFile } from "../multipartUpload";
import { __resetUploadStore, useUploadStore } from "../uploadStore";
import {
  __resetConnectionTreeStore,
  useConnectionTreeStore,
} from "~/utils/connectionsStore/useConnectionTreeStore";

vi.mock("../multipartUpload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../multipartUpload")>();
  return {
    ...actual,
    uploadFile: vi.fn(actual.uploadFile),
  };
});

const API_BASE = "/api/v1/org1";

const makeFile = (name: string, size = 4) =>
  new File([new ArrayBuffer(size)], name, { type: "text/plain" });

const picked = (name: string, objectPath: string, size = 4): PickedFile => ({
  file: makeFile(name, size),
  objectPath,
});

const stubFetch = () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

describe("startBatch", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    __resetUploadStore();
    __resetConnectionTreeStore();
    __resetUploadRuntimes();
    vi.mocked(uploadFile)
      .mockReset()
      .mockImplementation(
        (entryId: string) =>
          new Promise<void>((resolve) => {
            useUploadStore.getState().setStatus(entryId, "completed");
            resolve();
          }),
      );
    fetchMock = stubFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setUploadRevalidator(undefined);
  });

  test("no files is a no-op", async () => {
    await startBatch({
      connectionId: "conn-1",
      basePath: "",
      invalidatePrefix: "",
      apiBase: API_BASE,
      files: [],
    });
    expect(useUploadStore.getState().entries).toHaveLength(0);
  });

  test("runs at most four file orchestrations concurrently", async () => {
    let inFlight = 0;
    let peak = 0;
    vi.mocked(uploadFile).mockImplementation((entryId: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          inFlight -= 1;
          useUploadStore.getState().setStatus(entryId, "completed");
          resolve();
        }, 10);
      });
    });

    const files = Array.from({ length: 9 }, (_, index) =>
      picked(`file-${index}.png`, `file-${index}.png`),
    );
    await startBatch({
      connectionId: "conn-1",
      basePath: "",
      invalidatePrefix: "",
      apiBase: API_BASE,
      files,
    });

    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(0);
  });

  test("zero-byte files are rejected client-side before any begin call", async () => {
    fetchMock.mockImplementation(() => {
      throw new Error("no control-plane call expected for an empty file");
    });
    vi.mocked(uploadFile).mockImplementation(
      (entryId: string) =>
        new Promise<void>((resolve) => {
          useUploadStore.getState().setStatus(entryId, "completed");
          resolve();
        }),
    );

    await startBatch({
      connectionId: "conn-1",
      basePath: "",
      invalidatePrefix: "",
      apiBase: API_BASE,
      files: [picked("empty.png", "empty.png", 0), picked("real.png", "real.png", 4)],
    });

    const entries = useUploadStore.getState().entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      fileName: "empty.png",
      status: "failed",
      error: "Empty files cannot be uploaded.",
    });
    expect(entries[1]).toMatchObject({ fileName: "real.png", status: "completed" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(uploadFile).toHaveBeenCalledTimes(1);
    const calledEntryId = vi.mocked(uploadFile).mock.calls[0]?.[0];
    expect(calledEntryId).toBe(entries[1]?.id);
  });

  test("clears terminal entries after the grace window when nothing is active", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((url: unknown) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(
          new Response(JSON.stringify({ upload_id: "u-1", urls: ["https://s3/1"] }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    const pending = startBatch({
      connectionId: "conn-1",
      basePath: "",
      invalidatePrefix: "",
      apiBase: API_BASE,
      files: [picked("a.png", "a.png")],
    });
    await vi.advanceTimersByTimeAsync(0);
    await pending;

    expect(useUploadStore.getState().entries).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(useUploadStore.getState().entries).toHaveLength(0);
    vi.useRealTimers();
  });

  test("creates entries with joined object paths and runs them to completion", async () => {
    fetchMock.mockImplementation((url: unknown) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(
          new Response(JSON.stringify({ upload_id: "u-1", urls: ["https://s3/1"] }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ version_id: "v" }), { status: 200 }));
    });

    await startBatch({
      connectionId: "conn-1",
      basePath: "lab",
      invalidatePrefix: "lab/",
      apiBase: API_BASE,
      files: [picked("a.png", "sub/a.png")],
    });

    const entry = useUploadStore.getState().entries[0];
    expect(entry?.objectPath).toBe("lab/sub/a.png");
    expect(entry?.status).toBe("completed");
  });

  test("invalidates the listing and fires the registered revalidator on completion", async () => {
    const revalidate = vi.fn();
    const invalidateSpy = vi
      .spyOn(useConnectionTreeStore.getState(), "invalidate")
      .mockReturnValue(undefined);

    fetchMock.mockImplementation((url: unknown) => {
      if (String(url).endsWith("/storage/uploads")) {
        return Promise.resolve(
          new Response(JSON.stringify({ upload_id: "u-1", urls: ["https://s3/1"] }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    const unregisterRevalidator = setUploadRevalidator(revalidate);

    await startBatch({
      connectionId: "conn-1",
      basePath: "",
      invalidatePrefix: "lab/",
      apiBase: API_BASE,
      files: [picked("a.png", "a.png")],
    });

    expect(invalidateSpy).toHaveBeenCalledWith("conn-1", "lab/");
    expect(revalidate).toHaveBeenCalled();
    invalidateSpy.mockRestore();
    unregisterRevalidator();
  });

  test("revalidator unregisters cleanly", () => {
    const revalidate = vi.fn();
    const unregister = setUploadRevalidator(revalidate);
    unregister();
    requestRouteRevalidation();
    expect(revalidate).not.toHaveBeenCalled();
  });

  test("the stale flag is peeked many times but cleared only by the listing reload", () => {
    clearListingStale();
    expect(isListingStale()).toBe(false);

    requestRouteRevalidation();

    // A revalidation asks shouldRevalidate more than once; every ask must
    // still see the stale listing until the loader actually reloads it.
    expect(isListingStale()).toBe(true);
    expect(isListingStale()).toBe(true);

    clearListingStale();
    expect(isListingStale()).toBe(false);
  });
});
