import type { Image, ImageMetadata, LoadOptions, Loader } from "@cytario/plugin-api";
import {
  DuplicateRegistrationError,
  formatRegistry,
} from "~/components/ImageViewer/state/formatRegistry";
import {
  liveCredentials,
  resolveResourceId,
  type ResolvedResource,
} from "~/utils/connectionsStore/selectors";
import { companionDirectoryPrefix } from "~/utils/leafDirectory";
import { DEFAULT_MAX_TOTAL } from "~/utils/listingLimits";
import { listObjectsClient } from "~/utils/listObjects/listObjectsClient";
import { createSignedFetch } from "~/utils/signedFetch";

// The built-in OME-TIFF/OME-Zarr handlers otherwise register only when a
// viewer chunk mounts (viewerRegistry module scope), but this capability must
// answer with no viewer ever mounted. The builtins module statically imports
// geotiff/viv, which must stay out of the entry and SSR bundles — hence the
// lazy import, which lands those deps in the shared viewer chunk instead.
let builtinFormatsModule: Promise<{
  registerBuiltinFormats: () => void;
}> | null = null;

/** Ensure the built-in format handlers are registered; safe from any client surface. */
export async function ensureBuiltinFormats(): Promise<void> {
  builtinFormatsModule ??= import("~/components/.client/ImageViewer/state/formats/builtins");
  try {
    const { registerBuiltinFormats } = await builtinFormatsModule;
    registerBuiltinFormats();
  } catch (error) {
    // A failed chunk load must not poison later calls; let the next read retry.
    builtinFormatsModule = null;
    // A collision means another handler already owns the extension (a plugin
    // registered it before any viewer mounted); the resolve below is the
    // decision point. Only chunk-load failures rethrow.
    if (!(error instanceof DuplicateRegistrationError)) {
      throw error;
    }
  }
}

class ImageMetadataImpl implements ImageMetadata {
  async loadImage(
    connectionId: string,
    path: string,
  ): Promise<{ loader: Loader; metadata: Image } | null> {
    try {
      const resourceId = `${connectionId}/${path}`;
      const resolved = resolveResourceId(resourceId);
      const signedFetch = createSignedFetch(
        liveCredentials(connectionId),
        resolved.region,
        connectionId,
      );
      await ensureBuiltinFormats();
      const opts: LoadOptions = { signedFetch };
      const { handler } = formatRegistry.resolve(resolved.httpsUrl);
      // `load()` is the one metadata path: it is the same read the viewer
      // performs, so the characteristics it yields cannot drift from what the
      // analyst sees. Formats build their tile sources lazily, and the loaders
      // derive metadata from headers before any pixel work, so this does not
      // decode image data.
      const loaded = await handler.load(resolved.httpsUrl, opts);
      return { loader: loaded.data, metadata: loaded.metadata };
    } catch {
      // Never throw out of this method; absence is structural, not an error.
      return null;
    }
  }

  async read(connectionId: string, path: string): Promise<Image | null> {
    const loaded = await this.loadImage(connectionId, path);
    return loaded?.metadata ?? null;
  }

  async size(connectionId: string, path: string): Promise<number | null> {
    try {
      const resourceId = `${connectionId}/${path}`;
      const resolved = resolveResourceId(resourceId);
      const signedFetch = createSignedFetch(
        liveCredentials(connectionId),
        resolved.region,
        connectionId,
      );
      const response = await signedFetch(resolved.httpsUrl, { method: "HEAD" });
      if (!response.ok) return null;
      const contentLength = response.headers.get("content-length");
      if (contentLength === null) return null;
      const size = Number(contentLength);
      if (!Number.isFinite(size) || size < 0) return null;
      const companionBytes = await companionSize(resolved, path);
      return size + (companionBytes ?? 0);
    } catch {
      return null;
    }
  }
}

/**
 * Total bytes under a companion-layout file's sibling directory, or `null` when
 * the directory cannot be listed. A companion's payload lives there, so a
 * header-only size understates the run's scratch floor; on failure the caller
 * degrades to the header size alone.
 */
async function companionSize(resolved: ResolvedResource, path: string): Promise<number | null> {
  const companionPrefix = companionDirectoryPrefix(path);
  if (!companionPrefix) return 0;
  const connectionPrefix = resolved.connectionConfig.prefix?.replace(/\/+$/, "");
  const keyPrefix = connectionPrefix ? `${connectionPrefix}/${companionPrefix}` : companionPrefix;
  try {
    const { contents } = await listObjectsClient(
      {
        id: resolved.connectionId,
        bucketName: resolved.connectionConfig.bucketName,
        region: resolved.region,
        endpoint: resolved.endpoint,
      },
      resolved.credentials,
      { prefix: keyPrefix, recursive: true, maxTotal: DEFAULT_MAX_TOTAL },
    );
    return contents.reduce((sum, object) => sum + (object.Size ?? 0), 0);
  } catch {
    return null;
  }
}

export const imageMetadata = new ImageMetadataImpl();
