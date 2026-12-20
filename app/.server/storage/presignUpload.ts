import { S3Client, UploadPartCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createHash } from "node:crypto";

import type { AuthContextData } from "~/.server/auth/authMiddleware";
import { getS3ProviderConfig } from "~/utils/s3Provider";

/** S3's hard maximum part count for a single multipart upload. */
export const MAX_PART_COUNT = 10_000;

/** The multipart part size the begin endpoint plans for every upload. */
export const PART_SIZE_BYTES = 10 * 1024 * 1024;

export interface UploadPartPlan {
  partCount: number;
  partSize: number;
  lastPartSize: number;
}

/**
 * Splits a size into 10 MB parts (the last shorter), failing when the plan
 * would exceed S3's 10,000-part ceiling — at that size the file must be sent
 * through a path that can stream larger parts.
 */
export function planUploadParts(size: number): UploadPartPlan {
  const partCount = Math.ceil(size / PART_SIZE_BYTES);
  if (partCount > MAX_PART_COUNT) {
    throw new UploadPartCountError(partCount, MAX_PART_COUNT);
  }
  return {
    partCount,
    partSize: PART_SIZE_BYTES,
    lastPartSize: partCount === 0 ? 0 : size - (partCount - 1) * PART_SIZE_BYTES,
  };
}

/** User-facing rejection for the S3 part-count ceiling. */
export class UploadPartCountError extends Error {
  constructor(
    readonly partCount: number,
    readonly ceiling: number,
  ) {
    super(
      `The upload would need ${partCount} parts, above the ${ceiling}-part S3 multipart ceiling.`,
    );
    this.name = "UploadPartCountError";
  }
}

/**
 * Computes the composite ETag S3 assigns a completed multipart object:
 * `md5(concat of the binary part ETags)-partCount`. Used to prove a head
 * matches a retry's submitted parts when the complete call raced a previous
 * attempt that S3 already accepted.
 */
export function computeCompositeMultipartEtag(partEtags: string[], partCount: number): string {
  const concatenated = Buffer.concat(
    partEtags.map((etag) => {
      const bare = etag.replace(/"/g, "");
      if (!/^[0-9a-fA-F]+$/.test(bare) || bare.length % 2 !== 0) {
        throw new Error("A submitted part ETag is not a valid hex MD5 digest");
      }
      return Buffer.from(bare, "hex");
    }),
  );
  const digest = createHash("md5").update(concatenated).digest("hex");
  return `${digest}-${partCount}`;
}

/** Signed part URLs outlive the STS credential that signs them; stay under it. */
export const PRESIGN_EXPIRY_SECONDS = 3000;

export interface UploadS3Access {
  bucketName: string;
  region: string;
  endpoint: string | null;
  /** Presign bound: never advertise more validity than the credential has left. */
  maxPresignSeconds: number;
  s3Client: S3Client;
}

/**
 * Builds the per-connection S3 client for browser-direct multipart uploads.
 *
 * The client's credentials come from the session's cached STS mint (the same
 * slice every other data-plane request uses); when that connection's mint is
 * missing or failed this returns the credentialErrors entry so the route can
 * surface the existing reason instead of minting a second policy shape.
 *
 * `requestChecksumCalculation` / `responseChecksumValidation` are pinned to
 * `WHEN_REQUIRED`: the SDK's flexible-checksums middleware otherwise injects a
 * CRC32 into the presigned query, which both AWS and RustFS reject on the
 * browser's PUT.
 */
export function resolveUploadS3Access(
  authContextData: AuthContextData,
  connectionId: string,
  bucketName: string,
): UploadS3Access | { credentialError: string } {
  const credentials = authContextData.credentials[connectionId];
  if (!credentials?.AccessKeyId || !credentials.SecretAccessKey) {
    return {
      credentialError:
        authContextData.credentialErrors[connectionId] ??
        `Connection "${connectionId}" has no credentials for this session`,
    };
  }

  // A presigned URL cannot outlive the session token embedded in it: clamp
  // the presign window to the credential's remaining validity (minus a small
  // skew buffer), capped at the standing expiry.
  const remainingMs = credentials.Expiration
    ? new Date(credentials.Expiration).getTime() - Date.now()
    : PRESIGN_EXPIRY_SECONDS * 1000;
  const maxPresignSeconds = Math.max(
    60,
    Math.min(PRESIGN_EXPIRY_SECONDS, Math.floor((remainingMs - 60_000) / 1000)),
  );

  const provider = authContextData.connectionProviders[connectionId];
  if (!provider) {
    return {
      credentialError: `Connection "${connectionId}" resolves no provider — its reference is stale`,
    };
  }

  const providerConfig = getS3ProviderConfig(provider.endpoint, provider.region);
  const s3Client = new S3Client({
    endpoint: providerConfig.s3Endpoint,
    region: provider.region,
    // Always path-style: the presigned URLs must match the app's CSP
    // connect-src derivation and the rest of the data plane (constructS3Url),
    // which address AWS buckets as s3.<region>.amazonaws.com/<bucket>/… —
    // a virtual-host-style presigned URL (<bucket>.s3.… ) is blocked by CSP.
    forcePathStyle: true,
    credentials: {
      accessKeyId: credentials.AccessKeyId,
      secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  return {
    bucketName,
    region: provider.region,
    endpoint: provider.endpoint,
    maxPresignSeconds,
    s3Client,
  };
}

/** Presigns one UploadPart PUT for the browser to execute directly. */
export async function presignUploadPartUrl(
  s3Client: S3Client,
  bucketName: string,
  objectKey: string,
  s3UploadId: string,
  partNumber: number,
  maxSeconds: number = PRESIGN_EXPIRY_SECONDS,
): Promise<string> {
  return getSignedUrl(
    s3Client,
    new UploadPartCommand({
      Bucket: bucketName,
      Key: objectKey,
      UploadId: s3UploadId,
      PartNumber: partNumber,
    }),
    { expiresIn: maxSeconds },
  );
}
