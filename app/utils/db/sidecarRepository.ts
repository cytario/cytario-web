import { liveCredentials, resolveResourceId } from "../connectionsStore/selectors";
import { mapWithConcurrency } from "../limitConcurrency";
import { listObjectsClient } from "../listObjects/listObjectsClient";
import { constructS3Url, s3KeyFromUri } from "../resourceId";
import {
  getSidecarKey,
  getSidecarKeyPrefix,
  parseOwnerFromKey,
  type SidecarKind,
} from "../sidecarKey";
import { createSignedFetch, type SignedFetch } from "../signedFetch";

/** Sidecar GETs run in parallel up to this cap — well under the browser's
 *  6-connection per-origin limit, so the image's range reads never queue. */
const SIDECAR_READ_CONCURRENCY = 4;

/**
 * Transport for sidecar files (annotations, settings, …) in the customer's S3
 * bucket. Owns key derivation and read/write of the JSON document, but not its
 * shape: each `kind` layers its own envelope/parsing on top. `owner` is
 * generic (set id for annotations, user id for settings) and treated as an
 * opaque key segment. Single-writer per key: one owner owns one file per kind,
 * so `write` is a full-file overwrite; the all-owners read union is the static
 * `readAll`.
 *
 * Every operation stays on the signed fetch — sidecars are plain JSON, so the
 * viewer never needs the in-browser SQL engine to open an image.
 */
export class SidecarRepository {
  constructor(
    private readonly resourceId: string,
    private readonly owner: string,
  ) {}

  /**
   * Every owner's sidecar of `kind`, read per-file so one unreadable file
   * doesn't fail the rest. Discovery is a prefix listing over the kind's key
   * prefix; content reads go through the signed fetch, so the browser cache
   * policy is the app's own (`response-cache-control=private, no-cache` for
   * both kinds — a peer's mid-session write is never hidden by a cached body).
   */
  static async readAll<T>(
    resourceId: string,
    kind: SidecarKind,
    signedFetch: SignedFetch,
  ): Promise<Record<string, T>> {
    const { connectionId, credentials, region, endpoint, s3Uri, connectionConfig } =
      resolveResourceId(resourceId);
    const prefix = s3KeyFromUri(getSidecarKeyPrefix(s3Uri, kind));
    const { contents, isCapped } = await listObjectsClient(
      {
        id: connectionId,
        bucketName: connectionConfig.bucketName,
        region,
        endpoint,
      },
      credentials,
      { prefix, recursive: true },
    );
    if (isCapped) {
      console.warn(
        `[sidecar] the listing for ${prefix} hit the page cap — some owners' sidecars may be missing`,
      );
    }

    const httpsUrlFor = (key: string) =>
      constructS3Url({ bucketName: connectionConfig.bucketName, region, endpoint }, key);

    const candidates = contents
      .map((object) => object.Key)
      .filter((key): key is string => Boolean(key))
      .map((key) => ({ key, owner: parseOwnerFromKey(key, kind) }))
      .filter(
        (candidate): candidate is { key: string; owner: string } => candidate.owner !== undefined,
      );

    const fetched = await mapWithConcurrency(
      candidates,
      SIDECAR_READ_CONCURRENCY,
      async ({ key, owner }) => ({
        owner,
        content: await SidecarRepository.readViaSignedFetch<T>(key, httpsUrlFor(key), signedFetch),
      }),
    );

    const byOwner: Record<string, T> = {};
    for (const { owner, content } of fetched) {
      if (content !== undefined) byOwner[owner] = content;
    }
    return byOwner;
  }

  /** One sidecar file via the signed fetch. */
  private static async readViaSignedFetch<T>(
    key: string,
    url: string,
    signedFetch: SignedFetch,
  ): Promise<T | undefined> {
    try {
      const response = await signedFetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return JSON.parse(await response.text()) as T;
    } catch (error) {
      console.error(`[sidecar] skipping unreadable ${key}:`, error);
      return undefined;
    }
  }

  /** Full-file overwrite through a signed PUT. */
  async write(kind: SidecarKind, document: Record<string, unknown>): Promise<void> {
    const { connectionId, region, endpoint, s3Uri, connectionConfig } = resolveResourceId(
      this.resourceId,
    );
    const key = s3KeyFromUri(getSidecarKey(s3Uri, kind, this.owner));
    const url = constructS3Url({ bucketName: connectionConfig.bucketName, region, endpoint }, key);
    const signedFetch = createSignedFetch(liveCredentials(connectionId), region, connectionId);
    const response = await signedFetch(url, {
      method: "PUT",
      body: JSON.stringify(document),
    });
    if (!response.ok) {
      throw new Error(`Failed to write the sidecar (HTTP ${response.status})`);
    }
  }

  /** Delete the owner's sidecar. S3 DELETE is idempotent (204 also for a missing
   *  key), so a retry after a partially-completed flush is safe. */
  async delete(kind: SidecarKind): Promise<void> {
    const { connectionId, region, endpoint, s3Uri, connectionConfig } = resolveResourceId(
      this.resourceId,
    );
    const key = s3KeyFromUri(getSidecarKey(s3Uri, kind, this.owner));
    const url = constructS3Url({ bucketName: connectionConfig.bucketName, region, endpoint }, key);
    const signedFetch = createSignedFetch(liveCredentials(connectionId), region, connectionId);
    const response = await signedFetch(url, { method: "DELETE" });
    if (!response.ok) {
      throw new Error(`Failed to delete the sidecar (HTTP ${response.status})`);
    }
  }
}
