import { toIdentity, type UserProfile } from "./auth/getUserInfo";
import { exchangePortalAccessToken } from "./auth/orgTokenExchange";
import type { AuthTokens } from "./auth/sessionStorage";
import { createLabel } from "./logging";
import { hasGates, runGates } from "./pluginGates";
import { findProviderConnection, getProviderCatalog } from "./providers/providerCatalog.server";
import type { GateRequest, Identity } from "@cytario/plugin-api";
import { cytarioConfig } from "~/config";
import { getConnection } from "~/routes/connections/connections.server";
import type { ConnectionGateFacts, LockedConnection } from "~/utils/lockedConnection";
import {
  connectionIdFromCyberduckProfilePath,
  connectionIdFromOrgPath,
  organizationFromPath,
  orgPath,
  stripOrgPath,
} from "~/utils/orgPath";

export type GateResource = NonNullable<GateRequest["resource"]>;

const label = createLabel("gates", "magenta");

const FORM_CONTENT_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data"];

// The catalog is advisory (unknown ≠ error, the plugin decides what unknown means); a portal build keeps the fact unknown without a token, while the local OSS catalog needs none.
async function providerIsPublic(
  organization: string,
  providerConnectionId: string,
  accessToken: string | undefined,
): Promise<boolean | undefined> {
  if (cytarioConfig.providers.source === "portal" && !accessToken) return undefined;
  try {
    const catalog = await getProviderCatalog(organization, accessToken ?? "");
    return findProviderConnection(catalog, providerConnectionId)?.isPublic;
  } catch (error) {
    console.warn(`${label} Could not resolve the provider's publicness:`, error);
    return undefined;
  }
}

/** Per-org portal token for the catalog lookup, when the build has a portal. */
async function portalAccessTokenFor(
  organization: string,
  sessionId: string,
  subjectToken: string,
): Promise<string | undefined> {
  if (cytarioConfig.providers.source !== "portal") return undefined;
  try {
    return await exchangePortalAccessToken(sessionId, organization, subjectToken);
  } catch (error) {
    console.warn(`${label} Portal token exchange failed, the catalog fact stays unknown:`, error);
    return undefined;
  }
}

const formContentType = (request: Request): boolean => {
  const contentType = request.headers.get("content-type") ?? "";
  return FORM_CONTENT_TYPES.some((type) => contentType.includes(type));
};

// Read off a clone so the action still owns the body; validation stays there — this only feeds the fact.
async function submittedFields(request: Request): Promise<FormData | undefined> {
  if (!formContentType(request)) return undefined;
  try {
    return await request.clone().formData();
  } catch (error) {
    console.warn(`${label} Could not read the submitted form:`, error);
    return undefined;
  }
}

const stringField = (form: FormData, name: string): string | undefined => {
  const value = form.get(name);
  return typeof value === "string" && value !== "" ? value : undefined;
};

interface GateResourceRequest {
  request: Request;
  url: URL;
  user: UserProfile;
  organization: string;
  sessionId: string;
  authTokens: AuthTokens;
}

/** Best-effort facts a gate may consult, resolved ahead of credential minting. */
export async function resolveGateResource({
  request,
  url,
  user,
  organization,
  sessionId,
  authTokens,
}: GateResourceRequest): Promise<GateResource | undefined> {
  if (!hasGates()) return undefined;

  const publicnessOf = async (providerConnectionId: string): Promise<boolean | undefined> =>
    providerIsPublic(
      organization,
      providerConnectionId,
      await portalAccessTokenFor(organization, sessionId, authTokens.accessToken),
    );

  /** Only the connection row names its provider, so one org-scoped, canSee-filtered read. */
  const existingConnectionFacts = async (
    connectionId: string,
  ): Promise<GateResource | undefined> => {
    const connection = await getConnection(user, organization, connectionId).catch(
      (error: unknown) => {
        console.warn(`${label} Could not read the connection for its gate facts:`, error);
        return null;
      },
    );
    if (!connection) return { connectionId };
    return {
      connectionId,
      isPublic: await publicnessOf(connection.providerConnectionId),
    };
  };

  const connectionId =
    connectionIdFromOrgPath(url.pathname) ?? connectionIdFromCyberduckProfilePath(url.pathname);
  if (connectionId) return existingConnectionFacts(connectionId);

  if (request.method !== "POST" && request.method !== "PATCH") return undefined;
  if (organizationFromPath(url.pathname) === undefined || stripOrgPath(url.pathname) !== "/") {
    return undefined;
  }

  const form = await submittedFields(request);
  if (!form) return undefined;

  // A create has no target row yet, so the submitted reference is the fact. For
  // every other intent the fact must describe the EXISTING target: trusting a
  // submitted reference there would let a write on a private connection claim
  // a public provider.
  const isCreateIntent = request.method === "POST" && stringField(form, "_intent") === undefined;
  if (isCreateIntent) {
    const providerConnectionId = stringField(form, "providerConnectionId");
    if (!providerConnectionId) return undefined;
    return { isPublic: await publicnessOf(providerConnectionId) };
  }

  const targetConnectionId = stringField(form, "connectionId");
  if (targetConnectionId) return existingConnectionFacts(targetConnectionId);

  // A share with no target row yet still names the provider it builds from.
  if (stringField(form, "_intent") === "share") {
    const providerConnectionId = stringField(form, "providerConnectionId");
    if (!providerConnectionId) return undefined;
    return { isPublic: await publicnessOf(providerConnectionId) };
  }

  return undefined;
}

// Asked once per connection — the same question a browse of it would ask, so the listing and the browse cannot disagree; a lock or a deny both stop the request.
export async function lockedConnections(
  user: UserProfile,
  organization: string,
  connections: readonly ConnectionGateFacts[],
): Promise<LockedConnection[]> {
  if (!hasGates()) return [];

  const identity = toIdentity(user, organization);
  const verdicts = await Promise.all(
    connections.map(async ({ connectionId, isPublic }): Promise<LockedConnection | undefined> => {
      const outcome = await runGates({
        url: orgPath(organization, `/${connectionId}`),
        method: "GET",
        identity,
        resource: { connectionId, ...(isPublic === undefined ? {} : { isPublic }) },
      });
      if (outcome.kind !== "lock" && outcome.kind !== "deny") return undefined;
      // The first locked connection's copy is the whole set's copy in practice.
      const { message, resolveUrl, resolveLabel } = outcome;
      return {
        id: connectionId,
        ...(message ? { message } : {}),
        ...(resolveUrl ? { resolveUrl } : {}),
        ...(resolveLabel ? { resolveLabel } : {}),
      };
    }),
  );

  return verdicts.filter((verdict): verdict is LockedConnection => verdict !== undefined);
}

/** The refusal a locked or denied connection throws: the gate's own copy and
 * call to action, serialized the same way a request-level denial is. */
export async function gateRefusal(
  identity: Identity,
  organization: string,
  facts: ConnectionGateFacts,
): Promise<Response | undefined> {
  if (!hasGates()) return undefined;

  const outcome = await runGates({
    url: orgPath(organization, `/${facts.connectionId}`),
    method: "GET",
    identity,
    resource: {
      connectionId: facts.connectionId,
      ...(facts.isPublic === undefined ? {} : { isPublic: facts.isPublic }),
    },
  });
  if (outcome.kind !== "lock" && outcome.kind !== "deny") return undefined;

  const refusal = new Response(
    JSON.stringify({
      error: outcome.message ?? "This connection is not available on your plan.",
      ...("resolveUrl" in outcome && outcome.resolveUrl ? { resolveUrl: outcome.resolveUrl } : {}),
      ...("resolveLabel" in outcome && outcome.resolveLabel
        ? { resolveLabel: outcome.resolveLabel }
        : {}),
    }),
    { status: 402, headers: { "Content-Type": "application/json" } },
  );
  return refusal;
}

/** Whether the gates lock this connection for this identity. No gates in the
 * build (OSS): never locked — the entitlement question belongs to a plugin, and
 * the host core carries no billing policy of its own. */
export async function isConnectionLocked(
  identity: Identity,
  organization: string,
  facts: ConnectionGateFacts,
): Promise<boolean> {
  return (await gateRefusal(identity, organization, facts)) !== undefined;
}
