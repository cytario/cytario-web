import { useEffect } from "react";
import { useRevalidator } from "react-router";

/**
 * Same-origin channel carrying session-refresh pings between app tabs. A tab
 * whose request followed a silent re-auth (`/auth/refresh` → callback) got a
 * freshly-minted shared session cookie; the root loader flags that pass so
 * the browser announces it, and open tabs revalidate against the new claims
 * (entitlement gates included) instead of waiting for their next navigation.
 */
export const SESSION_CHANNEL = "cytario-session";

export const SESSION_REFRESHED = "session-refreshed";

/**
 * Subscribe to sibling-tab session refreshes and revalidate. `revalidate()`
 * runs the full middleware pipeline, so loaders re-read the re-minted
 * session cookie — entitlement gates included.
 */
export function useSessionChannelRefresh() {
  const revalidator = useRevalidator();

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;

    const channel = new BroadcastChannel(SESSION_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if (event.data === SESSION_REFRESHED) revalidator.revalidate();
    };
    return () => channel.close();
  }, [revalidator]);
}

/**
 * Tell sibling tabs the shared session cookie was just re-minted.
 * Fire-and-forget: a tab that misses it heals on its next navigation or
 * keep-alive revalidation.
 */
export function announceSessionRefresh() {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(SESSION_CHANNEL);
  channel.postMessage(SESSION_REFRESHED);
  channel.close();
}
