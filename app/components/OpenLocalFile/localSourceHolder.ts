import type { LocalFileSource } from "@cytario/plugin-api";

/**
 * The hand-off between a source producer and a later viewer mount: the
 * producer holds the Blob here and navigates; the viewer registers against
 * it. A Map keyed by the producer's source key so a second hold of the same
 * key replaces the bytes the previous open used. The header's local-open
 * flow keys by the picked file's name; the ZIP browser keys by
 * "zip:<archive>/<member path>" and releases the entry when the preview
 * unmounts so extracted members do not pin memory for the session.
 */
const pendingLocalSources = new Map<string, LocalFileSource>();

export function holdLocalSource(
  fileName: string,
  source: LocalFileSource,
  sourceKey: string = fileName,
): void {
  pendingLocalSources.set(sourceKey, source);
}

export function takeLocalSource(
  fileName: string,
  sourceKey: string = fileName,
): LocalFileSource | undefined {
  return pendingLocalSources.get(sourceKey);
}

export function releaseLocalSource(sourceKey: string): void {
  pendingLocalSources.delete(sourceKey);
}
