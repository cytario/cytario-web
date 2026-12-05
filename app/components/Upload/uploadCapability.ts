import type { Connection } from "~/utils/connectionsStore/useConnectionsStore";

/**
 * Whether the client may offer browser-direct upload for a connection: the
 * grant must permit general write and the connection must not be public.
 * Advisory only — the control-plane endpoints re-check both server-side on
 * every call.
 */
export function canOfferBrowserUpload(connection: Connection | undefined): {
  allowed: boolean;
  reason?: string;
} {
  if (!connection) return { allowed: false };
  const accessLevel = connection.provider?.accessLevel ?? "read-only";
  if (accessLevel === "read-only" || accessLevel === "annotate") {
    return {
      allowed: false,
      reason: `The connection's access level ("${accessLevel}") does not permit uploads.`,
    };
  }
  if (connection.provider?.isPublic) {
    return { allowed: false, reason: "Public connections are read-only." };
  }
  return { allowed: true };
}
