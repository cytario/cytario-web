import { Button, Icon, IconButton, ProgressBar, Spinner } from "@cytario/design";
import { useVirtualizer } from "@tanstack/react-virtual";
import { filesize } from "filesize";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { cancelUploadFile } from "~/utils/uploadManager/batchManager";
import {
  selectActiveCount,
  selectHasEntries,
  selectSentBytes,
  selectTotalBytes,
  useUploadStore,
  type UploadEntry,
  type UploadStatus,
} from "~/utils/uploadManager/uploadStore";

const ROW_HEIGHT = 56;

const statusIcon: Record<UploadStatus, React.ReactNode> = {
  queued: <Icon icon="Clock" size="sm" />,
  uploading: <Spinner size="sm" />,
  completed: <Icon icon="CheckCircle2" size="sm" />,
  failed: <Icon icon="XCircle" size="sm" />,
  cancelled: <Icon icon="Ban" size="sm" />,
};

function statusLabel(entry: UploadEntry): string {
  switch (entry.status) {
    case "queued":
      return "Queued";
    case "uploading":
      return "Uploading";
    case "completed":
      return "Completed";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Failed";
  }
}

function UploadRow({ entry }: { entry: UploadEntry }) {
  const percent = entry.size === 0 ? 100 : Math.min(1, entry.sentBytes / entry.size) * 100;
  const failed = entry.status === "failed";

  return (
    <div className="flex flex-col justify-center gap-1 px-3">
      <div className="flex items-center gap-2">
        {statusIcon[entry.status]}
        <span className="truncate text-sm" title={entry.fileName}>
          {entry.fileName}
        </span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
          {filesize(entry.sentBytes).toString()} / {filesize(entry.size).toString()}
        </span>
        {(entry.status === "queued" || entry.status === "uploading") && (
          <IconButton
            icon="X"
            label={`Cancel upload of ${entry.fileName}`}
            variant="ghost"
            size="sm"
            onPress={() => cancelUploadFile(entry.id)}
          />
        )}
      </div>
      <ProgressBar
        value={percent}
        label={`${statusLabel(entry)} — ${entry.fileName}`}
        description={failed ? entry.error : undefined}
        showValue={!failed}
        variant={failed ? "danger" : "brand"}
        size="sm"
      />
    </div>
  );
}

/**
 * Persistent, non-modal upload panel: a collapsible bottom-right summary with
 * a virtualized per-file list. Reads the module-scope upload store, so
 * uploads started anywhere keep rendering here across navigation.
 */
export function UploadPanel() {
  const entries = useUploadStore((state) => state.entries);
  const totalBytes = useUploadStore(selectTotalBytes);
  const sentBytes = useUploadStore(selectSentBytes);
  const activeCount = useUploadStore(selectActiveCount);
  const hasEntries = useUploadStore(selectHasEntries);
  const [expanded, setExpanded] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  const batchStatus = useMemo(() => {
    if (activeCount > 0) {
      return `${activeCount} upload${activeCount === 1 ? "" : "s"} in progress`;
    }
    if (entries.length === 0) return null;
    const failed = entries.filter((entry) => entry.status === "failed").length;
    const cancelled = entries.filter((entry) => entry.status === "cancelled").length;
    const parts = [`${entries.length - failed - cancelled} completed`];
    if (failed) parts.push(`${failed} failed`);
    if (cancelled) parts.push(`${cancelled} cancelled`);
    return parts.join(", ");
  }, [activeCount, entries]);

  const cancelAll = useCallback(() => {
    for (const entry of useUploadStore.getState().entries) {
      if (entry.status === "queued" || entry.status === "uploading") {
        cancelUploadFile(entry.id);
      }
    }
  }, []);

  const dismissPanel = useCallback(() => {
    for (const entry of useUploadStore.getState().entries) {
      if (entry.status === "queued" || entry.status === "uploading") {
        cancelUploadFile(entry.id);
      }
    }
    useUploadStore.getState().clearTerminal();
  }, []);

  useEffect(() => {
    if (!hasEntries) setExpanded(false);
  }, [hasEntries]);

  if (entries.length === 0) return null;

  const percent = totalBytes === 0 ? 100 : Math.min(1, sentBytes / totalBytes) * 100;
  const busy = activeCount > 0;

  return (
    <div className="fixed bottom-4 right-4 z-40 w-96 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-background/95 shadow-lg backdrop-blur-sm">
      <div className="flex flex-col gap-2 p-3">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            id="upload-panel-toggle"
            aria-expanded={expanded}
            aria-controls="upload-panel-list"
            onPress={() => setExpanded((open) => !open)}
          >
            <Icon icon={expanded ? "ChevronDown" : "ChevronUp"} size="sm" />
            Uploads
            <span className="text-xs text-muted-foreground">{entries.length} files</span>
          </Button>
          <div className="ml-auto flex items-center gap-2">
            {busy && (
              <Button variant="outline" size="sm" onPress={cancelAll}>
                Cancel all
              </Button>
            )}
            <IconButton
              icon="X"
              label="Dismiss the uploads panel"
              variant="ghost"
              size="sm"
              onPress={dismissPanel}
            />
          </div>
        </div>
        <ProgressBar value={percent} label="Upload batch progress" showValue size="sm" />
        {batchStatus && (
          <p aria-live="polite" className="text-xs text-muted-foreground">
            {batchStatus}
          </p>
        )}
      </div>
      {expanded && (
        <div
          ref={listRef}
          id="upload-panel-list"
          className="max-h-72 overflow-y-auto border-t border-border"
        >
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((virtualItem) => (
              <div
                key={virtualItem.key}
                data-index={virtualItem.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${virtualItem.start}px)`,
                }}
              >
                <UploadRow entry={entries[virtualItem.index]!} />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
