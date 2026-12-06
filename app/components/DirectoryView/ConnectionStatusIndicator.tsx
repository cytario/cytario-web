import { Icon, Tooltip } from "@cytario/design";
import { twMerge } from "tailwind-merge";

import type { BucketPolicyStatus } from "~/.generated/client";
import { select } from "~/utils/connectionsStore/selectors";
import { useConnectionsStore } from "~/utils/connectionsStore/useConnectionsStore";

interface ConnectionStatusIndicatorProps {
  connectionId: string;
}

const STATUS_COLORS = {
  connected: { dot: "bg-secondary", glyph: "text-secondary" },
  error: { dot: "bg-destructive", glyph: "text-destructive" },
  loading: { dot: "bg-warning animate-pulse", glyph: "text-warning animate-pulse" },
} as const;

const STATUS_LABELS = {
  connected: "Connected",
  error: "Connection error",
  loading: "Connecting…",
} as const;

const POLICY_LABELS: Record<BucketPolicyStatus, string> = {
  none: "No bucket policy",
  applied: "Bucket policy applied",
  drifted: "Bucket policy drifted",
  error: "Bucket policy error",
  externally_managed: "Bucket policy managed externally",
};

/** The gate's reason, or the fallback when a lock carries none. */
const LOCKED_NOTE = "Locked — your organization needs a paid plan to browse it";

/**
 * One indicator for every connection state: the color always carries the
 * connection status, a gate lock replaces the dot glyph, and the tooltip
 * gathers everything the row no longer shows inline (status message, the
 * lock's reason, the bucket-policy state).
 */
export function ConnectionStatusIndicator({ connectionId }: ConnectionStatusIndicatorProps) {
  const status = useConnectionsStore(select.connectionStatus(connectionId));
  const statusMessage = useConnectionsStore(select.connectionStatusMessage(connectionId));
  const locked = useConnectionsStore(select.lockedConnection(connectionId));
  const bucketPolicyStatus = useConnectionsStore(
    (s) => s.connections[connectionId]?.connectionConfig.bucketPolicyStatus,
  );

  const statusLabel = statusMessage ?? STATUS_LABELS[status];
  const policyLabel = POLICY_LABELS[bucketPolicyStatus] ?? POLICY_LABELS.none;
  const tooltip = locked
    ? `${locked.message ?? LOCKED_NOTE} · ${statusLabel} · ${policyLabel}`
    : `${statusLabel} · ${policyLabel}`;

  const cx = locked ? STATUS_COLORS[status].glyph : STATUS_COLORS[status].dot;

  return (
    <Tooltip content={tooltip}>
      {locked ? (
        <span role="img" aria-label={tooltip} className={twMerge("shrink-0", cx)}>
          <Icon icon="Lock" size="sm" />
        </span>
      ) : (
        <span
          role="img"
          aria-label={tooltip}
          className={twMerge(
            "inline-block shrink-0 w-2.5 h-2.5 rounded-full transition-colors",
            cx,
          )}
        />
      )}
    </Tooltip>
  );
}
