import { create } from "zustand";
import { devtools } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

export type UploadStatus = "queued" | "uploading" | "completed" | "failed" | "cancelled";

export interface UploadEntry {
  id: string;
  fileName: string;
  objectPath: string;
  size: number;
  sentBytes: number;
  status: UploadStatus;
  error?: string;
}

interface UploadStore {
  entries: UploadEntry[];
  enqueue(entries: UploadEntry[]): void;
  setStatus(id: string, status: UploadStatus, error?: string): void;
  addBytes(id: string, delta: number): void;
  setBytes(id: string, sentBytes: number): void;
  clearTerminal(): void;
}

const name = "UploadStore";

export const useUploadStore = create<UploadStore>()(
  devtools(
    immer((set) => ({
      entries: [],

      enqueue: (uploads) =>
        set(
          (state) => {
            state.entries.push(...uploads);
          },
          false,
          "enqueue",
        ),

      setStatus: (id, status, error) =>
        set(
          (state) => {
            const entry = state.entries.find((upload) => upload.id === id);
            if (!entry) return;
            entry.status = status;
            if (error !== undefined) entry.error = error;
            else if (status !== "failed") delete entry.error;
          },
          false,
          "setStatus",
        ),

      addBytes: (id, delta) =>
        set(
          (state) => {
            const entry = state.entries.find((upload) => upload.id === id);
            if (entry) entry.sentBytes += delta;
          },
          false,
          "addBytes",
        ),

      setBytes: (id, sentBytes) =>
        set(
          (state) => {
            const entry = state.entries.find((upload) => upload.id === id);
            if (entry) entry.sentBytes = sentBytes;
          },
          false,
          "setBytes",
        ),

      clearTerminal: () =>
        set(
          (state) => {
            state.entries = state.entries.filter(
              (upload) =>
                upload.status !== "completed" &&
                upload.status !== "failed" &&
                upload.status !== "cancelled",
            );
          },
          false,
          "clearTerminal",
        ),
    })),
    { name, enabled: process.env.NODE_ENV !== "production" },
  ),
);

export const selectTotalBytes = (state: UploadStore) =>
  state.entries.reduce((sum, upload) => sum + upload.size, 0);

export const selectSentBytes = (state: UploadStore) =>
  state.entries.reduce((sum, upload) => sum + upload.sentBytes, 0);

export const selectActiveCount = (state: UploadStore) =>
  state.entries.filter((upload) => upload.status === "queued" || upload.status === "uploading")
    .length;

export const selectHasEntries = (state: UploadStore) => state.entries.length > 0;

/** Test-only: drop every entry. */
export function __resetUploadStore(): void {
  useUploadStore.setState({ entries: [] });
}
