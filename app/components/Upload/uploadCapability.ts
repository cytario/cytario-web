import type { Connection } from "~/utils/connectionsStore/useConnectionsStore";

/**
 * Whether the client may offer browser-direct upload for a connection: the
 * grant must permit general write, the connection must not be public, and the
 * provider's storage must support browser multipart upload. Advisory only —
 * the control-plane endpoints re-check everything server-side on every call.
 */
export function canOfferBrowserUpload(connection: Connection | undefined): {
  allowed: boolean;
  reason?: string;
} {
  if (!connection) return { allowed: false };
  const provider = connection.provider;
  const accessLevel = provider?.accessLevel ?? "read-only";
  if (accessLevel === "read-only" || accessLevel === "annotate") {
    return {
      allowed: false,
      reason: `The connection's access level ("${accessLevel}") does not permit uploads.`,
    };
  }
  if (provider?.isPublic) {
    return { allowed: false, reason: "Public connections are read-only." };
  }
  if (!(provider?.browserUploadSupported ?? false)) {
    return { allowed: false, reason: "The provider's storage does not support browser upload." };
  }
  return { allowed: true };
}
