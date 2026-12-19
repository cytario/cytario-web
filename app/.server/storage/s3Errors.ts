/** Narrow an unknown throw to a named S3 SDK error (NoSuchUpload, InvalidPart, …). */
export const isS3ErrorName = (error: unknown, name: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  (error as { name?: string }).name === name;
