import { redirect } from "react-router";

import { sessionStorage, type CytarioSession } from "./sessionStorage";
import type { LockedConnection } from "~/utils/lockedConnection";
import type { NotificationInput } from "~/utils/notifications";
import { orgPath } from "~/utils/orgPath";

export const DEFAULT_LOCKED_MESSAGE = "This connection needs a paid plan to browse.";

/**
 * Send a request whose connection is locked back to the org's connection
 * listing, with the lock's own copy — and its upgrade link — as a flash
 * notification. A session commit that fails still redirects.
 */
export const lockedConnectionRedirect = async (
  session: CytarioSession,
  organization: string | undefined,
  locked: Pick<LockedConnection, "message" | "resolveUrl" | "resolveLabel">,
): Promise<Response> => {
  session.set("notification", {
    status: "warning",
    message: locked.message ?? DEFAULT_LOCKED_MESSAGE,
    dismissedAt: Date.now(),
    ...(locked.resolveUrl
      ? { action: { href: locked.resolveUrl, label: locked.resolveLabel ?? "Upgrade plan" } }
      : {}),
  } satisfies NotificationInput);

  let setCookie: string | undefined;
  try {
    setCookie = (await sessionStorage.commitSession(session)).split(",")[0];
  } catch {
    // The redirect matters more than the banner.
  }
  return redirect(
    orgPath(organization, "/"),
    setCookie ? { headers: { "Set-Cookie": setCookie } } : undefined,
  );
};
