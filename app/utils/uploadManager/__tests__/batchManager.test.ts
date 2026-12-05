import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { requestRouteRevalidation, setUploadRevalidator, startBatch } from "../batchManager";
import type { PickedFile } from "../directoryPicker";
import { __resetUploadRuntimes } from "../multipartUpload";
import { __resetUploadStore, useUploadStore } from "../uploadStore";
import {
  __resetConnectionTreeStore,
  useConnectionTreeStore,
} from "~/utils/connectionsStore/useConnectionTreeStore";

vi.mock("../transport", () => ({
  transport: {
    putPart: vi.fn(async () => "etag-1"),
  },
}));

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
});
