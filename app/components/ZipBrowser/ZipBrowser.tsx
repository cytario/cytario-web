import { Button, EmptyState } from "@cytario/design";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { ImageMemberPreview } from "./ImageMemberPreview";
import { formatRegistry } from "~/components/ImageViewer/state/formatRegistry";
import { holdLocalSource, releaseLocalSource } from "~/components/OpenLocalFile/localSourceHolder";
import { FormattedTextView } from "~/components/TextEditor/FormattedTextView";
import { PlainTextView } from "~/components/TextEditor/PlainTextView";
import { ensureBuiltinFormats } from "~/lib/imageMetadata";
import { resolveResourceId } from "~/utils/connectionsStore/selectors";
import { getFileCategory, getFileTypeEntry } from "~/utils/fileType";
import type { SignedFetch } from "~/utils/signedFetch";
import { buildMemberTree, type MemberNode } from "~/utils/zip/buildMemberTree";
import {
  CorruptArchiveError,
  MemberTooLargeError,
  extractZipMember,
  readZipIndex,
  type ZipIndex,
} from "~/utils/zip/centralDirectory";

interface ZipBrowserProps {
  resourceId: string;
  signedFetch: SignedFetch;
}

/** Preview ceiling for extracted members, aligned with the download cap. */
export const MAX_MEMBER_PREVIEW_BYTES = 256 * 1024 * 1024;

type MemberPreview =
  | { kind: "text"; blob: Blob; markdown: boolean }
  | { kind: "image" }
  | { kind: "unsupported"; label: string };

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
};

export const ZipBrowser = ({ resourceId, signedFetch }: ZipBrowserProps) => {
  const [index, setIndex] = useState<ZipIndex | null>(null);
  const [archiveSize, setArchiveSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [selected, setSelected] = useState<MemberNode | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [preview, setPreview] = useState<MemberPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const archiveName = decodedArchiveName(resourceId);

  // Guards against an extraction answering after a different member (or a
  // reload) superseded it: only the newest selection applies its result.
  const extractionSequenceRef = useRef(0);
  const reloadSequenceRef = useRef(0);
  const extractionAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadSequence = reloadSequenceRef.current;
    const abortController = new AbortController();

    let outcome: Promise<void>;
    try {
      const { httpsUrl } = resolveResourceId(resourceId);
      outcome = (async () => {
        const response = await signedFetch(httpsUrl, {
          method: "HEAD",
          signal: abortController.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} reading archive`);
        const size = readContentLength(response.headers.get("Content-Length"));
        if (size === null) throw new Error("Archive size is unknown");
        const result = await readZipIndex(signedFetch, httpsUrl, size, {
          signal: abortController.signal,
        });
        if (!cancelled && loadSequence === reloadSequenceRef.current) {
          setError(null);
          setSelected(null);
          setPreview(null);
          setPreviewError(null);
          setArchiveSize(size);
          setIndex(result);
        }
      })();
    } catch (err) {
      outcome = Promise.reject(err);
    }

    outcome.catch((err: unknown) => {
      if (cancelled || loadSequence !== reloadSequenceRef.current) return;
      releaseMemberSources(resourceId);
      setSelected(null);
      setPreview(null);
      setPreviewError(null);
      setError(err instanceof Error ? err.message : String(err));
    });

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [resourceId, signedFetch, reloadKey]);

  const handleSelect = useCallback(
    async (node: MemberNode) => {
      if (node.type !== "file" || !node.member) return;
      const sequence = (extractionSequenceRef.current += 1);
      // A new selection supersedes the previous preview: drop its held image
      // blob and abort its in-flight extraction.
      extractionAbortRef.current?.abort();
      const abortController = new AbortController();
      extractionAbortRef.current = abortController;
      releaseMemberSources(resourceId);
      setSelected(node);
      setPreview(null);
      setPreviewError(null);

      const category = getFileCategory(node.name);
      let imageHandler: ReturnType<typeof formatRegistry.resolveLocalSource>;
      if (category === "image") {
        // The built-in image handlers register lazily, so the resolve below
        // sees them only once this has settled.
        try {
          await ensureBuiltinFormats();
        } catch {
          if (sequence === extractionSequenceRef.current) {
            setPreviewError("The image viewer could not be loaded for this member.");
          }
          return;
        }
        imageHandler = formatRegistry.resolveLocalSource(node.name);
      }
      if (category !== "text" && category !== "markdown" && !imageHandler) {
        setPreview({
          kind: "unsupported",
          label: getFileTypeEntry(node.name)?.label ?? "File",
        });
        return;
      }

      setExtracting(true);
      try {
        if (archiveSize === null) throw new Error("Archive size is unknown");
        const { httpsUrl } = resolveResourceId(resourceId);
        const blob = await extractZipMember(signedFetch, httpsUrl, node.member, {
          maxUncompressed: MAX_MEMBER_PREVIEW_BYTES,
          fileSize: archiveSize,
          signal: abortController.signal,
        });
        if (sequence !== extractionSequenceRef.current) return;

        if (imageHandler) {
          const holdingKey = memberSourceKey(resourceId, node.path);
          holdLocalSource(node.name, blob, holdingKey);
          rememberHeldKey(resourceId, holdingKey);
          setPreview({ kind: "image" });
        } else {
          setPreview({ kind: "text", blob, markdown: category === "markdown" });
        }
      } catch (err) {
        if (sequence !== extractionSequenceRef.current) return;
        const message =
          err instanceof MemberTooLargeError || err instanceof CorruptArchiveError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        setPreviewError(message);
      } finally {
        if (sequence === extractionSequenceRef.current) setExtracting(false);
      }
    },
    [resourceId, signedFetch, archiveSize],
  );

  const handleRetry = useCallback(() => {
    releaseMemberSources(resourceId);
    reloadSequenceRef.current += 1;
    setIndex(null);
    setArchiveSize(null);
    setError(null);
    setSelected(null);
    setPreview(null);
    setPreviewError(null);
    setReloadKey((key) => key + 1);
  }, [resourceId]);

  useEffect(() => {
    // The last archive to unmount drops its extracted member blobs.
    return () => {
      extractionAbortRef.current?.abort();
      releaseMemberSources(resourceId);
    };
  }, [resourceId]);

  if (error !== null) {
    return (
      <div className="flex h-full flex-col">
        <ArchiveToolbar archiveName={archiveName} index={null} />
        <EmptyState
          title="Error loading archive"
          description={error}
          icon="AlertTriangle"
          action={<Button onPress={handleRetry}>Retry</Button>}
        />
      </div>
    );
  }

  if (index === null) {
    return (
      <div className="flex h-full flex-col">
        <ArchiveToolbar archiveName={archiveName} index={null} />
        <div role="status" className="flex grow items-center justify-center text-muted-foreground">
          Loading archive index…
        </div>
      </div>
    );
  }

  if (index.status === "error") {
    return (
      <div className="flex h-full flex-col">
        <ArchiveToolbar archiveName={archiveName} index={null} />
        <EmptyState
          title="Error loading archive"
          description={index.message}
          icon="AlertTriangle"
          action={<Button onPress={handleRetry}>Retry</Button>}
        />
      </div>
    );
  }

  if (index.status === "unbrowsable") {
    return (
      <div className="flex h-full flex-col">
        <ArchiveToolbar archiveName={archiveName} index={null} />
        <EmptyState
          title="This archive cannot be browsed."
          description="Password-protected archives cannot be browsed in the browser. Use Download from the object's context menu to unpack it locally."
          icon="Lock"
        />
      </div>
    );
  }

  const tree = buildMemberTree(index.members);

  return (
    <div className="flex h-full flex-col">
      <ArchiveToolbar archiveName={archiveName} index={index} />
      {index.truncated ? (
        <p role="note" className="border-b border-border px-4 py-2 text-sm text-muted-foreground">
          Listing truncated at the 16 MB central-directory cap. Some entries are not shown.
        </p>
      ) : null}
      <div className="flex grow overflow-hidden">
        <div className="w-80 shrink-0 overflow-y-auto border-e border-border bg-background p-2">
          <MemberTree nodes={tree} selected={selected} onSelect={handleSelect} />
        </div>
        <div className="grow overflow-hidden">
          <MemberView
            node={selected}
            preview={preview}
            previewError={previewError}
            extracting={extracting}
            resourceId={resourceId}
          />
        </div>
      </div>
    </div>
  );
};

const memberSourceKey = (resourceId: string, memberPath: string): string =>
  `zip:${resourceId}/${memberPath}`;

// Keys this browser session holds per archive, so unmount drops exactly the
// blobs the archive's preview held (the holder itself is write-through).
const archiveHeldKeys = new Map<string, Set<string>>();

const rememberHeldKey = (resourceId: string, key: string) => {
  const keys = archiveHeldKeys.get(resourceId) ?? new Set<string>();
  keys.add(key);
  archiveHeldKeys.set(resourceId, keys);
};

/** Drop every blob this archive's preview held. */
const releaseMemberSources = (resourceId: string) => {
  const keys = archiveHeldKeys.get(resourceId);
  if (!keys) return;
  for (const key of keys) releaseLocalSource(key);
  archiveHeldKeys.delete(resourceId);
};

const decodedArchiveName = (resourceId: string): string => {
  const rawName = resourceId.slice(resourceId.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(rawName);
  } catch {
    return rawName;
  }
};

const readContentLength = (value: string | null): number | null => {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

const ArchiveToolbar = ({
  archiveName,
  index,
}: {
  archiveName: string;
  index: ZipIndex | null;
}) => {
  const summary =
    index !== null && index.status === "ok"
      ? `${index.members.filter((member) => !member.directory).length} members · ${formatBytes(
          index.members.reduce((sum, member) => sum + member.uncompressedSize, 0),
        )}`
      : null;
  return (
    <div className="flex min-h-8 items-center gap-2 border-b border-border px-4 py-1">
      <span className="text-sm font-semibold text-foreground">{archiveName}</span>
      {summary !== null ? <span className="text-sm text-muted-foreground">{summary}</span> : null}
    </div>
  );
};

interface MemberTreeProps {
  nodes: MemberNode[];
  selected: MemberNode | null;
  onSelect: (node: MemberNode) => void;
}

const MemberTree = ({ nodes, selected, onSelect }: MemberTreeProps) => {
  // Roving tabindex: exactly one row is reachable by Tab (the selected one,
  // else the first), the rest are arrow-key reachable.
  const activeId = selected?.id ?? nodes[0]?.id;

  if (nodes.length === 0) {
    return <p className="p-2 text-sm text-muted-foreground">The archive is empty.</p>;
  }
  return (
    <div role="tree" aria-label="Archive contents" className="flex flex-col gap-0.5">
      {nodes.map((node) => (
        <MemberTreeRow
          key={node.id}
          node={node}
          depth={0}
          selected={selected}
          activeId={activeId}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
};

const MemberTreeRow = ({
  node,
  depth,
  selected,
  activeId,
  onSelect,
}: {
  node: MemberNode;
  depth: number;
  selected: MemberNode | null;
  activeId: string | undefined;
  onSelect: (node: MemberNode) => void;
}) => {
  const [expanded, setExpanded] = useState(false);
  const isDirectory = node.type === "directory";
  const isSelected = selected?.path === node.path && selected.type === node.type;
  const tabIndex = node.id === activeId ? 0 : -1;

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    // Arrow-key tree navigation: siblings vertically, folders expand with
    // ArrowRight/Left (the ARIA tree pattern).
    const ownerRow = event.currentTarget;
    const rows = Array.from(
      ownerRow.closest('[role="tree"]')?.querySelectorAll<HTMLButtonElement>("[role=treeitem]") ??
        [],
    );
    const position = rows.indexOf(ownerRow);
    switch (event.key) {
      case "ArrowDown": {
        rows[position + 1]?.focus();
        break;
      }
      case "ArrowUp": {
        rows[position - 1]?.focus();
        break;
      }
      case "ArrowRight": {
        if (isDirectory) setExpanded(true);
        break;
      }
      case "ArrowLeft": {
        if (isDirectory) setExpanded(false);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  };

  if (isDirectory) {
    return (
      <div role="group">
        <button
          type="button"
          role="treeitem"
          aria-expanded={expanded}
          aria-level={depth + 1}
          aria-selected={isSelected}
          tabIndex={tabIndex}
          onKeyDown={handleKeyDown}
          className={`flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left text-sm hover:bg-accent ${
            isSelected ? "bg-primary/10" : ""
          }`}
          style={{ paddingLeft: `${depth * 12 + 4}px` }}
          onClick={() => setExpanded((value) => !value)}
        >
          <span aria-hidden className="w-3 text-muted-foreground">
            {expanded ? "▾" : "▸"}
          </span>
          <span className="truncate">{node.name}</span>
        </button>
        {expanded
          ? (node.children ?? []).map((child) => (
              <MemberTreeRow
                key={child.id}
                node={child}
                depth={depth + 1}
                selected={selected}
                activeId={activeId}
                onSelect={onSelect}
              />
            ))
          : null}
      </div>
    );
  }

  return (
    <button
      type="button"
      role="treeitem"
      aria-selected={isSelected}
      aria-level={depth + 1}
      tabIndex={tabIndex}
      onKeyDown={handleKeyDown}
      className={`flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left text-sm hover:bg-accent ${
        isSelected ? "bg-primary/10" : ""
      }`}
      style={{ paddingLeft: `${depth * 12 + 4}px` }}
      onClick={() => onSelect(node)}
    >
      <span aria-hidden className="w-3" />
      <span className="truncate">{node.name}</span>
    </button>
  );
};

const MemberView = ({
  node,
  preview,
  previewError,
  extracting,
  resourceId,
}: {
  node: MemberNode | null;
  preview: MemberPreview | null;
  previewError: string | null;
  extracting: boolean;
  resourceId: string;
}): ReactNode => {
  if (node === null) {
    return (
      <EmptyState
        title="Select a member to preview it."
        description="The member is extracted in your browser and opens in the viewer matching its file type."
        icon="Archive"
      />
    );
  }

  if (previewError !== null) {
    return (
      <EmptyState
        title="Member could not be extracted."
        description={previewError}
        icon="AlertTriangle"
      />
    );
  }

  if (extracting) {
    return (
      <div role="status" className="flex h-full items-center justify-center text-muted-foreground">
        Extracting member…
      </div>
    );
  }

  if (preview === null) return null;

  if (preview.kind === "text") {
    return <TextMemberView blob={preview.blob} markdown={preview.markdown} />;
  }

  if (preview.kind === "image") {
    return <ImageMemberPreview resourceId={resourceId} memberPath={node.path} />;
  }

  return (
    <EmptyState
      title="Unsupported member type."
      description={`${preview.label} files cannot be previewed inside this archive.`}
      icon="Ban"
    />
  );
};

const TextMemberView = ({ blob, markdown }: { blob: Blob; markdown: boolean }) => {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    blob
      .text()
      .then((value) => {
        if (!cancelled) setText(value);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [blob]);

  if (error !== null) {
    return (
      <EmptyState title="Member could not be read." description={error} icon="AlertTriangle" />
    );
  }

  if (text === null) {
    return (
      <div role="status" className="flex h-full items-center justify-center text-muted-foreground">
        Extracting member…
      </div>
    );
  }

  return markdown ? <FormattedTextView markdown={text} /> : <PlainTextView text={text} />;
};
