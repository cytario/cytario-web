export interface PickedFile {
  file: File;
  objectPath: string;
}

export interface CollectFilesOptions {
  directory: boolean;
}

const JUNK_EXACT_NAMES = new Set([".ds_store", "desktop.ini", "thumbs.db"]);

/**
 * Normalizes a picked file's object path: on a directory pick every
 * webkitRelativePath segment is preserved (the folder walks under the
 * current directory); single-file picks use the bare name.
 */
export function normalizeObjectPath(file: File, directory: boolean): string {
  const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? "";
  if (!directory || !relative) return file.name;
  return relative;
}

/**
 * Filter OS junk from a picker's FileList: exact names (.DS_Store,
 * desktop.ini, thumbs.db — case-insensitive), __MACOSX/ segments, ._ and ~$
 * name prefixes, and .tmp suffixes.
 */
export function isJunkPath(objectPath: string): boolean {
  const segments = objectPath.split("/");
  const name = segments[segments.length - 1] ?? "";
  const lowerName = name.toLowerCase();
  if (JUNK_EXACT_NAMES.has(lowerName)) return true;
  if (name.startsWith("._") || name.startsWith("~$")) return true;
  if (lowerName.endsWith(".tmp")) return true;
  return segments.some((segment) => segment.toLowerCase() === "__macosx");
}

export function collectFiles(
  fileList: FileList | File[],
  options: CollectFilesOptions,
): PickedFile[] {
  const picked: PickedFile[] = [];
  for (const file of Array.from(fileList)) {
    const objectPath = normalizeObjectPath(file, options.directory);
    if (isJunkPath(objectPath)) continue;
    picked.push({ file, objectPath });
  }
  return picked;
}
