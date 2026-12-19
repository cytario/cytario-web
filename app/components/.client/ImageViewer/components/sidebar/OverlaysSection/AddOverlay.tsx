import { Badge, Button, EmptyState, useToast } from "@cytario/design";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useCanWrite } from "../../../utils/useCanAnnotate";
import { type OverlayEntry } from "~/components/.client/ImageViewer/state/store/types";
import { ConnectionSwitcherChip } from "~/components/ConnectionTree/ConnectionSwitcherChip";
import { ConnectionTree } from "~/components/ConnectionTree/ConnectionTree";
import { type TreeNode } from "~/components/DirectoryView/buildDirectoryTree";
import { SearchInput } from "~/components/SearchInput";
import { firstSelectableConnectionId, select } from "~/utils/connectionsStore/selectors";
import { useConnectionsStore } from "~/utils/connectionsStore/useConnectionsStore";
import { getFileTypeEntry } from "~/utils/fileType";
import { parseResourceId } from "~/utils/resourceId";
import { whenIdle } from "~/utils/whenIdle";

interface AddOverlayProps {
  callback?: () => void;
  /** File kind to surface: "parquet" adds overlays, "csv" starts a conversion. */
  extension: "csv" | "parquet";
  /** Called with per-resource overlay entries when a parquet overlay is selected. Not needed for CSV conversion. */
  onOverlayAdd?: (overlay: Record<string, OverlayEntry>) => void;
  /** Resource the user is coming from — preselects its connection and prefills search with its name. */
  sourceResourceId?: string;
}

export function AddOverlay({
  callback,
  extension,
  onOverlayAdd,
  sourceResourceId,
}: AddOverlayProps) {
  const { toast } = useToast();
  const connections = useConnectionsStore(select.connections);
  const lockedConnections = useConnectionsStore(select.lockedConnections);
  const connectionIds = useMemo(() => Object.keys(connections), [connections]);
  const lockedConnectionIds = useMemo(
    () => lockedConnections.map((locked) => locked.id),
    [lockedConnections],
  );
  const [busy, setBusy] = useState(false);

  const { connectionId: sourceConnection, name: sourceName } = useMemo(
    () => (sourceResourceId ? parseResourceId(sourceResourceId) : { connectionId: "", name: "" }),
    [sourceResourceId],
  );

  const [override, setOverride] = useState<string | null>(sourceConnection || null);
  const [searchTerm, setSearchTerm] = useState(sourceName);

  // Opening the overlay picker commits the user to a parquet overlay, whose
  // schema and marker reads need SQL: warm the engine and its geometry
  // extension while they browse. The CSV conversion path boots its own
  // dedicated instance and never takes a warmed one.
  useEffect(() => {
    if (extension !== "parquet") return;
    return whenIdle(() => {
      void import("~/utils/db/createDatabase")
        .then(({ warmDuckDbEngine }) => warmDuckDbEngine(true))
        .catch((error: unknown) => {
          console.warn("[overlays] SQL engine warm-up failed:", error);
        });
    });
  }, [extension]);
  // A locked connection cannot be browsed, so it is never the default pick.
  const selectedConnection =
    override ?? firstSelectableConnectionId(connectionIds, lockedConnectionIds) ?? "";
  // The tree only lists files of the selected connection, so one gate for it
  // covers every node the user can pick.
  const canWrite = useCanWrite(`${selectedConnection}/`);

  // Registry entry for the picker's extension scope ("Parquet" / "CSV").
  const scopeType = getFileTypeEntry(`file.${extension}`);

  const handleSelect = useCallback(
    (node: TreeNode) => {
      if (node.type !== "file" || busy) return;
      setBusy(true);
      const finish = () => {
        setBusy(false);
        callback?.();
      };
      try {
        if (extension === "csv") {
          if (!canWrite) {
            toast({
              variant: "error",
              message: `Cannot convert ${node.name}: this connection is read-only.`,
            });
            finish();
            return;
          }
          void import("~/utils/db/convertCsvToParquet")
            .then(({ convertCsvToParquet }) => convertCsvToParquet(node.id))
            .catch((error: unknown) => {
              toast({
                variant: "error",
                message: `Conversion of ${node.name} failed: ${error instanceof Error ? error.message : "unknown error"}`,
              });
            });
          toast({ variant: "success", message: `Started conversion: ${node.name}` });
          finish();
          return;
        }
        // Introspect the parquet so the overlay carries its column mapping from
        // the start; a null config still adds the overlay entry and surfaces one
        // actionable error (the item row's Configure action opens the editor).
        void import("~/utils/db/getOverlaySchema")
          .then(({ getOverlaySchema }) => getOverlaySchema(node.id))
          .then(({ config }) => {
            onOverlayAdd?.({ [node.id]: { markers: {}, config } });
            if (config) {
              toast({ variant: "success", message: `Overlay added: ${node.name}` });
            } else {
              toast({
                variant: "error",
                message: `Could not interpret columns in ${node.name} — open Configure to map them manually`,
              });
            }
          })
          .catch((error: unknown) => {
            console.error("Error reading overlay schema:", error);
            onOverlayAdd?.({ [node.id]: { markers: {}, config: null } });
            toast({
              variant: "error",
              message: `Failed to process overlay: ${error instanceof Error ? error.message : "Unknown error"}`,
            });
          })
          .finally(finish);
      } catch (error) {
        console.error("Error processing overlay:", error);
        toast({
          variant: "error",
          message: `Failed to process overlay: ${error instanceof Error ? error.message : "Unknown error"}`,
        });
        finish();
      }
    },
    [extension, onOverlayAdd, toast, callback, busy, canWrite],
  );

  if (!selectedConnection) {
    return (
      <EmptyState
        icon="Unplug"
        title="No connections"
        description="No connections are available yet."
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <ConnectionSwitcherChip
        selectedConnection={selectedConnection}
        onSelect={(id) => setOverride(id || null)}
      />
      <SearchInput
        aria-label={`Search ${extension} files`}
        placeholder="Search files..."
        onQueryChange={setSearchTerm}
        defaultValue={sourceName}
        suffix={
          // Scope indicator — the same badge file rows render, so what the
          // picker admits matches what the rows show.
          <Badge icon={scopeType?.icon}>{scopeType?.type ?? `.${extension}`}</Badge>
        }
      />

      <ConnectionTree
        selectedConnection={selectedConnection}
        query={searchTerm}
        filters={{ extensions: [extension] }}
        nodeLinkProps={{ onClick: handleSelect, isClickable: (node) => node.type === "file" }}
      />
      {callback && (
        <div className="flex justify-end">
          <Button variant="ghost" onPress={callback}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
