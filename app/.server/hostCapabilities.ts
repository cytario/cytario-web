import { toIdentity } from "./auth/getUserInfo";
import {
  collectCredentialsIfBatchEmpty,
  generateJobSessionToken,
  hashJobToken,
} from "./auth/jobCredentialStore";
import { keepAliveGrant as keepAliveGrantImpl } from "./auth/keepAliveGrant";
import { exchangePortalAccessToken } from "./auth/orgTokenExchange";
import { revokeGrant as revokeGrantImpl } from "./auth/revokeGrant";
import { catalogFetch as connectionFetchImpl } from "./catalogFetch";
import { assumeComputeRole as assumeComputeRoleImpl } from "./computeRole";
import { prisma } from "./db/prisma";
import { gateRefusal } from "./gateResourceFacts.server";
import { hostRequestStorage } from "./hostRequestContext";
import { createObjectStore } from "./objectStore";
import type {
  CatalogConnectionProjection,
  ComputeConnectionProjection,
  ComputeRolePurpose,
  ComputeRoleSession,
  ConnectionProjection,
  HostCapabilities,
  JobLedger,
  JobRecord,
  JobRuntimeUpdate,
  JobStatus,
  ObjectStore,
  StorageLayoutInfo,
  TokenGrant,
} from "@cytario/plugin-api";
import { pickGrantForUser } from "~/.server/auth/getSessionCredentials";
import {
  getProviderCatalog,
  resolveConnectionProviderWithGrants,
} from "~/.server/providers/providerCatalog.server";
import { cytarioConfig } from "~/config";
import { listConnections } from "~/routes/connections/connections.server";
import type { ConnectionConfigWithGrants } from "~/routes/connections/connections.server";
import { getFileTypeEntry } from "~/utils/fileType";
import { companionDirectoryPrefix } from "~/utils/leafDirectory";

function requireRequestData() {
  const data = hostRequestStorage.getStore();
  if (!data) {
    throw new Error(
      "Host capabilities called outside a request context — ensure the request pipeline sets up hostRequestStorage before plugin loaders/actions run",
    );
  }
  return data;
}

// Secret-free projection: strips grants, raw role identifiers, and
// credentials; resolves concrete provider attributes from the catalog.
async function toConnectionProjection(
  config: ConnectionConfigWithGrants,
  accessToken: string,
): Promise<ConnectionProjection> {
  const catalog = await getProviderCatalog(config.organization, accessToken);
  const resolved = resolveConnectionProviderWithGrants(catalog, config);
  return {
    id: config.id,
    name: config.name,
    provider: resolved?.providerType ?? "unknown",
    bucketName: config.bucketName,
    prefix: config.prefix,
    endpoint: resolved?.endpoint ?? undefined,
    region: resolved?.region,
  };
}

class HostCapabilitiesImpl implements HostCapabilities {
  async connections(): Promise<readonly ConnectionProjection[]> {
    const { user, authTokens, sessionId, organization } = requireRequestData();
    const configs = await listConnections(user, organization);
    const portalToken = organization
      ? await exchangePortalAccessToken(sessionId, organization, authTokens.accessToken)
      : "";
    return Promise.all(configs.map((c) => toConnectionProjection(c, portalToken)));
  }

  async computeConnections(): Promise<readonly ComputeConnectionProjection[]> {
    const { identity, authTokens, sessionId, organization } = requireRequestData();
    if (!organization) return [];
    const portalToken = await exchangePortalAccessToken(
      sessionId,
      organization,
      authTokens.accessToken,
    );
    const catalog = await getProviderCatalog(organization, portalToken);
    // The projection type carries no allowedGroups by design, so the plugin
    // cannot apply the access scope itself — this filter is the boundary.
    return catalog.computeProviders
      .filter(
        (p) =>
          p.status === "connected" &&
          (p.allowedGroups.length === 0 ||
            p.allowedGroups.some((g) => identity?.groups.includes(g))),
      )
      .map((p) => ({
        id: p.id,
        name: p.displayName,
        type: p.type,
        region: p.region,
      }));
  }

  async catalogConnections(): Promise<readonly CatalogConnectionProjection[]> {
    const { authTokens, sessionId, organization } = requireRequestData();
    if (!organization) return [];
    const portalToken = await exchangePortalAccessToken(
      sessionId,
      organization,
      authTokens.accessToken,
    );
    const catalog = await getProviderCatalog(organization, portalToken);
    return catalog.appCatalogs
      .filter((c) => c.enabled && c.status === "connected")
      .map((c) => ({
        id: c.id,
        name: c.displayName,
        registryEndpoint: c.registryEndpoint,
        namespace: c.namespace,
        allowedGroups: c.allowedGroups,
        // The schema defaults this to "harbor"; the fallback only covers a catalog built by hand.
        registryKind: c.registryKind ?? "harbor",
        // "anonymous" means the host sends no Authorization header at all.
        credentialMode: c.accessAccountSecret ? "connection" : "anonymous",
      }));
  }

  connectionFetch(connectionName: string, url: string, init?: RequestInit): Promise<Response> {
    return connectionFetchImpl(connectionName, url, init);
  }

  objectStore(): ObjectStore {
    return createObjectStore();
  }

  async storageLayout(path: string): Promise<StorageLayoutInfo | null> {
    const layout = getFileTypeEntry(path)?.storageLayout;
    if (!layout) return null;
    const companionPrefix = layout === "companion" ? companionDirectoryPrefix(path) : null;
    return {
      storageLayout: layout,
      ...(companionPrefix ? { companionPrefix } : {}),
    };
  }

  assumeComputeRole(
    providerId?: string,
    organizationOverride?: string,
    purpose?: ComputeRolePurpose,
  ): Promise<ComputeRoleSession> {
    return assumeComputeRoleImpl(providerId, organizationOverride, purpose);
  }

  exchangeToken(): Promise<TokenGrant> {
    const data = hostRequestStorage.getStore();
    if (!data?.jobGrant) {
      throw new Error(
        "exchangeToken() called outside the job-grant callback phase — the offline grant is only available during the Authorization Code callback",
      );
    }
    return Promise.resolve(data.jobGrant);
  }

  // The batch's refresh token stays server-side: the container is handed this
  // opaque token instead, and the broker resolves it to the job's ledger row.
  mintJobBrokerToken(): Promise<string> {
    const data = hostRequestStorage.getStore();
    if (!data?.jobGrant) {
      throw new Error(
        "mintJobBrokerToken() called outside the job-grant callback phase — the batch grant is only available during the Authorization Code callback",
      );
    }
    return Promise.resolve(generateJobSessionToken());
  }

  brokerPublicUrl(): string {
    const base = cytarioConfig.endpoints.brokerPublicUrl || cytarioConfig.endpoints.webapp;
    return `${base}/api/broker`;
  }

  revokeGrant(offlineSessionId: string): Promise<void> {
    return revokeGrantImpl(offlineSessionId);
  }

  keepAliveGrant(offlineSessionId: string): Promise<void> {
    return keepAliveGrantImpl(offlineSessionId);
  }

  jobLedger(): JobLedger {
    return new JobLedgerImpl();
  }
}

// Carries identifiers only — never token or credential material. Rows are
// organization-scoped under the same tenancy invariants as the connection
// store: organization server-injected and never caller-supplied, org
// pre-filter on read.
class JobLedgerImpl implements JobLedger {
  async record(job: JobRecord): Promise<{ id: string }> {
    const { user, authTokens, sessionId, organization, identity } = requireRequestData();
    if (!organization) {
      throw new Error("Active organization missing from session");
    }
    const portalToken = await exchangePortalAccessToken(
      sessionId,
      organization,
      authTokens.accessToken,
    );

    // The storage role is resolved host-side here so the broker reads
    // roleArn/region/s3Endpoint from the ledger row at mint time without
    // re-resolving the catalog. Pinning the most permissive grant the user
    // can see keeps the job's credentials within the user's entitlement.
    const connection = await prisma.connectionConfig.findFirst({
      where: { id: job.connectionId, organization },
      include: { grants: true },
    });
    if (!connection) {
      throw new Error(`Connection ${job.connectionId} not found in organization ${organization}`);
    }
    const catalog = await getProviderCatalog(organization, portalToken);
    const provider = resolveConnectionProviderWithGrants(catalog, connection);
    if (!provider) {
      throw new Error(
        `Provider connection could not be resolved for connection ${job.connectionId}`,
      );
    }
    // The ledger row pins the role ARN the broker mints with hours later, so a
    // connection the gate locks must be refused at submission — under the
    // submitting user's identity, the only one the verdict can speak for. No
    // gate in the build (OSS): recording proceeds.
    const refusal = await gateRefusal(identity ?? toIdentity(user, organization), organization, {
      connectionId: job.connectionId,
      isPublic: provider.isPublic,
    });
    if (refusal) throw refusal;
    const grant = pickGrantForUser(provider, user, organization);
    if (!grant) {
      throw new Error(`No grant the submitting user can see for connection ${job.connectionId}`);
    }
    // The job ledger and the broker's ARWWI mint are AWS-shaped: a connection
    // whose grant resolves no role ARN (a RustFS-backed one) cannot run as a
    // compute job — reject at submission, fail closed.
    if (!grant.roleArn) {
      throw new Error(
        `Connection ${job.connectionId} resolves no AWS role ARN for the compute job — ARN-less providers cannot back a job (fail closed).`,
      );
    }

    // The named compute provider must be one of the active organization's
    // connected providers (tenant boundary — a provider id from another org
    // never resolves).
    const providerCatalog = await getProviderCatalog(organization, portalToken);
    const computeProvider = job.providerId
      ? providerCatalog.computeProviders.find(
          (p) => p.id === job.providerId && p.status === "connected",
        )
      : undefined;
    if (job.providerId && !computeProvider) {
      throw new Error(
        `Compute provider ${job.providerId} is not a connected provider of organization ${organization}`,
      );
    }

    if (!job.jobToken) {
      throw new Error(
        `Job ${job.providerJobId} has no broker session token — the credential broker cannot resolve it`,
      );
    }

    // The batch row already exists when the first job records — the grant's
    // credential write creates it — so this only attaches the run's name.
    // Every job of the run carries the same one, so the rewrite is idempotent.
    await prisma.batch.upsert({
      where: { id: job.batchId },
      update: job.batchName ? { name: job.batchName } : {},
      create: {
        id: job.batchId,
        ...(job.batchName ? { name: job.batchName } : {}),
        organization: organization,
      },
    });

    const entry = await prisma.jobLedgerEntry.create({
      data: {
        batchId: job.batchId,
        jobId: null,
        status: "Pending",
        offlineSessionId: job.offlineSessionId,
        jobTokenHash: hashJobToken(job.jobToken),
        organization: organization,
        owner: job.owner,
        inputS3Uris: job.inputS3Uris,
        outputS3Uri: job.outputS3Uri,
        connectionId: job.connectionId,
        roleArn: grant.roleArn,
        region: provider.region,
        s3Endpoint: provider.endpoint,
        providerId: job.providerId ?? null,
      },
      select: { id: true },
    });
    return { id: entry.id };
  }

  async lookup(providerJobId: string): Promise<JobRecord | null> {
    const { organization } = requireRequestData();
    if (!organization) {
      throw new Error("Active organization missing from session");
    }
    const entry = await prisma.jobLedgerEntry.findFirst({
      where: { organization: organization, jobId: providerJobId },
      include: { batch: { select: { name: true } } },
    });
    return entry ? toJobRecord(entry) : null;
  }

  async update(id: string, patch: JobRuntimeUpdate): Promise<void> {
    const { organization } = requireRequestData();
    if (!organization) {
      throw new Error("Active organization missing from session");
    }
    // updateMany, not update: the org pre-filter is the tenant boundary, and a
    // row the filter matches zero times must fail loud — a lost runtime update
    // cannot go unnoticed.
    const result = await prisma.jobLedgerEntry.updateMany({
      where: { id, organization: organization },
      data: {
        ...(patch.providerJobId !== undefined ? { jobId: patch.providerJobId } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
      },
    });
    if (result.count === 0) {
      throw new Error(`Job ledger row ${id} not found in organization ${organization}`);
    }
  }

  async remove(id: string): Promise<void> {
    const { organization } = requireRequestData();
    // The deployment-secret carve-out dispatches org-agnostic (no session
    // organization) — the same trust boundary as listAll — so the reconciler
    // removes terminal rows by id alone; session callers keep the org filter.
    const rows = await prisma.jobLedgerEntry.findMany({
      where: organization ? { organization: organization, id } : { id },
      select: { batchId: true },
    });
    await prisma.jobLedgerEntry.deleteMany({
      where: organization ? { organization: organization, id } : { id },
    });
    // Removing a job's row is the cancel path (immediate) and the reconciler's
    // terminal sweep alike; the batch's encrypted credentials go with the last
    // of its jobs, so a canceled or finished batch leaves nothing at rest.
    for (const batchId of new Set(rows.map((row) => row.batchId))) {
      if (batchId) await collectCredentialsIfBatchEmpty(batchId);
    }
  }

  async list(): Promise<readonly JobRecord[]> {
    const { organization } = requireRequestData();
    if (!organization) {
      throw new Error("Active organization missing from session");
    }
    return listLedgerEntries(organization);
  }

  // Cross-organization scan for the scheduled reconciler — must only be
  // reachable from the deployment-secret carve-out, never a session path:
  // no organization pre-filter is applied here.
  async listAll(): Promise<readonly JobRecord[]> {
    requireRequestData();
    const entries = await prisma.jobLedgerEntry.findMany({
      orderBy: { createdAt: "asc" },
      include: { batch: { select: { name: true } } },
    });
    return entries.map(toJobRecord);
  }
}

// `jobTokenHash` is deliberately absent from the projection: a ledger read must
// never carry anything mintable, and the token itself was never stored.
function toJobRecord(entry: {
  id: string;
  batchId: string | null;
  jobId: string | null;
  status: JobStatus;
  offlineSessionId: string;
  organization: string;
  owner: string;
  providerId?: string | null;
  inputS3Uris: string[];
  outputS3Uri: string;
  connectionId: string;
  roleArn: string;
  region: string;
  s3Endpoint: string | null;
  batch?: { name: string | null } | null;
}): JobRecord {
  return {
    id: entry.id,
    status: entry.status,
    ...(entry.jobId ? { providerJobId: entry.jobId } : {}),
    // Empty on rows predating the credentials table, which have no batch.
    batchId: entry.batchId ?? "",
    // Null on batches submitted without a name, and on rows with no batch.
    batchName: entry.batch?.name ?? null,
    offlineSessionId: entry.offlineSessionId,
    organization: entry.organization,
    owner: entry.owner,
    ...(entry.providerId ? { providerId: entry.providerId } : {}),
    inputS3Uris: entry.inputS3Uris ?? [],
    outputS3Uri: entry.outputS3Uri ?? "",
    connectionId: entry.connectionId ?? "",
    roleArn: entry.roleArn ?? "",
    region: entry.region ?? "",
    s3Endpoint: entry.s3Endpoint ?? null,
  };
}

async function listLedgerEntries(organization: string): Promise<readonly JobRecord[]> {
  const entries = await prisma.jobLedgerEntry.findMany({
    where: { organization },
    orderBy: { createdAt: "asc" },
    include: { batch: { select: { name: true } } },
  });
  return entries.map(toJobRecord);
}

export const hostCapabilities = new HostCapabilitiesImpl();

export type { HostCapabilitiesImpl, JobLedgerImpl };
