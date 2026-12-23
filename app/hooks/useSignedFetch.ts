import { useMemo } from "react";

import { liveCredentials } from "~/utils/connectionsStore/selectors";
import { createSignedFetch, type SignedFetch } from "~/utils/signedFetch";

/**
 * The route's signed fetch, stable for one (connection, region) pair.
 *
 * Viewers list it in their load-effect deps; a fresh identity per render
 * re-runs that effect and tears down in-flight state (the HTML viewer nulls
 * its asset bridge mid-request and drops the frame's fetch).
 */
export function useSignedFetch(
  connectionId: string,
  signingRegion: string | undefined,
): SignedFetch {
  return useMemo(
    () => createSignedFetch(liveCredentials(connectionId), signingRegion, connectionId),
    [connectionId, signingRegion],
  );
}
