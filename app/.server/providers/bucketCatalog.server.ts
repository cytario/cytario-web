import { CONNECTIONS_API_SECRET_HEADER } from "~/.server/connections/connectionsApiAuth.server";
import { createLabel } from "~/.server/logging";
import { createCatalogCache } from "~/.server/providers/catalogCache.server";
import { cytarioConfig } from "~/config";
import { type BucketCatalog, bucketCatalogSchema } from "~/utils/bucketCatalog.schema";

const label = createLabel("providers", "cyan");

const BUCKETS_LOOKUP_PATH = "/org/buckets";
const BUCKETS_LOOKUP_HEADER = "X-Providers-Lookup-Secret";
const BUCKETS_LOOKUP_TIMEOUT_MS = 10_000;

/** The portal refused the lookup's token — retryable, never memoized. */
export class PortalBucketLookupUnauthorizedError extends Error {
  constructor() {
    super("The connection to the admin portal is unavailable right now. Try again shortly.");
    this.name = "PortalBucketLookupUnauthorizedError";
  }
}

/** The portal lookup's auth modes are exclusive: the user path requires a
 * non-empty token; the service secret is reserved for the service path. */
export class BucketCatalogTokenRequiredError extends Error {
  constructor() {
    super("The bucket catalog requires a user token for this lookup.");
    this.name = "BucketCatalogTokenRequiredError";
  }
}

// Present only in admin-portal builds (EE & SaaS); OSS builds have no portal
// and the bucket is entered as free text. The lookup is advisory: on
// staleness or unavailability the caller degrades to a clear error.
export const bucketCatalogCache = createCatalogCache<BucketCatalog>(
  fetchPortalBuckets,
  (organization, mode) => `portal-${mode}:${organization}`,
  (error) => error instanceof PortalBucketLookupUnauthorizedError,
);

export async function getBucketCatalog(
  organization: string,
  accessToken: string,
): Promise<BucketCatalog> {
  if (!accessToken) throw new BucketCatalogTokenRequiredError();
  return bucketCatalogCache.get(organization, accessToken);
}

/** Service-authenticated lookup: the portal resolves the org by alias, no user bearer. */
export async function getBucketCatalogForService(organization: string): Promise<BucketCatalog> {
  return bucketCatalogCache.getForService(organization);
}

async function fetchPortalBuckets(
  organization: string,
  mode: "user" | "service",
  accessToken?: string,
): Promise<BucketCatalog> {
  const { portalInternalUrl, lookupSecret, connectionsApiSecret } = cytarioConfig.providers;
  if (!portalInternalUrl || !lookupSecret) {
    throw new Error(
      "Bucket lookup is misconfigured: PORTAL_INTERNAL_URL and PROVIDERS_LOOKUP_SECRET are required in an admin-portal build.",
    );
  }

  const url = new URL(BUCKETS_LOOKUP_PATH, ensureTrailingSlash(portalInternalUrl));
  url.searchParams.set("org", organization);

  const headers: Record<string, string> = {
    [BUCKETS_LOOKUP_HEADER]: lookupSecret,
  };
  if (mode === "user") {
    if (!accessToken) throw new BucketCatalogTokenRequiredError();
    headers["Authorization"] = `Bearer ${accessToken}`;
  } else {
    if (!connectionsApiSecret) {
      throw new Error(
        "Service-authenticated bucket lookup is misconfigured: CONNECTIONS_API_SECRET is required when no user token is presented.",
      );
    }
    headers[CONNECTIONS_API_SECRET_HEADER] = connectionsApiSecret;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(BUCKETS_LOOKUP_TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`${label} Bucket lookup request failed:`, error);
    throw new Error(
      "The connection to the admin portal is unavailable right now. Try again shortly.",
    );
  }

  if (!response.ok) {
    console.error(`${label} Bucket lookup returned ${response.status}`);
    // A user-token 401 heals on the next request, so the cache never pins it;
    // a service-auth 401 is a bad secret and fails fast like any other fault.
    if (response.status === 401 && mode === "user") {
      throw new PortalBucketLookupUnauthorizedError();
    }
    throw new Error(
      "The connection to the admin portal is unavailable right now. Try again shortly.",
    );
  }

  const raw = await response.json();
  return bucketCatalogSchema.parse(raw);
}

function ensureTrailingSlash(base: string): string {
  return base.endsWith("/") ? base : `${base}/`;
}

/** Look up a registered bucket by its bucket name within a catalog. */
export function findBucketByName(
  catalog: BucketCatalog,
  providerConnectionId: string,
  bucketName: string,
): BucketCatalog["buckets"][number] | undefined {
  return catalog.buckets.find(
    (b) => b.providerConnectionId === providerConnectionId && b.bucketName === bucketName,
  );
}
