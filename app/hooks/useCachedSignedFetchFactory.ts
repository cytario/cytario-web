import { useMemo } from "react";

import type { LoadFetchWrapper } from "~/components/.client/ImageViewer/state/store/core/viewerRegistry";
import { useCurrentUser } from "~/hooks/useCurrentUser";
import { useActiveOrg } from "~/hooks/useOrgPath";
import { cachedSignedFetchFactory } from "~/utils/cachedSignedFetch";

/**
 * The range-cache wrapper for a handler's `load` fetch, partitioned by the
 * acting user and organization. Applied to the load path only — sidecar
 * syncs keep the plain fetch, because those files change within a session.
 *
 * The factory is shared per (user, org) across the whole page session, so
 * the preview cards and the full viewer validate each object once. The
 * returned function is referentially stable for the scope, so a provider's
 * registration memo does not re-run per render.
 */
export function useCachedSignedFetchFactory(): LoadFetchWrapper | undefined {
  const user = useCurrentUser();
  const organization = useActiveOrg();

  return useMemo(() => {
    if (!user || !organization) return undefined;
    const factory = cachedSignedFetchFactory({ userId: user.sub, organization });
    return factory.wrap.bind(factory);
    // The scope strings are the identity; a reloaded user object with the
    // same sub must not rebuild the factory and its session records.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.sub, organization]);
}
