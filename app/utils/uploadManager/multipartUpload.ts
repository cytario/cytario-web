import { isUrlExpiredError, withRetries } from "./retry";
import { uploadSemaphore } from "./semaphore";
import type { PartTransport } from "./transport";
import { transport as defaultTransport } from "./transport";
import { useUploadStore } from "./uploadStore";

export const PART_SIZE_BYTES = 10 * 1024 * 1024;

const MAX_REBEGINS = 5;
const PART_TIMEOUT_MS = 5 * 60 * 1000;

/** The part-URL endpoint's page size; one small JSON response per request. */
const URL_PAGE_SIZE = 50;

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
  part_count: number;
  url_expires_seconds: number;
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

/** One page of presigned part URLs, minted on demand by the control plane. */
async function listPartUrls(
  apiBase: string,
  uploadId: string,
  from: number,
  count: number,
  signal?: AbortSignal,
): Promise<Map<number, string>> {
  const response = await fetch(
    `${apiBase}/storage/uploads/${encodeURIComponent(uploadId)}/part-urls` +
      `?from=${from}&count=${count}`,
    { credentials: "same-origin", signal },
  );
  if (!response.ok) {
    throw await readControlError(response, "The part-upload URLs could not be obtained.");
  }
  const body = (await response.json()) as { urls: { part_number: number; url: string }[] };
  return new Map(body.urls.map((entry) => [entry.part_number, entry.url]));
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
  }).catch((error: unknown) => {
    console.warn("upload abort request failed (best-effort):", error);
  });
}

const isAborted = (error: unknown): boolean =>
  error instanceof DOMException && error.name === "AbortError";

/**
 * Upload one file browser-direct: begin (or resume) the server-planned
 * multipart session, then PUT each part through the shared semaphore with
 * per-part retry, fetching presigned part URLs in small pages as the transfer
 * needs them (a 10,000-part file never materializes one huge URL response).
 * A URL set that expires mid-transfer (signature or embedded credential)
 * re-begins the session — the resume response carries the acknowledged parts'
 * ETags and progress rebases to them — then complete submits an ETag for every
 * part number in the plan.
 */
export async function uploadFile(
  entryId: string,
  apiBase: string,
  connectionId: string,
): Promise<void> {
  const runtime = runtimes.get(entryId);
  const entry = useUploadStore.getState().entries.find((candidate) => candidate.id === entryId);
  if (!runtime || !entry) {
    if (runtime) dropUploadRuntime(entryId);
    return;
  }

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
      const partCount = beginResponse.part_count;
      const resumedEtags = new Map<number, string>(
        (beginResponse.uploaded_parts ?? []).map((part) => [part.partNumber, part.etag]),
      );
      // Rebase progress to the parts that are actually on the storage side:
      // a re-begin after URL expiry (or a resume of a prior session) would
      // otherwise double-count bytes from parts whose PUT was retried.
      const completedBytes = [...resumedEtags.keys()].reduce((sum, partNumber) => {
        const start = (partNumber - 1) * PART_SIZE_BYTES;
        return sum + Math.min(PART_SIZE_BYTES, file.size - start);
      }, 0);
      useUploadStore.getState().setBytes(entryId, completedBytes);

      parts = [];
      const etagsByPartNumber = new Map<number, string>();
      let partUploadFailed: unknown;
      let partUploadFailedSet = false;

      // URL pages are fetched as the transfer consumes them (shared,
      // deduplicated: several concurrent parts of the same page wait on one
      // control request), so a 10,000-part file never mints all its URLs at
      // once and a resume only mints the parts it still needs. The last page
      // is clamped to the plan: the part-URL endpoint rejects a range that
      // runs past the upload's part count.
      const urlPages = new Map<number, Promise<Map<number, string>>>();
      const partUrl = (partNumber: number): Promise<string> => {
        const pageFrom = Math.floor((partNumber - 1) / URL_PAGE_SIZE) * URL_PAGE_SIZE + 1;
        let page = urlPages.get(pageFrom);
        if (!page) {
          const pageCount = Math.min(URL_PAGE_SIZE, partCount - pageFrom + 1);
          page = withRetries(
            () => listPartUrls(apiBase, beginResponse.upload_id, pageFrom, pageCount, signal),
            { signal, attempts: 3 },
          );
          urlPages.set(pageFrom, page);
        }
        return page.then((urls) => {
          const url = urls.get(partNumber);
          if (!url) throw new Error("The part-upload URL was not returned.");
          return url;
        });
      };

      await Promise.all(
        Array.from({ length: partCount }, (_, index) => index + 1).map(async (partNumber) => {
          const start = (partNumber - 1) * PART_SIZE_BYTES;
          const end = Math.min(start + PART_SIZE_BYTES, file.size);
          if (start >= file.size) return;

          const resumedEtag = resumedEtags.get(partNumber);
          if (resumedEtag !== undefined) {
            etagsByPartNumber.set(partNumber, resumedEtag);
            return;
          }

          try {
            const url = await partUrl(partNumber);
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
