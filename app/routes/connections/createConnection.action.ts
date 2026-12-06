import { type ActionFunctionArgs, redirect } from "react-router";

import { connectionSchema } from "./connection.schema";
import { applyGrantsAndRecordStatus } from "./connectionGrant.server";
import { Prisma } from "~/.generated/client";
import { authContext } from "~/.server/auth/authMiddleware";
import { exchangePortalAccessToken, exchangeOrgIdToken } from "~/.server/auth/orgTokenExchange";
import { sessionContext } from "~/.server/auth/sessionMiddleware";
import { sessionStorage } from "~/.server/auth/sessionStorage";
import { assertProviderEntitled } from "~/.server/connections/connectionEntitlement.server";
import {
  createConnectionRecord,
  validateConnectionAgainstCatalogs,
} from "~/.server/connections/createConnection.server";
import type { GrantInput } from "~/.server/connections/createConnection.server";
import { getProviderCatalog } from "~/.server/providers/providerCatalog.server";
import { cytarioConfig } from "~/config";
import { canCreate } from "~/utils/authorization";
import { isProbingAllowedEndpoint } from "~/utils/egressGuard";
import { orgPath } from "~/utils/orgPath";
import { getPrefix } from "~/utils/pathUtils";
import { constructS3Url } from "~/utils/resourceId";

/** The endpoint may be probed at all: https, or loopback http in a local env. */
function isValidPublicEndpointScheme(endpoint: string): boolean {
  return isProbingAllowedEndpoint(endpoint);
}

/** Distinguishes the egress guard's refusal from a transport failure inside
 * the probe's single try/catch, so only the first becomes a form error. */
class ProbingRefusedError extends Error {}

/** A connection config field set for `createConnectionRecord`. */
export type {
  CreateConnectionInput,
  GrantInput,
} from "~/.server/connections/createConnection.server";

export function parseGrants(formData: FormData): GrantInput[] {
  const indexSet = new Set<number>();
  for (const key of formData.keys()) {
    const match = key.match(/^grants\[(\d+)\]\.scope$/);
    if (match) indexSet.add(Number(match[1]));
  }
  return [...indexSet]
    .sort((a, b) => a - b)
    .map((index) => ({
      scope: String(formData.get(`grants[${index}].scope`) ?? ""),
      accessLevel: String(formData.get(`grants[${index}].accessLevel`) ?? ""),
    }));
}

export const createConnection = createConnectionRecord;

export function uniqueViolationErrors(error: Prisma.PrismaClientKnownRequestError) {
  const target = Array.isArray(error.meta?.target) ? (error.meta.target as string[]) : [];
  if (target.includes("scope")) {
    return { grants: ["Each group may appear at most once on a connection."] };
  }
  return {
    formError: "A database constraint was violated. Please check your input and try again.",
  };
}

/** Outcome of the create-time probe of a public provider's bucket: a refusal
 * blocks the create; a missing CORS rule is a warning the admin must fix on the
 * bucket — Cytario holds no credential and cannot write the rule itself. The
 * discovered region is persisted so every later request addresses the bucket
 * directly instead of following a wrong-region redirect each time. */
interface PublicBucketProbeOutcome {
  formError?: string;
  corsWarning?: string;
  /** The bucket's own region when it differs from the provider's default —
   * taken from the provider's wrong-region redirect, null when they match. */
  discoveredRegion?: string | null;
}

async function probePublicBucket(
  organization: string,
  accessToken: string,
  refs: {
    providerConnectionId: string;
    bucketName: string;
    prefix: string;
    publicEndpoint?: string | null;
  },
): Promise<PublicBucketProbeOutcome> {
  let catalog;
  try {
    catalog = await getProviderCatalog(organization, accessToken);
  } catch (error) {
    return {
      formError: error instanceof Error ? error.message : "Provider catalog is unavailable.",
    };
  }
  const providerConnection = catalog.providerConnections.find(
    (c) => c.id === refs.providerConnectionId,
  );
  if (!providerConnection) {
    return { formError: "Unknown provider connection" };
  }

  const prefix = getPrefix(refs.prefix) ?? "";
  const query = new URLSearchParams({ "list-type": "2", "max-keys": "1" });
  if (prefix) query.set("prefix", prefix);

  // The probe follows the provider's wrong-region redirect: AWS answers a
  // cross-region anonymous listing with a 301 whose region is only in the
  // `x-amz-bucket-region` header (no Location to follow), so the redirect is
  // handled here and the region retried directly — and remembered for the
  // connection so no later request repeats the round trip.
  const listAnonymous = async (
    region: string,
    headers?: Record<string, string>,
  ): Promise<Response> => {
    const bucketUrl = constructS3Url(
      {
        bucketName: refs.bucketName,
        region,
        endpoint: refs.publicEndpoint ?? providerConnection.endpoint,
      },
      "",
    );
    if (!isProbingAllowedEndpoint(bucketUrl)) {
      throw new ProbingRefusedError(
        `The provider's endpoint for "${refs.bucketName}" is not an allowed storage host — it must be a publicly reachable https endpoint.`,
      );
    }
    return fetch(`${bucketUrl}?${query.toString()}`, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(10_000),
    });
  };

  let discoveredRegion: string | null = null;
  let effectiveRegion = providerConnection.region;
  let listResponse: Response;
  try {
    listResponse = await listAnonymous(effectiveRegion);
    if (listResponse.status === 301) {
      const bucketRegion = listResponse.headers.get("x-amz-bucket-region");
      if (bucketRegion && bucketRegion !== providerConnection.region) {
        discoveredRegion = bucketRegion;
        effectiveRegion = bucketRegion;
        listResponse = await listAnonymous(bucketRegion);
      }
    }
  } catch (error) {
    if (error instanceof ProbingRefusedError) {
      return { formError: error.message };
    }
    return {
      formError: `The bucket "${refs.bucketName}" could not be reached anonymously — check the provider's endpoint and region.`,
    };
  }

  if (!listResponse.ok) {
    return {
      formError: `The bucket "${refs.bucketName}" does not allow public listing (HTTP ${listResponse.status}). A public connection requires a bucket policy that grants everyone s3:ListBucket.`,
    };
  }

  const origin = new URL(cytarioConfig.endpoints.webapp).origin;
  let corsResponse: Response;
  try {
    corsResponse = await listAnonymous(effectiveRegion, { Origin: origin });
  } catch {
    return {
      corsWarning: `Browser reads may be blocked: the bucket "${refs.bucketName}" could not be probed for cross-origin access. It must allow GET/HEAD from ${origin} (or any origin).`,
    };
  }
  const allowOrigin = corsResponse.headers.get("access-control-allow-origin");
  if (!allowOrigin || (allowOrigin !== "*" && allowOrigin !== origin)) {
    return {
      corsWarning: `Browser reads will be blocked: the bucket "${refs.bucketName}" does not allow cross-origin reads from ${origin}. Add a CORS rule allowing GET/HEAD from this origin (or any origin).`,
    };
  }

  return { discoveredRegion };
}

export const createAction = async ({ request, context }: ActionFunctionArgs) => {
  const { user, authTokens, sessionId, requestOrganization } = context.get(authContext);
  if (!requestOrganization) {
    throw new Error("Active organization missing from session");
  }
  const portalAccessToken = await exchangePortalAccessToken(
    sessionId,
    requestOrganization,
    authTokens.accessToken,
  );

  const formData = await request.formData();

  const rawData = {
    name: String(formData.get("name") ?? ""),
    providerConnectionId: String(formData.get("providerConnectionId") ?? ""),
    bucketName: String(formData.get("bucketName") ?? ""),
    prefix: String(formData.get("prefix") ?? ""),
    publicEndpoint: String(formData.get("publicEndpoint") ?? ""),
    grants: parseGrants(formData),
  };

  const result = connectionSchema.safeParse(rawData);
  if (!result.success) {
    return { errors: result.error.flatten().fieldErrors, status: "error" as const };
  }
  const data = result.data;

  for (const grant of data.grants) {
    if (
      !canCreate(
        user,
        { organization: requestOrganization, ownerScope: grant.scope },
        requestOrganization,
      )
    ) {
      return {
        errors: { grants: [`Not authorized to create a grant for scope "${grant.scope}"`] },
        status: "error" as const,
      };
    }
  }

  const validated = await validateConnectionAgainstCatalogs(
    requestOrganization,
    portalAccessToken,
    data,
  );
  if (!validated.ok) {
    if (validated.error === "catalog") {
      return { formError: validated.message, status: "error" as const };
    }
    return {
      errors: validated.errors ?? {},
      formError: validated.formError || undefined,
      status: "error" as const,
    };
  }

  // A plan that does not cover the provider refuses here, under the same body
  // a gate's deny serializes. An unavailable catalog refuses too — skipping
  // the check would hand a free org the write the plan refuses.
  let providerCatalog;
  try {
    providerCatalog = await getProviderCatalog(requestOrganization, portalAccessToken);
  } catch (error) {
    return {
      formError:
        error instanceof Error
          ? error.message
          : "The connection to the admin portal is unavailable right now.",
      status: "error" as const,
    };
  }
  assertProviderEntitled(providerCatalog, data.providerConnectionId, requestOrganization);

  // A public provider's bucket must be anonymously listable before the row is
  // written — the connection would otherwise be created unusable.
  const providerIsPublic = providerCatalog.providerConnections.some(
    (c) => c.id === data.providerConnectionId && c.isPublic,
  );
  // Stripped for a non-public provider: the endpoint override is meaningless
  // there and must never persist.
  const publicEndpoint = providerIsPublic ? (data.publicEndpoint ?? null) : null;
  if (publicEndpoint && !isValidPublicEndpointScheme(publicEndpoint)) {
    return {
      errors: {
        publicEndpoint: [
          "The endpoint must be an https:// URL (loopback http://localhost[:port] or http://127.0.0.1[:port] is allowed in development and test).",
        ],
      },
      status: "error" as const,
    };
  }
  let publicProbeWarning: string | undefined;
  let discoveredRegion: string | null = null;
  if (providerIsPublic) {
    const probe = await probePublicBucket(requestOrganization, portalAccessToken, {
      providerConnectionId: data.providerConnectionId,
      bucketName: data.bucketName,
      prefix: data.prefix,
      publicEndpoint,
    });
    if (probe.formError) {
      return { formError: probe.formError, status: "error" as const };
    }
    publicProbeWarning = probe.corsWarning;
    discoveredRegion = probe.discoveredRegion ?? null;
  }

  const session = context.get(sessionContext);

  try {
    const created = await createConnectionRecord(
      requestOrganization,
      user.sub,
      {
        name: data.name,
        bucketName: data.bucketName,
        providerConnectionId: data.providerConnectionId,
        prefix: data.prefix,
        publicEndpoint,
        publicRegion: discoveredRegion,
      },
      data.grants,
    );
    const outcome = await applyGrantsAndRecordStatus(created, {
      user,
      idToken: await exchangeOrgIdToken(sessionId, requestOrganization, authTokens.accessToken),
      accessToken: portalAccessToken,
    });
    session.set("notification", {
      status: outcome.status === "applied" && !publicProbeWarning ? "success" : "warning",
      message:
        outcome.status === "applied" && !publicProbeWarning
          ? "Connection added successfully."
          : `Connection added. ${[
              outcome.status === "applied" ? undefined : outcome.warning,
              publicProbeWarning,
            ]
              .filter(Boolean)
              .join(" ")}`,
    });

    return redirect(orgPath(requestOrganization, `/${created.id}`), {
      headers: { "Set-Cookie": await sessionStorage.commitSession(session) },
    });
  } catch (error) {
    if (error instanceof Response) throw error;
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = Array.isArray(error.meta?.target) ? (error.meta.target as string[]) : [];
      if (target.includes("scope")) {
        return {
          errors: { grants: ["Each group may appear at most once on a connection."] },
          status: "error" as const,
        };
      }
      return { errors: uniqueViolationErrors(error), status: "error" as const };
    }

    console.error("Error creating connection:", error);
    return {
      formError: "Could not add the connection. Try again or check the server logs.",
      status: "error" as const,
    };
  }
};
