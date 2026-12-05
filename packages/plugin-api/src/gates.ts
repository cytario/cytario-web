import type { Identity } from "./auth";

export type GateOutcome =
  | { kind: "continue" }
  // Navigation redirect (absolute or app-relative). Host does NOT validate the
  // URL — don't interpolate user input here (open-redirect risk).
  | { kind: "redirect"; url: string }
  // Blocks a single request without navigating (e.g. read-only via unsafe-method deny); denying a GET yields the ErrorBoundary, so branch on `method`.
  | {
      kind: "deny";
      status?: number;
      message?: string;
      resolveUrl?: string;
      resolveLabel?: string;
    }
  // The named connections stay listed but never browsable; a request naming one is redirected, a data/API request gets a 402 JSON body.
  | {
      kind: "lock";
      connectionIds: string[];
      message?: string;
      resolveUrl?: string;
      resolveLabel?: string;
    };

/**
 * Host-resolved resource facts. The host states what it knows; the plugin
 * decides what it means.
 */
export interface GateRequest {
  url: string;
  method: string; // uppercase — lets a gate treat writes differently from reads
  identity: Identity; // org, attrs, groups, scopes (the plugin interprets attrs itself)
  /** Present when the request addresses a storage resource. */
  resource?: {
    /** The connection id named by a `/:org/:id/*` request; undefined otherwise. */
    connectionId?: string;
    /** Whether the connection's provider is public (credential-less, read-only),
     *  resolved from the host's provider catalog; undefined when unknown. */
    isPublic?: boolean;
  };
}

export type SessionGate = (req: GateRequest) => GateOutcome | Promise<GateOutcome>;

export interface GateRegistry {
  register(gate: SessionGate): void;
}
