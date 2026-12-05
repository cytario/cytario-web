import { load as loadYaml } from "js-yaml";
import { readFile } from "node:fs/promises";

import { CONNECTIONS_API_SECRET_HEADER } from "~/.server/connections/connectionsApiAuth.server";
import { createLabel } from "~/.server/logging";
import { findBucketByName } from "~/.server/providers/bucketCatalog.server";
import { createCatalogCache } from "~/.server/providers/catalogCache.server";
import { cytarioConfig } from "~/config";
import type { BucketCatalog } from "~/utils/bucketCatalog.schema";
import {
  type AccessLevel,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderRole,
  isAccessLevel,
  providerCatalogSchema,
} from "~/utils/providerCatalog.schema";

const label = createLabel("providers", "cyan");

const PROVIDERS_LOOKUP_PATH = "/org/providers";
const PROVIDERS_LOOKUP_HEADER = "X-Providers-Lookup-Secret";
const PROVIDERS_LOOKUP_TIMEOUT_MS = 10_000;

/** The portal refused the lookup's token — retryable, never memoized. */
export class PortalLookupUnauthorizedError extends Error {
  constructor() {
    super("The connection to the admin portal is unavailable right now. Try again shortly.");
    this.name = "PortalLookupUnauthorizedError";
  }
}

/** The user-mode portal lookup requires a non-empty token — an empty one must
 * fail closed rather than degrade to the service path (org resolved by alias,
 * membership check skipped). */
export class PortalUserTokenRequiredError extends Error {
  constructor() {
    super("The provider catalog requires a user token for this lookup.");
    this.name = "PortalUserTokenRequiredError";
  }
}

export const BUILTIN_PUBLIC_PROVIDER_ID = "public-datasets";
const BUILTIN_PUBLIC_PROVIDER_NAME = "Public";

// Runs inside the cached fetcher, so the built-in is appended once per fetch —
// never on a cache hit — and an org's own public provider with the same id
// wins: the built-in is additive, it never replaces a catalog row.
function withBuiltinPublicProvider(catalog: ProviderCatalog): ProviderCatalog {
  if (!cytarioConfig.providers.builtinPublicProvider.endpoint) return catalog;
  if (catalog.providerConnections.some((c) => c.id === BUILTIN_PUBLIC_PROVIDER_ID)) {
    return catalog;
  }
  return {
    ...catalog,
    providerConnections: [
      ...catalog.providerConnections,
      {
        id: BUILTIN_PUBLIC_PROVIDER_ID,
        name: BUILTIN_PUBLIC_PROVIDER_NAME,
        providerType: "aws",
        endpoint: cytarioConfig.providers.builtinPublicProvider.endpoint,
        region: cytarioConfig.providers.builtinPublicProvider.region,
        status: "connected",
        isPublic: true,
        entitled: true,
      },
    ],
  };
}

// The lookup is advisory: on staleness or unavailability the caller degrades
// to a clear error rather than blocking. Fail-closed fetch-through — every
// call beyond the burst window re-reads its source, and failures are
// memoized (backoff) so an outage fails fast instead of round-tripping the
// portal per request.
export const providerCatalogCache = createCatalogCache<ProviderCatalog>(
  async (organization, mode, accessToken) =>
    withBuiltinPublicProvider(
      cytarioConfig.providers.source === "portal"
        ? await fetchPortalCatalog(organization, mode, accessToken)
        : await loadOssCatalog(),
    ),
  // `portal:<org>` is shared across the tokens of one org within the burst
  // window; the portal's per-org membership check (authMiddleware's validated
  // org) is the boundary that makes sharing safe.
  (organization, mode) =>
    cytarioConfig.providers.source === "portal" ? `portal-${mode}:${organization}` : "oss",
  (error) => error instanceof PortalLookupUnauthorizedError,
);

export async function getProviderCatalog(
  organization: string,
  accessToken: string,
): Promise<ProviderCatalog> {
  if (cytarioConfig.providers.source === "portal" && !accessToken) {
    throw new PortalUserTokenRequiredError();
  }
  return providerCatalogCache.get(organization, accessToken);
}

/** Service-authenticated lookup: the portal resolves the org by alias from
 * its database, trusting the connections-API secret — no user bearer, so it
 * also serves callers holding no user token. */
export async function getProviderCatalogForService(organization: string): Promise<ProviderCatalog> {
  return providerCatalogCache.getForService(organization);
}

async function fetchPortalCatalog(
  organization: string,
  mode: "user" | "service",
  accessToken?: string,
): Promise<ProviderCatalog> {
  const { portalInternalUrl, lookupSecret, connectionsApiSecret } = cytarioConfig.providers;
  if (!portalInternalUrl || !lookupSecret) {
    throw new Error(
      "Provider lookup is misconfigured: PORTAL_INTERNAL_URL and PROVIDERS_LOOKUP_SECRET are required in an admin-portal build.",
    );
  }

  const url = new URL(PROVIDERS_LOOKUP_PATH, ensureTrailingSlash(portalInternalUrl));
  url.searchParams.set("org", organization);

  const headers: Record<string, string> = {
    [PROVIDERS_LOOKUP_HEADER]: lookupSecret,
  };
  if (mode === "user") {
    if (!accessToken) throw new PortalUserTokenRequiredError();
    headers["Authorization"] = `Bearer ${accessToken}`;
  } else {
    if (!connectionsApiSecret) {
      throw new Error(
        "Service-authenticated provider lookup is misconfigured: CONNECTIONS_API_SECRET is required when no user token is presented.",
      );
    }
    headers[CONNECTIONS_API_SECRET_HEADER] = connectionsApiSecret;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(PROVIDERS_LOOKUP_TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`${label} Provider lookup request failed:`, error);
    throw new Error(
      "The connection to the admin portal is unavailable right now. Try again shortly.",
    );
  }

  if (!response.ok) {
    console.error(`${label} Provider lookup returned ${response.status}`);
    // The portal refusing a USER token — often a session minted before the org
    // existed — heals on the next request, so the cache never pins it. A
    // service-auth 401 is a bad secret and fails fast like any other fault.
    if (response.status === 401 && mode === "user") {
      throw new PortalLookupUnauthorizedError();
    }
    throw new Error(
      "The connection to the admin portal is unavailable right now. Try again shortly.",
    );
  }

  const raw = await response.json();
  return providerCatalogSchema.parse(raw);
}

async function loadOssCatalog(): Promise<ProviderCatalog> {
  const { ossConfigPath } = cytarioConfig.providers;
  if (!ossConfigPath) {
    throw new Error(
      "Provider catalog is misconfigured: PROVIDERS_OSS_CONFIG_PATH is required in an OSS build.",
    );
  }

  let fileContents: string;
  try {
    fileContents = await readFile(ossConfigPath, "utf8");
  } catch (error) {
    console.error(`${label} Failed to read OSS provider config at ${ossConfigPath}:`, error);
    throw new Error(`Provider catalog file could not be read at ${ossConfigPath}.`);
  }

  const parsed = loadYaml(fileContents);
  return providerCatalogSchema.parse(parsed);
}

function ensureTrailingSlash(base: string): string {
  return base.endsWith("/") ? base : `${base}/`;
}

/** Look up a provider connection by id within a catalog. */
export function findProviderConnection(
  catalog: ProviderCatalog,
  providerConnectionId: string,
): ProviderConnection | undefined {
  return catalog.providerConnections.find((c) => c.id === providerConnectionId);
}

// Exactly one role is provisioned per (provider connection, bucket, level),
// so the level + connection pin the role; when the bucket row id is known it
// must match, otherwise the first role with the level under the connection
// is used.
export function findStorageRole(
  catalog: ProviderCatalog,
  refs: { providerConnectionId: string; accessLevel: AccessLevel; bucketId?: string },
): ProviderRole | undefined {
  return catalog.providerRoles.find(
    (r) =>
      r.providerConnectionId === refs.providerConnectionId &&
      r.accessLevel === refs.accessLevel &&
      (refs.bucketId === undefined || r.bucketIds.includes(refs.bucketId)),
  );
}

export interface ConnectionProvider {
  providerType: ProviderConnection["providerType"];
  endpoint: string | null;
  region: string;
  /** Null on a RustFS provider — no ARN exists; AWS paths fail closed on it. */
  roleArn: string | null;
  allowedScopes: string[];
  accessLevel: AccessLevel;
  isPublic: boolean;
}

export interface ResolvedConnectionGrant {
  scope: string;
  /** Null on a RustFS provider — no ARN exists; AWS paths fail closed on it. */
  roleArn: string | null;
  accessLevel: AccessLevel;
}

// `allowsSharing` is true when ANY of the connection's resolvable grants'
// roles is Admin-level; the per-grant `roleArn` lives on the grants.
export interface ResolvedConnectionProviderWithGrants {
  providerType: ProviderConnection["providerType"];
  endpoint: string | null;
  region: string;
  allowsSharing: boolean;
  grants: ResolvedConnectionGrant[];
  isPublic: boolean;
  /** False when the org's plan does not cover private providers: the connection
   * stays listed but must never produce a credential. */
  entitled: boolean;
}

// The portal provisions exactly one role per (connection, bucket, level), so
// the grant's level pins the role; with the bucket catalog supplied the role
// is matched on the bucket row id. Grants whose level has no role for the
// bucket are silently dropped (they cannot contribute a Principal or a
// credential); `undefined` means the provider connection itself is stale.
export function resolveConnectionProviderWithGrants(
  catalog: ProviderCatalog,
  connection: {
    providerConnectionId: string;
    bucketName: string;
    publicEndpoint?: string | null;
    publicRegion?: string | null;
    grants: Array<{ scope: string; accessLevel: string }>;
  },
  bucketCatalog?: BucketCatalog,
): ResolvedConnectionProviderWithGrants | undefined {
  const providerConnection = findProviderConnection(catalog, connection.providerConnectionId);
  if (!providerConnection) return undefined;

  const bucketRow = bucketCatalog
    ? findBucketByName(bucketCatalog, providerConnection.id, connection.bucketName)
    : undefined;

  // A public provider is credential-less and read-only: the bucket's own
  // public-read policy is the entire entitlement, so each stored grant maps to
  // a synthesized read-only, ARN-less grant regardless of the stored level,
  // and folder sharing stays off.
  if (providerConnection.isPublic) {
    const grants: ResolvedConnectionGrant[] = [];
    for (const grant of connection.grants) {
      if (!isAccessLevel(grant.accessLevel)) continue;
      grants.push({ scope: grant.scope, roleArn: null, accessLevel: "read-only" });
    }
    return {
      providerType: providerConnection.providerType,
      endpoint: connection.publicEndpoint ?? providerConnection.endpoint,
      // A public bucket may live in another region than the provider's
      // default; the region discovered at creation (from the provider's
      // wrong-region redirect) addresses it correctly.
      region: connection.publicRegion ?? providerConnection.region,
      allowsSharing: false,
      grants,
      isPublic: true,
      entitled: providerConnection.entitled,
    };
  }

  const grants: ResolvedConnectionGrant[] = [];
  let allowsSharing = false;
  for (const grant of connection.grants) {
    if (!isAccessLevel(grant.accessLevel)) continue;
    const providerRole = findStorageRole(catalog, {
      providerConnectionId: providerConnection.id,
      accessLevel: grant.accessLevel,
      ...(bucketRow ? { bucketId: bucketRow.id } : {}),
    });
    if (!providerRole) continue;
    grants.push({
      scope: grant.scope,
      roleArn: providerRole.roleArn,
      accessLevel: providerRole.accessLevel,
    });
    if (providerRole.accessLevel === "admin") allowsSharing = true;
  }

  return {
    providerType: providerConnection.providerType,
    endpoint: providerConnection.endpoint,
    region: providerConnection.region,
    allowsSharing,
    grants,
    isPublic: false,
    entitled: providerConnection.entitled,
  };
}
