import { Badge, Link, Tooltip } from "@cytario/design";

import type { LockedConnection } from "~/utils/lockedConnection";

/** The fallback copy when a gate locks a connection without saying why. */
export const LOCKED_CONNECTION_NOTE = "Upgrade plan to browse";

/** A lock outcome that carries a call to action renders it as the row's link;
 *  without one the badge states the reason on its own. */
export function LockedConnectionPill({ locked }: { locked?: LockedConnection }) {
  const note = locked?.message ?? LOCKED_CONNECTION_NOTE;

  if (locked?.resolveUrl) {
    return (
      <span className="flex items-center gap-1">
        <Tooltip content={note}>
          <Badge color="slate" size="xs" aria-label={note}>
            Locked
          </Badge>
        </Tooltip>
        <Link href={locked.resolveUrl} variant="subtle" className="text-xs whitespace-nowrap">
          {locked.resolveLabel ?? "Upgrade"}
        </Link>
      </span>
    );
  }

  return (
    <Tooltip content={note}>
      <Badge color="slate" size="xs" aria-label={note}>
        Locked
      </Badge>
    </Tooltip>
  );
}
