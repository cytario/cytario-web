import { Sha256 } from "@aws-crypto/sha256-browser";
import { SignatureV4 } from "@smithy/signature-v4";

import { toIdentity } from "./auth/getUserInfo";
import { exchangePortalAccessToken, exchangeOrgIdToken } from "./auth/orgTokenExchange";
import { gateRefusal } from "./gateResourceFacts.server";
import { hostRequestStorage } from "./hostRequestContext";
import { getProviderCatalog } from "./providers/providerCatalog.server";
import { mapResourceEnvelope } from "./resourceEnvelope";
import { assumeRoleWithWebIdentity, sanitizeRoleSessionName } from "./stsSession";
import { ComputeRoleUnavailableError } from "@cytario/plugin-api";
import type { ComputeRolePurpose, ComputeRoleSession, SignedFetch } from "@cytario/plugin-api";
import { cytarioConfig } from "~/config";
import type { ComputeProvider, ComputeRole, ProviderCatalog } from "~/utils/providerCatalog.schema";
import { UPGRADE_LABEL, UPGRADE_NOTE, upgradeUrlFor } from "~/utils/upgrade";

function requireRequestData() {
  const data = hostRequestStorage.getStore();
  if (!data) {
    throw new Error(
      "Host capabilities called outside a request context — ensure the request pipeline sets up hostRequestStorage before plugin loaders/actions run",
    );
  }
  return data;
}

/** The non-entitled compute refusal, a 402 so the UI renders the upgrade CTA. */
function computeEntitlementRefusal(organization: string): Response {
  const resolveUrl = upgradeUrlFor(organization, cytarioConfig.endpoints.portal);
  return new Response(
    JSON.stringify({
      error: UPGRADE_NOTE,
      ...(resolveUrl ? { resolveUrl, resolveLabel: UPGRADE_LABEL } : {}),
    }),
    { status: 402, headers: { "Content-Type": "application/json" } },
  );
}

export function resolveComputeRole(
  catalog: ProviderCatalog,
  providerId: string | undefined,
  organization: string,
  purpose: ComputeRolePurpose = "submit",
): {
  computeProvider: ComputeProvider;
  computeRole: ComputeRole;
  backingConnection: ProviderCatalog["providerConnections"][number];
} {
  const computeProvider = providerId
    ? catalog.computeProviders.find((p) => p.id === providerId && p.status === "connected")
    : catalog.computeProviders.find((p) => p.status === "connected");
  if (!computeProvider) {
    throw new Error(
      providerId
        ? `Compute provider "${providerId}" is not a connected provider of this organization`
        : "No connected compute provider found in the provider catalog",
    );
  }
  // A missing backing row leaves nothing to mint at all.
  const backingConnection = catalog.providerConnections.find(
    (c) => c.id === computeProvider.providerConnectionId,
  );
  if (!backingConnection) {
    if (purpose === "reconcile") {
      throw new ComputeRoleUnavailableError(organization);
    }
    throw computeEntitlementRefusal(organization);
  }
  const computeRole = catalog.computeRoles.find((r) => r.computeProviderId === computeProvider.id);
  if (!computeRole) {
    throw new Error(`No compute role found for compute provider "${computeProvider.displayName}"`);
  }
  return { computeProvider, computeRole, backingConnection };
}

// The plugin never sees an access key or session token — the host signs
// with the minted credentials. CloudWatch Logs endpoints sign with the
// `logs` service; everything else signs as `batch`.
export function createBatchSignedFetch(
  credentials: { AccessKeyId: string; SecretAccessKey: string; SessionToken?: string },
  region: string,
): SignedFetch {
  const signerCredentials = {
    accessKeyId: credentials.AccessKeyId,
    secretAccessKey: credentials.SecretAccessKey,
    sessionToken: credentials.SessionToken,
  };
  const batchSigner = new SignatureV4({
    credentials: signerCredentials,
    region,
    service: "batch",
    sha256: Sha256,
  });
  const logsSigner = new SignatureV4({
    credentials: signerCredentials,
    region,
    service: "logs",
    sha256: Sha256,
  });

  return async (url: string, init?: RequestInit) => {
    const parsedUrl = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers ?? {});
    const body = init?.body;

    // CloudWatch Logs endpoints need a different SigV4 service scope than Batch.
    const signer = parsedUrl.hostname.startsWith("logs.") ? logsSigner : batchSigner;
    const signed = await signer.sign({
      method,
      hostname: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      protocol: parsedUrl.protocol as "https:" | "http:",
      // SigV4 requires `host` in the signed-headers set and Smithy does not
      // add it from `hostname`; without it AWS rejects with "'Host' or
      // ':authority' must be a 'SignedHeader'".
      headers: {
        host: parsedUrl.host,
        ...Object.fromEntries(headers.entries()),
      },
      body: typeof body === "string" ? body : undefined,
    });

    return fetch(url, {
      ...init,
      method,
      headers: signed.headers,
      body,
    });
  };
}

// The plugin never sees an access key or a raw session token — the host is
// the only actor that reads them.
export async function assumeComputeRole(
  providerId?: string,
  organizationOverride?: string,
  purpose: ComputeRolePurpose = "submit",
): Promise<ComputeRoleSession> {
  const { user, authTokens, sessionId, organization: requestOrganization } = requireRequestData();
  const organization = organizationOverride ?? requestOrganization;
  if (!organization) {
    throw new Error("Active organization missing from request context");
  }
  // Portal lookups and the STS mint present narrow per-org tokens: the
  // multi-membership session token is ambiguous to the portal and carries
  // no single-valued ORG claim for the role trusts.
  const [catalog, narrowIdToken] = await Promise.all([
    getProviderCatalog(
      organization,
      await exchangePortalAccessToken(sessionId, organization, authTokens.accessToken),
    ),
    exchangeOrgIdToken(sessionId, organization, authTokens.accessToken),
  ]);
  const { computeProvider, computeRole, backingConnection } = resolveComputeRole(
    catalog,
    providerId,
    organization,
    purpose,
  );

  // Only STARTING a job faces the gate's verdict, and the gate decides under
  // the requesting user's identity — the reconciler's housekeeping mint and a
  // job already running are not re-decided. No gate in the build (OSS): the
  // mint proceeds, same as the catalog's default-entitled did.
  if (purpose === "submit") {
    const { user, identity } = requireRequestData();
    const refusal = await gateRefusal(identity ?? toIdentity(user, organization), organization, {
      connectionId: backingConnection.id,
      isPublic: backingConnection.isPublic,
    });
    if (refusal) throw refusal;
  }

  const credentials = await assumeRoleWithWebIdentity({
    roleArn: computeRole.roleArn,
    roleSessionName: sanitizeRoleSessionName(`compute-${user.sub}`),
    webIdentityToken: narrowIdToken,
    region: computeProvider.region,
  });

  const signedFetch = createBatchSignedFetch(credentials, computeProvider.region);

  const defaultResources = mapResourceEnvelope(computeProvider.typeSpecific.defaultResources);
  const maxResources = mapResourceEnvelope(computeProvider.typeSpecific.maxResources);

  return {
    signedFetch,
    jobQueueArn: computeProvider.typeSpecific.jobQueueArn,
    jobRoleArn: computeProvider.typeSpecific.jobRoleArn,
    executionRoleArn: computeProvider.typeSpecific.executionRoleArn,
    imagePullSecretRef: computeProvider.typeSpecific.imagePullSecretRef,
    ...(computeProvider.typeSpecific.registryPullSecrets
      ? { registryPullSecrets: computeProvider.typeSpecific.registryPullSecrets }
      : {}),
    logGroupName: computeProvider.typeSpecific.logGroupName,
    ...(defaultResources ? { defaultResources } : {}),
    ...(maxResources ? { maxResources } : {}),
  };
}
