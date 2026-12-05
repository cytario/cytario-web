import type { TransportError } from "./retry";

export interface PutPartOptions {
  onProgress?: (deltaBytes: number) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PartTransport {
  putPart(url: string, blob: Blob, options?: PutPartOptions): Promise<string>;
}

export class TransportHttpError extends Error implements TransportError {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Upload part failed: ${status}`);
    this.name = "TransportHttpError";
  }
}

const partTimeout = (timeoutMs: number): { promise: Promise<never>; cancel: () => void } => {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`Upload part timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return {
    promise,
    cancel: () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    },
  };
};

const attachSignal = (signal: AbortSignal | undefined, xhr: XMLHttpRequest): void => {
  if (!signal) return;
  if (signal.aborted) {
    xhr.abort();
    return;
  }
  signal.addEventListener(
    "abort",
    () => {
      xhr.abort();
    },
    { once: true },
  );
};

function putPartViaXhr(url: string, blob: Blob, options: PutPartOptions): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let lastLoaded = 0;
    let settled = false;
    const timeout = options.timeoutMs ? partTimeout(options.timeoutMs) : undefined;

    const settle = (settleFn: () => void) => {
      if (settled) return;
      settled = true;
      timeout?.cancel();
      settleFn();
    };

    xhr.open("PUT", url);
    attachSignal(options.signal, xhr);

    if (options.signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    xhr.upload.onprogress = (event) => {
      const delta = event.loaded - lastLoaded;
      if (delta > 0) {
        lastLoaded = event.loaded;
        options.onProgress?.(delta);
      }
    };

    xhr.onload = () =>
      settle(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          const etag = xhr.getResponseHeader("ETag");
          if (!etag) {
            reject(new Error("The storage provider returned no ETag for the uploaded part."));
            return;
          }
          resolve(etag.replace(/"/g, ""));
          return;
        }
        const body = typeof xhr.response === "string" ? xhr.response : "";
        reject(new TransportHttpError(xhr.status, body));
      });

    xhr.onerror = () => settle(() => reject(new TypeError("Network error during part upload")));

    xhr.onabort = () => settle(() => reject(new DOMException("Aborted", "AbortError")));

    if (timeout) {
      timeout.promise.catch((error: unknown) => {
        settle(() => {
          xhr.abort();
          reject(error);
        });
      });
    }

    xhr.send(blob);
  });
}

async function putPartViaFetch(url: string, blob: Blob, options: PutPartOptions): Promise<string> {
  const response = await fetch(url, {
    method: "PUT",
    body: blob,
    signal: options.signal,
    credentials: "omit",
  });
  if (!response.ok) {
    throw new TransportHttpError(response.status, await response.text().catch(() => ""));
  }
  const etag = response.headers.get("ETag");
  if (!etag) throw new Error("The storage provider returned no ETag for the uploaded part.");
  return etag.replace(/"/g, "");
}

/**
 * The part data plane. XHR first — only XHR reports upload byte progress;
 * the fetch fallback (no onProgress) serves environments without a usable XHR.
 */
export const transport: PartTransport = {
  putPart(url, blob, options = {}) {
    if (typeof XMLHttpRequest === "function") {
      return putPartViaXhr(url, blob, options);
    }
    return putPartViaFetch(url, blob, options);
  },
};
