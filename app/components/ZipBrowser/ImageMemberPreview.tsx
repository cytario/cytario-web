import { useRef } from "react";

import { ImageCanvas } from "~/components/.client/ImageViewer/components/canvas/ImageCanvas";
import { ImageSidebar } from "~/components/.client/ImageViewer/components/sidebar/ImageSidebar";
import { ViewerStoreProvider } from "~/components/.client/ImageViewer/state/store/core/ViewerStoreContext";
import { takeLocalSource } from "~/components/OpenLocalFile/localSourceHolder";
import { useCurrentUser } from "~/hooks/useCurrentUser";

/**
 * The image-viewer mount for an extracted archive member: the same canvas and
 * sidebar chrome as the local-file open, registered against the member's
 * extracted Blob. The store id carries the archive, so members of different
 * archives (and the header's own local picks) never share a viewer store.
 */
export function ImageMemberPreview({
  resourceId,
  memberPath,
}: {
  resourceId: string;
  memberPath: string;
}) {
  const user = useCurrentUser();
  const boundsRef = useRef<HTMLDivElement>(null);
  const holdingKey = `zip:${resourceId}/${memberPath}`;
  const source = takeLocalSource(memberPath, holdingKey);

  if (!source) {
    return (
      <div
        data-theme="dark"
        className="h-full flex items-center justify-center bg-background text-muted-foreground"
      >
        Member not extracted yet.
      </div>
    );
  }

  return (
    <ViewerStoreProvider
      resourceId={`local/zip:${resourceId}/${memberPath}`}
      signedFetch={null}
      userId={user?.sub ?? ""}
      localSource={source}
    >
      <div
        ref={boundsRef}
        data-theme="dark"
        className="relative flex h-full flex-col bg-background text-foreground overflow-clip"
      >
        <ImageCanvas />
        <ImageSidebar boundsRef={boundsRef} />
      </div>
    </ViewerStoreProvider>
  );
}
