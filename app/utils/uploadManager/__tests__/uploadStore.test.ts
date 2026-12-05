import { describe, expect, test } from "vitest";

import {
  __resetUploadStore,
  selectActiveCount,
  selectSentBytes,
  selectTotalBytes,
  useUploadStore,
  type UploadEntry,
} from "../uploadStore";

const entry = (data: Partial<UploadEntry> = {}): UploadEntry => ({
  id: "upload-1",
  fileName: "slide.ome.tiff",
  objectPath: "folder/slide.ome.tiff",
  size: 100,
  sentBytes: 0,
  status: "queued",
  ...data,
});

describe("uploadStore", () => {
  test("enqueue appends entries", () => {
    __resetUploadStore();
    useUploadStore.getState().enqueue([entry(), entry({ id: "upload-2", fileName: "b.png" })]);
    expect(useUploadStore.getState().entries).toHaveLength(2);
    expect(useUploadStore.getState().entries[1]?.fileName).toBe("b.png");
  });

  test("setStatus transitions and clears stale errors", () => {
    __resetUploadStore();
    useUploadStore.getState().enqueue([entry()]);
    useUploadStore.getState().setStatus("upload-1", "failed", "boom");
    expect(useUploadStore.getState().entries[0]?.error).toBe("boom");
    useUploadStore.getState().setStatus("upload-1", "queued");
    expect(useUploadStore.getState().entries[0]?.error).toBeUndefined();
    useUploadStore.getState().setStatus("upload-1", "uploading");
    expect(useUploadStore.getState().entries[0]?.status).toBe("uploading");
  });

  test("setStatus ignores unknown ids", () => {
    __resetUploadStore();
    useUploadStore.getState().setStatus("missing", "completed");
    expect(useUploadStore.getState().entries).toHaveLength(0);
  });

  test("addBytes accumulates per-entry progress", () => {
    __resetUploadStore();
    useUploadStore.getState().enqueue([entry(), entry({ id: "upload-2" })]);
    useUploadStore.getState().addBytes("upload-1", 40);
    useUploadStore.getState().addBytes("upload-1", 10);
    useUploadStore.getState().addBytes("upload-2", 5);
    expect(useUploadStore.getState().entries[0]?.sentBytes).toBe(50);
    expect(useUploadStore.getState().entries[1]?.sentBytes).toBe(5);
  });

  test("aggregate selectors sum over the batch", () => {
    __resetUploadStore();
    useUploadStore
      .getState()
      .enqueue([
        entry({ size: 100, sentBytes: 40, status: "uploading" }),
        entry({ id: "upload-2", size: 60, sentBytes: 60, status: "completed" }),
        entry({ id: "upload-3", size: 10, status: "queued" }),
      ]);
    const state = useUploadStore.getState();
    expect(selectTotalBytes(state)).toBe(170);
    expect(selectSentBytes(state)).toBe(100);
    expect(selectActiveCount(state)).toBe(2);
  });

  test("clearTerminal keeps in-flight entries only", () => {
    __resetUploadStore();
    useUploadStore
      .getState()
      .enqueue([
        entry({ status: "completed" }),
        entry({ id: "upload-2", status: "failed", error: "x" }),
        entry({ id: "upload-3", status: "cancelled" }),
        entry({ id: "upload-4", status: "uploading" }),
      ]);
    useUploadStore.getState().clearTerminal();
    const remaining = useUploadStore.getState().entries;
    expect(remaining.map((candidate) => candidate.status)).toEqual(["uploading"]);
  });
});
