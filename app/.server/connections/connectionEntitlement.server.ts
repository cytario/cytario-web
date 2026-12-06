import { findProviderConnection } from "~/.server/providers/providerCatalog.server";
import { cytarioConfig } from "~/config";
import type { ProviderCatalog } from "~/utils/providerCatalog.schema";
import { UPGRADE_LABEL, UPGRADE_NOTE, upgradeUrlFor } from "~/utils/upgrade";

export { UPGRADE_LABEL, UPGRADE_NOTE };

/** The refusal body: message plus call to action, the same shape a plugin gate's deny serializes. */
export function entitlementRefusal(organization: string): Response {
  const resolveUrl = upgradeUrlFor(organization, cytarioConfig.endpoints.portal);
  return new Response(
    JSON.stringify({
      error: UPGRADE_NOTE,
      ...(resolveUrl ? { resolveUrl, resolveLabel: UPGRADE_LABEL } : {}),
    }),
    { status: 402, headers: { "Content-Type": "application/json" } },
  );
}

/** Whether the org's plan covers this provider for private data; a public provider is credential-less and an unknown reference is left to the catalog validation that follows. */
export function providerNeedsUpgrade(
  catalog: ProviderCatalog,
  providerConnectionId: string,
): boolean {
  const providerConnection = findProviderConnection(catalog, providerConnectionId);
  if (!providerConnection) return false;
  return !providerConnection.isPublic && providerConnection.entitled === false;
}

/** Refuse a connection write whose target provider the org's plan does not cover, against the provider the write would actually use. */
export function assertProviderEntitled(
  catalog: ProviderCatalog,
  providerConnectionId: string,
  organization: string,
): void {
  if (providerNeedsUpgrade(catalog, providerConnectionId)) {
    throw entitlementRefusal(organization);
  }
}
