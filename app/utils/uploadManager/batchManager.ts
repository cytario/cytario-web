import type { PickedFile } from "./directoryPicker";
import { getUploadRuntime, PART_SIZE_BYTES, setUploadRuntime, uploadFile } from "./multipartUpload";
import { useUploadStore, type UploadEntry } from "./uploadStore";
import { useConnectionTreeStore } from "~/utils/connectionsStore/useConnectionTreeStore";
import { organizationFromApiPath } from "~/utils/orgPath";

export { PART_SIZE_BYTES };

export interface StartBatchOptions {
  connectionId: string;
  /** Directory-relative prefix — current directory's urlPath ("" at bucket root). */
  basePath: string;
  /** Resolved S3 prefix for listing invalidation (connection prefix included). */
  invalidatePrefix: string;
  apiBase: string;
  files: PickedFile[];
}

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
  revalidateHandler?.();
}

const currentApiBase = (): string =>
  `/api/v1/${encodeURIComponent(organizationFromApiPath(window.location.pathname) ?? "")}`;

export { currentApiBase };

/**
 * Cancel one upload: aborts the in-flight part PUT; uploadFile's abort path
 * then sends the session-abort POST and marks the entry cancelled.
 */
export function cancelUploadFile(entryId: string): void {
  getUploadRuntime(entryId)?.controller.abort();
}

/**
 * Start a batch of uploads. Entries land in the store immediately (the panel
 * renders them), then each file uploads through the shared data-plane
 * semaphore. Module scope keeps uploads alive across navigation; on the last
 * batch's completion the tree cache is invalidated, the mounted route
 * revalidates, and the beforeunload guard comes off.
 */
export async function startBatch(options: StartBatchOptions): Promise<void> {
  const { connectionId, files, apiBase } = options;
  if (files.length === 0) return;

  const entries: UploadEntry[] = files.map(({ file, objectPath }) => {
    uploadSequence += 1;
    return {
      id: `upload-${uploadSequence}`,
      fileName: file.name,
      objectPath: objectPathFor(options.basePath, objectPath),
      size: file.size,
      sentBytes: 0,
      status: "queued",
    };
  });

  useUploadStore.getState().enqueue(entries);
  for (let index = 0; index < entries.length; index += 1) {
    setUploadRuntime(entries[index]!.id, {
      file: files[index]!.file,
      controller: new AbortController(),
    });
  }

  activeBatchCount += 1;
  window.addEventListener("beforeunload", beforeUnloadHandler);

  try {
    await Promise.allSettled(entries.map((entry) => uploadFile(entry.id, apiBase, connectionId)));
  } finally {
    activeBatchCount -= 1;
    if (activeBatchCount === 0) {
      useConnectionTreeStore.getState().invalidate(connectionId, options.invalidatePrefix);
      requestRouteRevalidation();
      window.removeEventListener("beforeunload", beforeUnloadHandler);
    }
  }
}
