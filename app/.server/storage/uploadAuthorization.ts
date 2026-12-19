import type { AuthContextData } from "~/.server/auth/authMiddleware";
import { pickGrantForUser } from "~/.server/auth/getSessionCredentials";
import { exchangePortalAccessToken } from "~/.server/auth/orgTokenExchange";
import { getBucketCatalog } from "~/.server/providers/bucketCatalog.server";
import {
  getProviderCatalog,
  resolveConnectionProviderWithGrants,
} from "~/.server/providers/providerCatalog.server";
import { getConnection } from "~/routes/connections/connections.server";
import type { ConnectionConfigWithGrants } from "~/routes/connections/connections.server";

/** Error carrying the HTTP status the route should answer it with. */
export class UploadAuthorizationError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "UploadAuthorizationError";
  }
}

/**
 * Resolves the connection with the request org's prefilter, the catalog
 * (bucket-catalog-resolved grants), and the general-write requirement the
 * browser-direct upload data plane needs. Mirrors the objectStore's
 * resolveWritableConnection: only catalog-resolved grants vote on the write
 * level — raw stored grants would false-pass public or stale connections.
 */
export async function resolveWritableUploadConnection(
  authContextData: AuthContextData,
  connectionId: string,
  objectPath: string,
): Promise<{
  connection: ConnectionConfigWithGrants;
}> {
  const connection = await getConnection(
    authContextData.user,
    authContextData.requestOrganization,
    connectionId,
  );
  if (!connection) {
    throw new UploadAuthorizationError(
      403,
      `Connection "${connectionId}" not found or not visible to the user`,
    );
  }

  const portalToken = await exchangePortalAccessToken(
    authContextData.sessionId,
    authContextData.requestOrganization,
    authContextData.authTokens.accessToken,
  );
  const catalog = await getProviderCatalog(authContextData.requestOrganization, portalToken);
  const bucketCatalog = await getBucketCatalog(
    authContextData.requestOrganization,
    portalToken,
  ).catch(() => undefined);
  const resolved = resolveConnectionProviderWithGrants(catalog, connection, bucketCatalog);
  if (!resolved) {
    throw new UploadAuthorizationError(
      403,
      `Connection "${connection.name}" has a stale provider reference`,
    );
  }

  // Only grants the user can actually claim vote on the write level, mirroring
  // the credential mint's pickGrantForUser — catalog-resolved grants the user
  // cannot see would otherwise false-pass public or stale scoped grants.
  const grant = pickGrantForUser(
    resolved,
    authContextData.user,
    authContextData.requestOrganization,
  );
  const permitsGeneralWrite =
    grant !== undefined && (grant.accessLevel === "read-write" || grant.accessLevel === "admin");
  if (!permitsGeneralWrite) {
    throw new UploadAuthorizationError(
      403,
      `Connection "${connection.name}" does not permit general write at path "${objectPath}" — access level must be "read-write" or "admin"`,
    );
  }

  return { connection };
}
