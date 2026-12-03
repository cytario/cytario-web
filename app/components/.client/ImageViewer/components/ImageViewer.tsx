import { useRef } from "react";

import { ImageCanvas } from "./canvas/ImageCanvas";
import { ImageSidebar } from "./sidebar/ImageSidebar";
import type { LoadFetchWrapper } from "../state/store/core/viewerRegistry";
import { ViewerStoreProvider } from "../state/store/core/ViewerStoreContext";
import { useCurrentUser } from "~/hooks/useCurrentUser";
import type { SignedFetch } from "~/utils/signedFetch";

interface ViewerProps {
  resourceId: string;
  signedFetch: SignedFetch;
  /** Wraps the fetch handed to the format handler's load (the range cache). */
  wrapLoadFetch?: LoadFetchWrapper;
}

export const ImageViewer = ({ signedFetch, resourceId, wrapLoadFetch }: ViewerProps) => {
  const userId = useCurrentUser()?.sub ?? "";
  const boundsRef = useRef<HTMLDivElement>(null);

  return (
    <ViewerStoreProvider
      resourceId={resourceId}
      signedFetch={signedFetch}
      userId={userId}
      wrapLoadFetch={wrapLoadFetch}
    >
      <div
        ref={boundsRef}
        data-theme="dark"
        className="relative flex grow h-full bg-background text-foreground overflow-clip"
      >
        <ImageCanvas />
        <ImageSidebar boundsRef={boundsRef} />
      </div>
    </ViewerStoreProvider>
  );
};
