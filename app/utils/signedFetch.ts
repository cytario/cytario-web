import { Sha256 } from "@aws-crypto/sha256-browser";
import type { Credentials } from "@aws-sdk/client-sts";
import { SignatureV4 } from "@smithy/signature-v4";

import { ExpiredCredentialsError, requestCredentialsRefresh } from "~/utils/credentialsRefresh";
import { sanitizeHeaders } from "~/utils/sanitizeHeaders";
import { isAnnotationsSidecarPath, isSettingsSidecarPath } from "~/utils/sidecarKey";

export type SignedFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Lowercase header names the SigV4 signer emits. The CORS probe lists these
 * in `Access-Control-Request-Headers` so the OPTIONS preflight carries the
 * same set as the eventual GET.
 */
export const SIGNED_REQUEST_HEADERS = [
  "authorization",
  "x-amz-content-sha256",
  "x-amz-date",
  "x-amz-security-token",
] as const;

/** Thrown when a fetch fails before a Response — a bucket CORS
 * misconfiguration or a CSP connect-src block, indistinguishable as a fetch
 * TypeError, so the message names both. Caller paths instanceof-check this
 * for a dedicated toast. */
export class CorsLikelyError extends Error {
  public readonly host: string;
  public readonly origin: string;

  constructor(host: string, origin: string, cause?: unknown) {
    super(
      `Browser was blocked from reading "${host}" — either a CORS misconfiguration on the bucket, or the host is not permitted by the app's Content-Security-Policy.`,
    );
    this.name = "CorsLikelyError";
    this.host = host;
    this.origin = origin;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

function isLikelyCorsFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const message = error.message ?? "";
  return (
    message.includes("Failed to fetch") ||
    message.includes("Load failed") ||
    message.includes("NetworkError when attempting to fetch resource") ||
    message.includes("NetworkError")
  );
}

function isRetriableGet(init: RequestInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  return (method === "GET" || method === "HEAD") && init.cache !== "no-store";
}

/**
 * Chrome refuses request storms with ERR_INSUFFICIENT_RESOURCES, which
 * surfaces as the same fetch TypeError a genuine CORS failure does. A real
 * CORS failure shows on the very first request; when many requests from this
 * tab are in flight, the TypeError is almost always the refusal, and
 * reporting it as a CORS misconfiguration is misleading. This module counts
 * its own in-flight fetches to tell the two apart.
 */
let inFlightSignedFetches = 0;

async function fetchWithCorsDetection(
  url: string,
  init: RequestInit,
  host: string,
  origin: string,
): Promise<Response> {
  inFlightSignedFetches += 1;
  try {
    return await fetch(url, init);
  } catch (error) {
    // A fetch TypeError is ambiguous: a genuine CORS/network failure and
    // Chrome's ERR_CACHE_OPERATION_NOT_SUPPORTED (it cannot store the 206
    // range responses our tile reads produce) both surface as "Failed to
    // fetch". Retry the idempotent GET once bypassing the browser disk
    // cache — the `response-cache-control` param stays on the URL, so
    // CDN/SW caching is untouched. A cache-op failure now succeeds; a real
    // CORS failure throws again and is reported as such.
    if (isLikelyCorsFailure(error) && isRetriableGet(init)) {
      try {
        return await fetch(url, { ...init, cache: "no-store" });
      } catch (retryError) {
        if (isLikelyCorsFailure(retryError) && inFlightSignedFetches < 2) {
          throw new CorsLikelyError(host, origin, retryError);
        }
        throw retryError;
      }
    }
    if (isLikelyCorsFailure(error) && inFlightSignedFetches < 2) {
      throw new CorsLikelyError(host, origin, error);
    }
    throw error;
  } finally {
    inFlightSignedFetches -= 1;
  }
}

/**
 * Detect expired-token bodies on a cloned response (the caller still owns the
 * unread body). AWS: 400 + `ExpiredToken`; MinIO: 403 + `ExpiredTokenException`.
 */
async function isExpiredTokenResponse(response: Response): Promise<boolean> {
  if (response.status !== 400 && response.status !== 403) return false;
  try {
    const body = await response.clone().text();
    return (
      body.includes("<Code>ExpiredToken</Code>") ||
      body.includes("<Code>ExpiredTokenException</Code>")
    );
  } catch {
    return false;
  }
}

// Tile/chunk bytes are immutable per object version → 7-day cache.
const IMAGE_DATA_CACHE_CONTROL = "private, max-age=604800";

// Sidecars / overlays / JSON companions → 1-hour ceiling so analyst
// regenerations surface without an explicit purge.
const OTHER_DATA_CACHE_CONTROL = "private, max-age=3600";

// Settings sidecars are overwritten mid-session and re-read on reload — the
// browser must revalidate before serving them, otherwise a write serves
// stale bytes until the hour ceiling lapses.
const SETTINGS_CACHE_CONTROL = "private, no-cache";

// Annotation sidecars are read fresh on every viewer load so a peer's latest
// regions are always seen; caching them would hide a collaborator's write.
const ANNOTATIONS_CACHE_CONTROL = "private, no-cache";

// Matches TIFF/OME-TIFF reads and OME-Zarr chunk filenames (digits-only).
function isImageDataPath(pathname: string): boolean {
  return /\.tiff?$/i.test(pathname) || /\/\d+(?:\.\d+)*$/.test(pathname);
}

/**
 * S3's SigV4 canonicalization encodes characters that `encodeURIComponent`
 * leaves unreserved per RFC 3986: `! * ' ( )`. The signer runs with
 * `uriEscapePath: false` (paths are pre-encoded to avoid double-encoding),
 * so these must be manually encoded in the pathname to match what S3
 * computes server-side. Keeps already-encoded sequences intact.
 */
function encodeS3Path(pathname: string): string {
  return pathname.replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * CORS-safelisted request headers for the unsigned path. `If-None-Match` and
 * a request `Cache-Control` are safelisted by name but their VALUES are not,
 * so sending them would force a preflight a public bucket's owner has no
 * reason to allow.
 */
const ANONYMOUS_ALLOWED_HEADERS = new Set(["range", "accept"]);

/**
 * SigV4-signing fetch. Credentials resolve lazily so the signer is rebuilt
 * when `AccessKeyId` rotates. Every GET injects `response-cache-control` so
 * the browser HTTP cache can serve repeat reads without a network round-trip.
 *
 * A null credential means the connection's provider is public: the request
 * goes out unsigned (no SigV4, no `response-cache-control` — S3 rejects it for
 * anonymous requests — safelisted headers only, redirects followed since
 * there is no credential to leak).
 */
export function createSignedFetch(
  getCredentials: () => Credentials | null,
  /**
   * SigV4 signing region, resolved from the connection's provider connection
   * in the catalog; callers that do not carry it fall back to the default.
   */
  region: string | undefined,
  connectionId?: string,
): SignedFetch {
  let cachedKeyId: string | undefined;
  let signer: SignatureV4;

  // Closured so the ExpiredToken retry path can rebuild with refreshed creds.
  const buildSignedRequest = async (
    url: string,
    init: RequestInit | undefined,
    credentials: Credentials,
  ) => {
    if (!credentials.AccessKeyId || !credentials.SecretAccessKey) {
      throw new Error("Invalid credentials: AccessKeyId and SecretAccessKey are required");
    }
    if (credentials.AccessKeyId !== cachedKeyId) {
      signer = new SignatureV4({
        credentials: {
          accessKeyId: credentials.AccessKeyId,
          secretAccessKey: credentials.SecretAccessKey,
          sessionToken: credentials.SessionToken,
        },
        region: region || "eu-central-1",
        service: "s3",
        sha256: Sha256,
        // S3 paths are pre-encoded; the signer must not double-encode.
        uriEscapePath: false,
      });
      cachedKeyId = credentials.AccessKeyId;
    }

    const parsed = new URL(url);

    const method = (init?.method as string) ?? "GET";
    const isRead = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";

    const cacheControl = isSettingsSidecarPath(parsed.pathname)
      ? SETTINGS_CACHE_CONTROL
      : isAnnotationsSidecarPath(parsed.pathname)
        ? ANNOTATIONS_CACHE_CONTROL
        : isImageDataPath(parsed.pathname)
          ? IMAGE_DATA_CACHE_CONTROL
          : OTHER_DATA_CACHE_CONTROL;

    // Signed headers merge LAST so a bypass of `sanitizeHeaders` cannot
    // override the signature.
    const callerHeaders = sanitizeHeaders(init?.headers as Record<string, string> | undefined);

    // Pre-populate the signer's query map so caller-supplied params
    // (e.g. `?versionId=...`) survive — otherwise the wire URL drops them.
    const query: Record<string, string> = Object.fromEntries(parsed.searchParams);
    // `response-cache-control` is a GET/HEAD optimization — skip for PUT/POST.
    if (isRead) {
      query["response-cache-control"] = cacheControl;
    }

    const request = {
      method,
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port ? parseInt(parsed.port) : undefined,
      path: encodeS3Path(parsed.pathname),
      query,
      headers: {
        host: parsed.host,
      },
      // Include the body so the SigV4 signer computes the correct
      // `x-amz-content-sha256` hash — without it, PUT requests would sign an
      // empty body and S3 would reject the signature mismatch.
      ...(init?.body != null ? { body: init.body } : {}),
    };

    const signed = await signer.sign(request);

    // RFC-3986 strict encoding — `URLSearchParams.toString()` form-encodes
    // and would break the signature on reserved characters.
    const wireQuery = Object.entries(query)
      .map(
        ([key, value]) =>
          `${encodeURIComponent(key).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}=${encodeURIComponent(
            value,
          ).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      )
      .join("&");
    const wireUrl = wireQuery
      ? `${parsed.origin}${encodeS3Path(parsed.pathname)}?${wireQuery}`
      : `${parsed.origin}${encodeS3Path(parsed.pathname)}`;

    const browserOrigin =
      typeof window !== "undefined" && typeof window.location?.origin === "string"
        ? window.location.origin
        : "";

    const fetchInit: RequestInit = {
      ...init,
      method: request.method,
      headers: {
        ...callerHeaders,
        ...(signed.headers as Record<string, string>),
      },
      signal: init?.signal,
      // Block redirect-following — `fetch` would otherwise re-send the
      // Authorization header (and the STS token) to whatever host the 30x
      // points at.
      redirect: "error",
    };

    return { wireUrl, fetchInit, host: parsed.host, browserOrigin };
  };

  // The public-provider path: no credential exists, so the request goes out
  // unsigned and CORS-simple. `response-cache-control` must be omitted (S3
  // answers 400 InvalidRequest for anonymous GETs that ask for response
  // headers) and redirects are followed — the global S3 endpoint 301s a
  // non-us-east-1 bucket and there is no credential a redirect could leak.
  const buildAnonymousRequest = (url: string, init?: RequestInit) => {
    const parsed = new URL(url);

    const callerHeaders = sanitizeHeaders(init?.headers as Record<string, string> | undefined);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(callerHeaders)) {
      if (ANONYMOUS_ALLOWED_HEADERS.has(name.toLowerCase())) headers[name] = value;
    }

    const wireUrl = `${parsed.origin}${encodeS3Path(parsed.pathname)}${parsed.search}`;

    const browserOrigin =
      typeof window !== "undefined" && typeof window.location?.origin === "string"
        ? window.location.origin
        : "";

    const fetchInit: RequestInit = {
      ...init,
      method: init?.method,
      headers,
      signal: init?.signal,
      redirect: "follow",
    };

    return { wireUrl, fetchInit, host: parsed.host, browserOrigin };
  };

  const buildRequest = async (url: string, init?: RequestInit) => {
    const credentials = getCredentials();
    if (credentials?.AccessKeyId && credentials.SecretAccessKey) {
      return buildSignedRequest(url, init, credentials);
    }
    if (credentials) {
      throw new Error("Invalid credentials: AccessKeyId and SecretAccessKey are required");
    }
    return buildAnonymousRequest(url, init);
  };

  return async (url: string, init?: RequestInit): Promise<Response> => {
    const first = await buildRequest(url, init);
    const response = await fetchWithCorsDetection(
      first.wireUrl,
      first.fetchInit,
      first.host,
      first.browserOrigin,
    );

    if (await isExpiredTokenResponse(response)) {
      if (!connectionId) {
        throw new ExpiredCredentialsError(
          "STS credentials expired and no connection name was provided to signedFetch.",
        );
      }
      await requestCredentialsRefresh(connectionId);
      const retried = await buildRequest(url, init);
      const retryResponse = await fetchWithCorsDetection(
        retried.wireUrl,
        retried.fetchInit,
        retried.host,
        retried.browserOrigin,
      );
      if (await isExpiredTokenResponse(retryResponse)) {
        throw new ExpiredCredentialsError(
          "STS credentials expired and refresh did not yield a working session.",
          connectionId,
        );
      }
      return retryResponse;
    }

    return response;
  };
}
