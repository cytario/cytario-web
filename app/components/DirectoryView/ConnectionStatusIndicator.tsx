import { Icon, Tooltip } from "@cytario/design";
import { twMerge } from "tailwind-merge";

import type { BucketPolicyStatus } from "~/.generated/client";
import { select } from "~/utils/connectionsStore/selectors";
import { useConnectionsStore } from "~/utils/connectionsStore/useConnectionsStore";

interface ConnectionStatusIndicatorProps {
  connectionId: string;
}

const STATUS_COLORS = {
  connected: "bg-secondary",
  error: "bg-destructive",
  loading: "bg-warning animate-pulse",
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

/** The label a policy-carrying row shows next to the status dot. */
const POLICY_SHORT_LABELS: Record<string, string> = {
  applied: "Applied",
  drifted: "Drifted",
  error: "Policy error",
  externally_managed: "Managed externally",
};

/** Policy statuses a browser-rendered row can meaningfully carry. */
const POLICY_STATUSES_WITHOUT_NONE: ReadonlySet<BucketPolicyStatus> = new Set([
  "applied",
  "drifted",
  "error",
  "externally_managed",
]);

/** The gate's reason, or the fallback when a lock carries none. */
const LOCKED_NOTE = "Locked — your organization needs a paid plan to browse it";

/** Lock glyph color — neutral, never a status color. */
const LOCK_GLYPH_CX = "text-muted-foreground";

/**
 * One indicator for every connection state: the color always carries the
 * connection status — except a gate lock, whose glyph stays neutral (a locked
 * row makes no health claim) while the lock's reason travels in the tooltip.
 * The bucket-policy label appears only where a policy state applies: a locked
 * row cannot be browsed, so it has no policy semantics to report.
 */
export function ConnectionStatusIndicator({ connectionId }: ConnectionStatusIndicatorProps) {
  const status = useConnectionsStore(select.connectionStatus(connectionId));
  const statusMessage = useConnectionsStore(select.connectionStatusMessage(connectionId));
  const locked = useConnectionsStore(select.lockedConnection(connectionId));
  const bucketPolicyStatus = useConnectionsStore(
    (s) => s.connections[connectionId]?.connectionConfig.bucketPolicyStatus,
  );

  const statusLabel = statusMessage ?? STATUS_LABELS[status];
  const policyApplies = !locked && POLICY_STATUSES_WITHOUT_NONE.has(bucketPolicyStatus);
  const tooltip = locked
    ? (locked.message ?? LOCKED_NOTE)
    : [statusLabel, policyApplies ? POLICY_LABELS[bucketPolicyStatus] : null]
        .filter(Boolean)
        .join(" · ");

  return (
    <Tooltip content={tooltip}>
      {locked ? (
        <span role="img" aria-label={tooltip} className={twMerge("shrink-0", LOCK_GLYPH_CX)}>
          <Icon icon="Lock" size="sm" />
        </span>
      ) : (
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <span
            role="img"
            aria-label={tooltip}
            className={twMerge(
              "inline-block w-2.5 h-2.5 rounded-full transition-colors",
              STATUS_COLORS[status],
            )}
          />
          {policyApplies ? (
            <span className="text-xs text-muted-foreground">
              {POLICY_SHORT_LABELS[bucketPolicyStatus]}
            </span>
          ) : null}
        </span>
      )}
    </Tooltip>
  );
}
