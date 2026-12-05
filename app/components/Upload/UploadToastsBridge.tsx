import { useToast } from "@cytario/design";
import { useEffect, useRef } from "react";

import { useUploadStore } from "~/utils/uploadManager/uploadStore";

/**
 * Turns terminal upload outcomes into toasts. Terminal-batch announcements are
 * coalesced to one toast per batch (the panel's live region already narrates
 * running progress); a file that failed gets its own error toast carrying the
 * server's denial message.
 */
export function UploadToastsBridge() {
  const { toast } = useToast();
  const entries = useUploadStore((state) => state.entries);
  const lastSeenCount = useRef(0);
  const reported = useRef(new Set<string>());

  useEffect(() => {
    if (entries.length === 0) {
      if (lastSeenCount.current > 0) {
        reported.current.clear();
        lastSeenCount.current = 0;
      }
      return;
    }

    if (entries.length < lastSeenCount.current) {
      reported.current.clear();
    }
    lastSeenCount.current = entries.length;

    const justFailed = entries.filter(
      (entry) => entry.status === "failed" && !reported.current.has(entry.id),
    );
    for (const entry of justFailed) {
      reported.current.add(entry.id);
      toast({
        variant: "error",
        message: `Upload of "${entry.fileName}" failed: ${entry.error ?? "unknown error"}`,
      });
    }

    const remaining = entries.filter(
      (entry) => entry.status === "queued" || entry.status === "uploading",
    ).length;
    if (remaining === 0 && entries.length > 0) {
      const batchKey = `batch-${entries.length}-${reported.current.size}`;
      if (!reported.current.has(batchKey)) {
        const failed = entries.filter((entry) => entry.status === "failed").length;
        const cancelled = entries.filter((entry) => entry.status === "cancelled").length;
        const completed = entries.length - failed - cancelled;
        reported.current.add(batchKey);
        if (cancelled > 0 && completed === 0 && failed === 0) {
          toast({ variant: "info", message: "Uploads were cancelled." });
        } else {
          toast({
            variant: failed > 0 ? "error" : "success",
            message:
              failed > 0
                ? `Upload batch finished: ${completed} uploaded, ${failed} failed, ${cancelled} cancelled.`
                : `Uploaded ${completed} file${completed === 1 ? "" : "s"}.`,
          });
        }
      }
    }
  }, [entries, toast]);

  return null;
}
