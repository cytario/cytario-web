import { Credentials } from "@aws-sdk/client-sts";
import { create } from "zustand";
import { devtools } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

import type { ConnectionConfig, ConnectionGrant } from "~/.generated/client";
import type { LockedConnection } from "~/utils/lockedConnection";
import type { AccessLevel } from "~/utils/providerCatalog.schema";

/** A connection config with its grants eager-loaded. */
export type ConnectionConfigWithGrants = ConnectionConfig & { grants: ConnectionGrant[] };

/** Live health of a connection — the single source for the status dot. */
export type ConnectionStatus = "connected" | "error" | "loading";

/** A live health patch for an already-loaded connection. */
export interface ConnectionStatusUpdate {
  status: ConnectionStatus;
  statusMessage?: string;
}

/**
 * The non-secret provider attributes a connection references but does not store —
 * resolved server-side from the org catalog and shipped to the client so
 * the data-plane can construct S3 URLs and sign requests. Never carries a role ARN
 * or any credential. Absent when the catalog reference is stale/unavailable.
 */
export interface ConnectionProviderClient {
  region: string;
  endpoint: string | null;
  /** Whether the connection's provider role permits onward sharing. */
  allowsSharing: boolean;
  /** Advisory UI gate; S3 denies enforce the actual permission boundary. */
  accessLevel: AccessLevel;
  /** True when the provider is credential-less and read-only — the connection
   * carries no STS credential and never needs one. */
  isPublic: boolean;
  /** Whether the provider serves the presigned-PUT multipart data plane the
   * browser-direct upload flow needs. */
  browserUploadSupported: boolean;
}

/** Static config + STS credentials + live health for one connection. */
export interface Connection {
  connectionConfig: ConnectionConfigWithGrants;
  /**
   * `null` when the connection is public (credential-less by design) or when
   * STS credentials could not be minted (broken connection — `status` is then
   * `"error"`).
   */
  credentials: Credentials | null;
  /** Resolved non-secret provider attributes (region/endpoint) for the data-plane. */
  provider?: ConnectionProviderClient;
  status: ConnectionStatus;
  /** Human-readable cause, set when `status === "error"`. */
  statusMessage?: string;
}

/**
 * Connections store. Deliberately not persisted: STS credentials never leave
 * in-memory state — any script in the realm can read `sessionStorage` /
 * `localStorage`.
 */
export interface ConnectionsStore {
  connections: Record<string, Connection>;
  /**
   * Connections a plugin gate listed as visible-locked: rendered, never
   * browsable; the gate already refused the browsable requests. Each entry
   * carries the gate's own call-to-action copy.
   */
  lockedConnections: LockedConnection[];
  /**
   * Replace the whole store in one write; prunes entries removed server-side.
   * Connections without credentials are kept — a public connection is
   * credential-less by design (status `"connected"`), a broken mint surfaces
   * as `"error"` — so the row stays visible rather than silently vanishing.
   * A prior live probe result is preserved to avoid a flicker on rehydration.
   */
  setConnections: (
    configs: ConnectionConfigWithGrants[],
    credentials: Record<string, Credentials>,
    errors?: Record<string, string>,
    providers?: Record<string, ConnectionProviderClient>,
  ) => void;
  /** Patch live health for already-loaded connections. */
  setConnectionStatuses: (updates: Record<string, ConnectionStatusUpdate>) => void;
  setLockedConnections: (lockedConnections: LockedConnection[]) => void;
}

const name = "ConnectionsStore";

const NO_CREDENTIALS_MESSAGE = "No credentials available for this connection.";

export const useConnectionsStore = create<ConnectionsStore>()(
  devtools(
    immer((set) => ({
      connections: {},
      lockedConnections: [],

      setConnections: (configs, credentials, errors = {}, providers = {}) => {
        set(
          (state) => {
            const next: Record<string, Connection> = {};
            for (const connectionConfig of configs) {
              const cid = connectionConfig.id;
              const creds = credentials[cid] ?? null;
              const prev = state.connections[cid];

              let status: ConnectionStatus;
              let statusMessage: string | undefined;
              if (!creds && !errors[cid]) {
                // Credential-less with no mint error — a public connection;
                // the null credential is its healthy state.
                status = "connected";
              } else if (!creds) {
                status = "error";
                statusMessage = errors[cid] ?? NO_CREDENTIALS_MESSAGE;
              } else if (prev?.credentials) {
                status = prev.status;
                statusMessage = prev.statusMessage;
              } else {
                status = "connected";
              }

              next[cid] = {
                connectionConfig,
                credentials: creds,
                provider: providers[cid] ?? prev?.provider,
                status,
                statusMessage,
              };
            }
            state.connections = next;
          },
          false,
          "setConnections",
        );
      },

      setConnectionStatuses: (updates) => {
        set(
          (state) => {
            for (const [cid, update] of Object.entries(updates)) {
              const connection = state.connections[cid];
              if (!connection) continue;
              connection.status = update.status;
              connection.statusMessage = update.statusMessage;
            }
          },
          false,
          "setConnectionStatuses",
        );
      },

      setLockedConnections: (lockedConnections) => {
        set(
          (state) => {
            state.lockedConnections = lockedConnections;
          },
          false,
          "setLockedConnections",
        );
      },
    })),
    { name, enabled: process.env.NODE_ENV !== "production" },
  ),
);
