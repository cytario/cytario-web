import { hasCompanionDirectory, isLeafDirectoryPath } from "~/utils/leafDirectory";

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
 * Filter OS junk and leaf-layout collision paths from a picker's FileList:
 * exact names (.DS_Store, desktop.ini, thumbs.db — case-insensitive),
 * __MACOSX/ segments, ._ and ~$ name prefixes, .tmp suffixes, and any path
 * passing through a leaf-directory or companion-directory segment (e.g.
 * folders named foo.zarr or foo.mrxs) — those keys are interpreted as WSI
 * bundle directories by the listing, so uploading into them would create
 * invisible objects.
 */
export function isJunkPath(objectPath: string): boolean {
  const segments = objectPath.split("/");
  const name = segments[segments.length - 1] ?? "";
  const lowerName = name.toLowerCase();
  if (JUNK_EXACT_NAMES.has(lowerName)) return true;
  if (name.startsWith("._") || name.startsWith("~$")) return true;
  if (lowerName.endsWith(".tmp")) return true;
  if (segments.some((segment) => segment.toLowerCase() === "__macosx")) return true;
  if (segments.slice(0, -1).some((segment) => segment !== "" && isLeafDirectoryPath(segment)))
    return true;
  return segments.slice(0, -1).some((segment) => segment !== "" && hasCompanionDirectory(segment));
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
