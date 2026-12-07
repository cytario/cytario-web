import { type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";

import { findOrganizationByAlias } from "~/.server/auth/keycloakAdmin";
import { requireConnectionsApiSecret } from "~/.server/connections/connectionsApiAuth.server";
import { listConnectionsForOrganization } from "~/.server/connections/connectionsApiList.server";
import {
  EXTERNAL_BUCKET_POLICY_STATUS,
  createConnectionWithCatalogValidation,
} from "~/.server/connections/createConnection.server";
import { prisma } from "~/.server/db/prisma";
import { jsonError } from "~/.server/httpResponse";
import { createLabel } from "~/.server/logging";
import { serviceConnectionSchema } from "~/routes/connections/connection.schema";

const label = createLabel("connections-api", "cyan");

/**
 * Deployment-declared platform-managed buckets: the only buckets whose
 * connections may be created with `managedExternally`. Unset disables the
 * managed path entirely.
 */
const managedBucketAllowlist = (): string[] =>
  (process.env.CONNECTIONS_API_MANAGED_BUCKETS ?? "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);

/** Sentinel `createdBy` for service-created connections: the column is a
 * plain string (no FK), so the sentinel is safe to display as creator name. */
const SERVICE_CREATED_BY = "admin-portal";

/** Safe projection of a connection row for a service caller: identifiers and
 * org-tenant fields only — no role ARNs, endpoints, or catalog metadata. */
function toServiceConnection(connection: {
  id: string;
  name: string;
  organization: string;
  createdBy: string;
  bucketName: string;
  providerConnectionId: string;
  prefix: string;
  bucketPolicyStatus: string;
  grants: Array<{ scope: string; accessLevel: string }>;
}) {
  return {
    id: connection.id,
    name: connection.name,
    organization: connection.organization,
    createdBy: connection.createdBy,
    bucketName: connection.bucketName,
    providerConnectionId: connection.providerConnectionId,
    prefix: connection.prefix,
    bucketPolicyStatus: connection.bucketPolicyStatus,
    grants: connection.grants.map((g) => ({ scope: g.scope, accessLevel: g.accessLevel })),
  };
}

/**
 * `DELETE /api/connections?org=<alias>&id=<uuid>` — remove one connection
 * row (its grants cascade). Tenant-scoped like the create: the (id, org)
 * pair must match, so a leaked id cannot cross tenants. 404 when the row is
 * already gone — the desired state, same contract the portal's client maps
 * to `deleted: false`.
 */
async function deleteConnection({ request }: ActionFunctionArgs): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const org = params.get("org");
  const id = params.get("id");
  if (!org || !id) {
    return jsonError(400, "Query parameters `org` and `id` are required");
  }

  const { count } = await prisma.connectionConfig.deleteMany({
    where: { id, organization: org },
  });
  if (count === 0) {
    return jsonError(404, "Connection not found");
  }
  return Response.json({ deleted: true }, { headers: { "Content-Type": "application/json" } });
}

/**
 * `GET /api/connections?org=<alias>` — list an organization's connections.
 * The caller is a trusted service presenting the deployment's shared
 * secret, so there is no session-user visibility filter (the admin portal
 * legitimately sees every connection of the orgs it manages).
 */
export async function loader(args: LoaderFunctionArgs): Promise<Response> {
  const unauthorized = requireConnectionsApiSecret(args.request);
  if (unauthorized) return unauthorized;

  const org = new URL(args.request.url).searchParams.get("org");
  if (!org) {
    return jsonError(400, "Query parameter `org` is required");
  }

  const connections = await listConnectionsForOrganization(org);
  return Response.json(
    { connections: connections.map(toServiceConnection) },
    { headers: { "Content-Type": "application/json" } },
  );
}

/**
 * Service-to-service create: `POST /api/connections`, called by the admin
 * portal during onboarding. The organization comes from the payload — the
 * caller is a trusted service, not a session.
 *
 * Idempotent: the portal retries creates after network failures, so an
 * existing (organization, providerConnectionId, bucketName, prefix) tuple
 * returns `200 { created: false }`, not a conflict.
 *
 * `managedExternally: true` skips the bucket-policy apply entirely — the
 * bucket's policy is managed by Terraform in the portal, and a web-app
 * apply would race or clobber it.
 */
export async function action(args: ActionFunctionArgs): Promise<Response> {
  const unauthorized = requireConnectionsApiSecret(args.request);
  if (unauthorized) return unauthorized;

  if (args.request.method === "DELETE") {
    return deleteConnection(args);
  }

  let raw: unknown;
  try {
    raw = await args.request.json();
  } catch {
    return jsonError(400, "Invalid JSON body");
  }

  const parsed = serviceConnectionSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      { error: "Validation failed", fields: parsed.error.flatten().fieldErrors },
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  const payload = parsed.data;

  // The org must resolve against Keycloak before anything is written: the
  // shared-secret channel is authenticated, not identified — a leaked secret
  // must not be able to mint rows for phantom tenants.
  const org = await findOrganizationByAlias(payload.organization);
  if (!org) {
    return jsonError(422, `Unknown organization "${payload.organization}".`);
  }

  // A managedExternally create for a bucket outside the allowlist is rejected
  // outright rather than silently skipping validation — the skip exists
  // because the portal already resolved the references.
  const managedBuckets = managedBucketAllowlist();
  if (payload.managedExternally && !managedBuckets.includes(payload.bucketName)) {
    return jsonError(422, `Bucket "${payload.bucketName}" is not a platform-managed bucket.`);
  }

  const result = await createConnectionWithCatalogValidation(
    payload.organization,
    SERVICE_CREATED_BY,
    {
      name: payload.name,
      providerConnectionId: payload.providerConnectionId,
      bucketName: payload.bucketName,
      prefix: payload.prefix,
      grants: payload.grants,
    },
    // No access token: the catalog lookup is service-to-portal via the shared
    // lookup secret, not under a user's OIDC token; on a managedExternally
    // create the portal itself already resolved the references.
    "",
    {
      skipCatalogValidation: payload.managedExternally,
      initialBucketPolicyStatus: payload.managedExternally
        ? EXTERNAL_BUCKET_POLICY_STATUS
        : undefined,
    },
  );

  if (!result.ok) {
    if (result.error === "schema") {
      return Response.json(
        { error: "Validation failed", fields: result.errors },
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    if (result.error === "catalog") {
      return jsonError(422, result.message);
    }
    return jsonError(422, result.formError);
  }

  console.info(
    `${label} ${result.created ? "created" : "returned existing"} connection ` +
      `"${result.connection.name}" for org "${payload.organization}"` +
      `${payload.managedExternally ? " (bucket policy managed externally)" : ""}`,
  );

  return Response.json(
    { connection: toServiceConnection(result.connection), created: result.created },
    { status: result.created ? 201 : 200, headers: { "Content-Type": "application/json" } },
  );
}
