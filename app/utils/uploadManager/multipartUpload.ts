import { isUrlExpiredError, withRetries } from "./retry";
import { uploadSemaphore } from "./semaphore";
import type { PartTransport } from "./transport";
import { transport as defaultTransport } from "./transport";
import { useUploadStore } from "./uploadStore";

export const PART_SIZE_BYTES = 10 * 1024 * 1024;

const MAX_REBEGINS = 5;
const PART_TIMEOUT_MS = 5 * 60 * 1000;

export interface UploadedPart {
  ETag: string;
  PartNumber: number;
}

interface ResumedPart {
  partNumber: number;
  etag: string;
}

interface BeginUploadResponse {
  upload_id: string;
  urls: string[];
  uploaded_parts?: ResumedPart[];
  resumable?: boolean;
}

export interface UploadRuntime {
  file: File;
  controller: AbortController;
  /** Injectable part data plane for tests. */
  transport?: PartTransport;
}

/**
 * Transient per-file runtime (File handle, abort controller, injected
 * transport) kept outside the store — subscribers see progress through entry
 * fields, never the live upload machinery.
 */
const runtimes = new Map<string, UploadRuntime>();

export function setUploadRuntime(id: string, runtime: UploadRuntime): void {
  runtimes.set(id, runtime);
}

export function getUploadRuntime(id: string): UploadRuntime | undefined {
  return runtimes.get(id);
}

export function dropUploadRuntime(id: string): void {
  runtimes.delete(id);
}

export function __resetUploadRuntimes(): void {
  runtimes.clear();
}

class ControlError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ControlError";
  }
}

async function readControlError(response: Response, fallback: string): Promise<ControlError> {
  const body = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string") return new ControlError(response.status, parsed.error);
  } catch {
    if (body) return new ControlError(response.status, body);
  }
  return new ControlError(response.status, fallback);
}

export async function beginUpload(
  apiBase: string,
  args: { connectionId: string; objectPath: string; contentType: string; size: number },
  signal?: AbortSignal,
): Promise<BeginUploadResponse> {
  const response = await fetch(`${apiBase}/storage/uploads`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    credentials: "same-origin",
    signal,
  });
  if (!response.ok) {
    throw await readControlError(response, "The upload could not be started.");
  }
  return (await response.json()) as BeginUploadResponse;
}

export async function completeUpload(
  apiBase: string,
  uploadId: string,
  parts: UploadedPart[],
  signal?: AbortSignal,
): Promise<void> {
  await withRetries(
    async () => {
      const response = await fetch(`${apiBase}/storage/uploads/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ upload_id: uploadId, parts }),
        credentials: "same-origin",
        signal,
      });
      if (!response.ok) {
        throw await readControlError(response, "The upload could not be completed.");
      }
    },
    { signal },
  );
}

export async function abortUpload(apiBase: string, uploadId: string): Promise<void> {
  await fetch(`${apiBase}/storage/uploads/abort`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ upload_id: uploadId }),
    credentials: "same-origin",
  }).catch(() => undefined);
}

const isAborted = (error: unknown): boolean =>
  error instanceof DOMException && error.name === "AbortError";

/**
 * Upload one file browser-direct: begin (or resume) the server-planned
 * multipart session, PUT each part through the shared semaphore with
 * per-part retry, re-begin on presigned-URL expiry (the resume response
 * carries fresh URLs plus the already-uploaded parts with their ETags),
 * then complete with an ETag for every part number in the plan.
 */
export async function uploadFile(
  entryId: string,
  apiBase: string,
  connectionId: string,
): Promise<void> {
  const runtime = runtimes.get(entryId);
  const entry = useUploadStore.getState().entries.find((candidate) => candidate.id === entryId);
  if (!runtime || !entry) return;

  const transportImpl = runtime.transport ?? defaultTransport;
  const { file, controller } = runtime;
  const signal = controller.signal;
  const contentType = file.type || "application/octet-stream";
  const beginArgs = { connectionId, objectPath: entry.objectPath, contentType, size: file.size };

  useUploadStore.getState().setStatus(entryId, "uploading");

  let uploadId: string | undefined;
  let parts: UploadedPart[] = [];
  try {
    for (let rebegins = 0; rebegins <= MAX_REBEGINS; rebegins += 1) {
      const beginResponse = await withRetries(() => beginUpload(apiBase, beginArgs, signal), {
        signal,
      });
      uploadId = beginResponse.upload_id;
      const resumedEtags = new Map<number, string>(
        (beginResponse.uploaded_parts ?? []).map((part) => [part.partNumber, part.etag]),
      );

      parts = [];
      const etagsByPartNumber = new Map<number, string>();
      let partUploadFailed: unknown;
      let partUploadFailedSet = false;

      await Promise.all(
        beginResponse.urls.map(async (url, index) => {
          const partNumber = index + 1;
          const start = (partNumber - 1) * PART_SIZE_BYTES;
          const end = Math.min(start + PART_SIZE_BYTES, file.size);
          if (start >= file.size) return;

          const resumedEtag = resumedEtags.get(partNumber);
          if (resumedEtag !== undefined) {
            etagsByPartNumber.set(partNumber, resumedEtag);
            return;
          }

          try {
            const etag = await uploadSemaphore.withPermit(() =>
              withRetries(
                () =>
                  transportImpl.putPart(url, file.slice(start, end), {
                    onProgress: (delta) => useUploadStore.getState().addBytes(entryId, delta),
                    signal,
                    timeoutMs: PART_TIMEOUT_MS,
                  }),
                { signal },
              ),
            );
            etagsByPartNumber.set(partNumber, etag);
          } catch (error) {
            if (!partUploadFailedSet) {
              partUploadFailedSet = true;
              partUploadFailed = error;
            }
          }
        }),
      );

      if (!partUploadFailedSet) {
        parts = [...etagsByPartNumber.entries()]
          .map(([partNumber, etag]) => ({ ETag: etag, PartNumber: partNumber }))
          .sort((left, right) => left.PartNumber - right.PartNumber);
        break;
      }

      if (!isUrlExpiredError(partUploadFailed) || rebegins === MAX_REBEGINS || signal.aborted) {
        throw partUploadFailed;
      }
    }

    if (!uploadId) throw new Error("The upload session could not be established.");
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");

    await completeUpload(apiBase, uploadId, parts, signal);
    useUploadStore.getState().setStatus(entryId, "completed");
  } catch (error) {
    if (isAborted(error) || signal.aborted) {
      if (uploadId) await abortUpload(apiBase, uploadId);
      useUploadStore.getState().setStatus(entryId, "cancelled");
      return;
    }
    const message =
      error instanceof Error ? error.message : "The upload failed for an unknown reason.";
    useUploadStore.getState().setStatus(entryId, "failed", message);
  } finally {
    dropUploadRuntime(entryId);
  }
}
