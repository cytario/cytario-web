import type { PickedFile } from "./directoryPicker";
import { getUploadRuntime, PART_SIZE_BYTES, setUploadRuntime, uploadFile } from "./multipartUpload";
import { useUploadStore, type UploadEntry } from "./uploadStore";
import { useConnectionTreeStore } from "~/utils/connectionsStore/useConnectionTreeStore";

export { PART_SIZE_BYTES };

export interface StartBatchOptions {
  connectionId: string;
  /** Directory-relative prefix — current directory's urlPath ("" at bucket root). */
  basePath: string;
  /** Resolved S3 prefix for listing invalidation (connection prefix included). */
  invalidatePrefix: string | undefined;
  apiBase: string;
  files: PickedFile[];
}

/** File-level orchestration bound — the shared semaphore caps part PUTs. */
const MAX_CONCURRENT_UPLOAD_FILES = 4;

/** How long a terminal batch stays visible before its entries are cleared. */
const TERMINAL_BATCH_GRACE_MS = 10_000;

let uploadSequence = 0;
let activeBatchCount = 0;

function objectPathFor(basePath: string, objectPath: string): string {
  const base = basePath.replace(/\/+$/, "");
  return base ? `${base}/${objectPath}` : objectPath;
}

function beforeUnloadHandler(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

let revalidateHandler: (() => void) | undefined;

/**
 * Read by the objects route's shouldRevalidate: a revalidator-driven reload
 * only re-runs the listing clientLoader when this is set, because the default
 * URL-change guards would otherwise swallow it. shouldRevalidate is asked
 * several times per revalidation (the first ask is speculative), so the flag
 * is peeked there and cleared by the clientLoader that actually reloads.
 */
let listingStaleForRevalidation = false;

/** Whether an upload batch landed since the last listing reload. */
export function isListingStale(): boolean {
  return listingStaleForRevalidation;
}

/** Clears the flag once the listing clientLoader has re-run. */
export function clearListingStale(): void {
  listingStaleForRevalidation = false;
}

/**
 * The mounted objects route registers its revalidator here — a module-scope
 * upload outlives the route that started it, so completion must reach
 * whatever route is mounted when the batch lands.
 */
export function setUploadRevalidator(handler: (() => void) | undefined): () => void {
  revalidateHandler = handler;
  return () => {
    if (revalidateHandler === handler) revalidateHandler = undefined;
  };
}

export function requestRouteRevalidation(): void {
  listingStaleForRevalidation = true;
  revalidateHandler?.();
}

/**
 * Cancel one upload: aborts the in-flight part PUT; uploadFile's abort path
 * then sends the session-abort POST and marks the entry cancelled.
 */
export function cancelUploadFile(entryId: string): void {
  getUploadRuntime(entryId)?.controller.abort();
}

const EMPTY_FILE_MESSAGE = "Empty files cannot be uploaded.";

/**
 * Enqueue one entry per file, rejecting zero-byte files before any begin —
 * the server refuses them, so they must not open a session.
 */
function enqueueFiles(files: PickedFile[], basePath: string): UploadEntry[] {
  const entries: UploadEntry[] = [];
  for (const { file, objectPath } of files) {
    uploadSequence += 1;
    const fileName = file.name;
    entries.push({
      id: `upload-${uploadSequence}`,
      fileName,
      objectPath: objectPathFor(basePath, objectPath),
      size: file.size,
      sentBytes: 0,
      status: file.size === 0 ? "failed" : "queued",
      ...(file.size === 0 ? { error: EMPTY_FILE_MESSAGE } : {}),
    });
  }
  return entries;
}

/** True when no entry is queued or uploading anymore. */
function noActiveEntries(entries: UploadEntry[]): boolean {
  return entries.every((entry) => entry.status !== "queued" && entry.status !== "uploading");
}

/**
 * Clear a batch's terminal entries once nothing else keeps the panel alive:
 * after the grace window, when this is the last active batch, the bridge has
 * already announced the outcome, and no other entries are in flight.
 */
function scheduleTerminalCleanup(entryIds: string[]): void {
  window.setTimeout(() => {
    const state = useUploadStore.getState();
    if (activeBatchCount > 0) return;
    const remainingIds = new Set(entryIds);
    const stillPresent = state.entries.filter((entry) => remainingIds.has(entry.id));
    if (stillPresent.length === 0 || !noActiveEntries(state.entries)) return;
    useUploadStore.getState().clearTerminal();
  }, TERMINAL_BATCH_GRACE_MS);
}

/**
 * Start a batch of uploads. Entries land in the store immediately (the panel
 * renders them), then files flow through a small orchestration queue — part
 * PUTs still share the module's data-plane semaphore. Module scope keeps
 * uploads alive across navigation; on the last batch's completion the tree
 * cache is invalidated, the mounted route revalidates, and the beforeunload
 * guard comes off.
 */
export async function startBatch(options: StartBatchOptions): Promise<void> {
  const { connectionId, files, apiBase } = options;
  if (files.length === 0) return;

  const entries = enqueueFiles(files, options.basePath);

  useUploadStore.getState().enqueue(entries);
  const runnable = entries.filter((entry) => entry.status !== "failed");
  for (const entry of runnable) {
    // Entries pair with picked files by index — two files may share a name.
    const picked = files.find((file, index) => entries[index]?.id === entry.id);
    if (!picked) continue;
    setUploadRuntime(entry.id, {
      file: picked.file,
      controller: new AbortController(),
    });
  }

  activeBatchCount += 1;
  window.addEventListener("beforeunload", beforeUnloadHandler);

  try {
    let nextIndex = 0;
    const workerCount = Math.min(MAX_CONCURRENT_UPLOAD_FILES, runnable.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= runnable.length) return;
          await uploadFile(runnable[index]!.id, apiBase, connectionId);
        }
      }),
    );
  } finally {
    activeBatchCount -= 1;
    useConnectionTreeStore.getState().invalidate(connectionId, options.invalidatePrefix);
    if (activeBatchCount === 0) {
      requestRouteRevalidation();
      window.removeEventListener("beforeunload", beforeUnloadHandler);
    }
    scheduleTerminalCleanup(entries.map((entry) => entry.id));
  }
}
