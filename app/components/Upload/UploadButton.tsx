import { IconButton } from "@cytario/design";
import { useRef } from "react";

import { startBatch } from "~/utils/uploadManager/batchManager";
import { collectFiles } from "~/utils/uploadManager/directoryPicker";

export interface UploadButtonProps {
  connectionId: string;
  connectionName?: string;
  apiBase: string;
  basePath: string;
  invalidatePrefix: string | undefined;
  disabled?: boolean;
  reason?: string;
}

/**
 * The objects listing's upload entry points: one picker for files, one for
 * whole folders (webkitdirectory). Both ride the hidden-input + IconButton
 * pattern, so they stay keyboard-operable.
 */
export function UploadButton({
  connectionId,
  connectionName,
  apiBase,
  basePath,
  invalidatePrefix,
  disabled,
  reason,
}: UploadButtonProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const directoryInputRef = useRef<HTMLInputElement | null>(null);

  const openFilePicker = () => {
    if (!disabled) fileInputRef.current?.click();
  };

  const openDirectoryPicker = () => {
    if (!disabled) directoryInputRef.current?.click();
  };

  const handleFiles = (directory: boolean) => (event: React.ChangeEvent<HTMLInputElement>) => {
    const { files } = event.target;
    if (!files || files.length === 0) return;
    const picked = collectFiles(files, { directory });
    // Re-picking the same file must re-fire the change event.
    event.target.value = "";
    void startBatch({
      connectionId,
      apiBase,
      basePath,
      invalidatePrefix,
      files: picked,
    });
  };

  const target = connectionName ?? "this connection";
  const disabledReason = reason ?? `Uploading to ${target} is not available.`;

  return (
    <>
      <IconButton
        icon="ArrowUpRight"
        label={
          disabled ? `${disabledReason} Upload files to ${target}.` : `Upload files to ${target}`
        }
        variant="ghost"
        size="sm"
        isDisabled={disabled}
        onPress={openFilePicker}
      />
      <IconButton
        icon="FolderTree"
        label={
          disabled
            ? `${disabledReason} Upload a folder to ${target}.`
            : `Upload a folder to ${target}`
        }
        variant="ghost"
        size="sm"
        isDisabled={disabled}
        onPress={openDirectoryPicker}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFiles(false)}
      />
      <input
        ref={directoryInputRef}
        type="file"
        multiple
        // Folder picking rides non-standard attributes every engine honors.
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFiles(true)}
      />
    </>
  );
}
