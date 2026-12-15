import {
  CreateMultipartUploadCommand,
  ListPartsCommand,
  S3Client,
  type ListPartsCommandOutput,
} from "@aws-sdk/client-s3";
import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";

import { authContext, authMiddleware } from "~/.server/auth/authMiddleware";
import { prisma } from "~/.server/db/prisma";
import { jsonError } from "~/.server/httpResponse";
import { createLabel } from "~/.server/logging";
import {
  MAX_PART_COUNT,
  PRESIGN_EXPIRY_SECONDS,
  UploadPartCountError,
  planUploadParts,
  resolveUploadS3Access,
} from "~/.server/storage/presignUpload";
import { isS3ErrorName } from "~/.server/storage/s3Errors";
import {
  UploadAuthorizationError,
  resolveWritableUploadConnection,
} from "~/.server/storage/uploadAuthorization";
import { sweepStaleUploadSessions } from "~/.server/storage/uploadCleanup";
import { adoptOrRejectPendingLease, leaseUploadSession } from "~/.server/storage/uploadLease";
import { ConnectionPrefixError, prefixSchema, resolveConnectionPrefix } from "~/utils/pathUtils";

const label = createLabel("uploads", "cyan");

export const middleware = [authMiddleware];

const beginUploadSchema = z.object({
  connectionId: z.string().min(1),
  // Not prefixSchema: an upload always targets one concrete object key.
  objectPath: prefixSchema.min(1, "objectPath must name an object, not the connection root"),
  contentType: z.string().min(1).max(255),
  size: z.number().int().positive(),
});

interface UploadedPart {
  partNumber: number;
  etag: string;
}

interface BeginUploadResponse {
  upload_id: string;
  part_count: number;
  url_expires_seconds: number;
  uploaded_parts?: UploadedPart[];
  resumable?: boolean;
}

/**
 * Begin (or resume) a browser-direct multipart upload. The browser never
 * holds credentials — it mints per-part presigned PUT URLs on demand through
 * the part-URL endpoint of this family, using the session's cached STS
 * credentials, and completes through this endpoint.
 *
 * A resume adopts the existing PENDING row only when its lease has lapsed:
 * two concurrent clients must never PUT parts into one shared storage upload
 * id, or S3 could assemble an object from a mix of their payloads. A fresh
 * begin takes a new lease on every accepted call, and the part-URL endpoint
 * extends it.
 */
export const action = async (args: ActionFunctionArgs): Promise<Response> => {
  const contextData = args.context.get(authContext);
  const organization = contextData.requestOrganization;
  if (!organization) {
    return jsonError(403, "Active organization required");
  }

  let rawBody: unknown;
  try {
    rawBody = await args.request.json();
  } catch {
    return jsonError(400, "Invalid JSON body");
  }

  const parsed = beginUploadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonError(
      400,
      `Validation failed: ${parsed.error.issues[0]?.message ?? "invalid body"}`,
    );
  }
  const { connectionId, objectPath, contentType, size } = parsed.data;

  void sweepStaleUploadSessions(organization).catch((error: unknown) => {
    console.warn(`${label} stale-upload sweep failed:`, error);
  });

  const partPlan = (() => {
    try {
      return planUploadParts(size);
    } catch (error) {
      if (error instanceof UploadPartCountError) {
        return jsonError(413, error.message);
      }
      throw error;
    }
  })();
  if (partPlan instanceof Response) return partPlan;

  try {
    const { connection } = await resolveWritableUploadConnection(
      contextData,
      connectionId,
      objectPath,
    );

    const access = resolveUploadS3Access(contextData, connectionId, connection.bucketName);
    if ("credentialError" in access) {
      return jsonError(403, access.credentialError);
    }

    const prefixResolution = resolveConnectionPrefix(connection.prefix, objectPath);
    const objectKey = prefixResolution.pathName;

    const existing = await prisma.uploadSession.findFirst({
      where: {
        organization,
        userId: contextData.user.sub,
        connectionId,
        objectPath: prefixResolution.urlPath,
        status: "PENDING",
      },
      orderBy: { createdAt: "desc" },
    });

    if (existing && (existing.size !== BigInt(size) || existing.contentType !== contentType)) {
      return jsonError(
        409,
        `An upload with a different size or content type is already pending for "${prefixResolution.urlPath}" — abort it before starting a new one`,
      );
    }

    const now = new Date();
    if (!adoptOrRejectPendingLease(existing, now)) {
      return jsonError(
        409,
        `Another upload of "${prefixResolution.urlPath}" is already in progress — wait for it to finish or cancel it first`,
      );
    }

    // Only a PENDING row whose lease we just adopted (or a fresh row) reaches
    // the S3 calls — a lease-guarded resume never shares another client's
    // storage upload id.
    let s3UploadId = existing?.s3UploadId ?? null;
    let storedParts: UploadedPart[] | null = null;
    if (existing && existing.s3UploadId) {
      try {
        storedParts = await listUploadedParts(
          access.s3Client,
          connection.bucketName,
          objectKey,
          existing.s3UploadId,
        );
      } catch (error) {
        // A pending row whose storage-side upload was reaped (lifecycle rule,
        // provider retention) cannot resume: the list and every URL minted
        // against the dead id are useless, so mint a fresh upload and
        // continue the row on it — or the user is locked out of this path.
        if (!isS3ErrorName(error, "NoSuchUpload")) throw error;
        s3UploadId = null;
        storedParts = null;
      }
    }

    if (!s3UploadId) {
      const created = await access.s3Client.send(
        new CreateMultipartUploadCommand({
          Bucket: connection.bucketName,
          Key: objectKey,
          ContentType: contentType,
        }),
      );
      s3UploadId = created.UploadId ?? null;
    }
    if (!s3UploadId) {
      console.error(`${label} S3 returned no upload id for connection "${connection.name}"`);
      return jsonError(502, "The storage provider returned no multipart upload id.");
    }

    const row =
      existing ??
      (await prisma.uploadSession.create({
        data: {
          organization,
          userId: contextData.user.sub,
          connectionId,
          objectPath: prefixResolution.urlPath,
          contentType,
          size: BigInt(size),
          partCount: partPlan.partCount,
          s3UploadId,
          status: "PENDING",
        },
      }));
    if (existing && existing.s3UploadId !== s3UploadId) {
      // A reaped storage upload re-minted above: continue the row on the
      // fresh id before any part URL can be minted against it.
      await prisma.uploadSession.updateMany({
        where: { id: row.id, organization, status: "PENDING" },
        data: { s3UploadId },
      });
    }
    await leaseUploadSession(prisma, row.id, organization, now);

    const body: BeginUploadResponse = {
      upload_id: row.id,
      part_count: row.partCount,
      url_expires_seconds: PRESIGN_EXPIRY_SECONDS,
    };

    if (existing && storedParts) {
      body.uploaded_parts = storedParts;
      body.resumable = true;
    } else if (existing) {
      // The storage-side upload was reaped and re-minted; a resumable response
      // with no acknowledged parts tells the client to transfer everything.
      body.uploaded_parts = [];
      body.resumable = true;
    }

    console.info(
      `${label} ${existing ? "resumed" : "began"} multipart upload for connection ` +
        `"${connection.name}" (${row.partCount} parts)`,
    );

    return Response.json(body);
  } catch (error) {
    if (error instanceof UploadAuthorizationError) {
      return jsonError(error.status, error.message);
    }
    if (error instanceof ConnectionPrefixError) {
      return jsonError(400, error.message);
    }
    console.error(`${label} begin failed:`, error);
    return jsonError(502, "The storage provider rejected the multipart upload begin.");
  }
};

/**
 * ListParts caps at 1,000 parts per page; an upload may carry up to 10,000
 * parts, so the pages follow IsTruncated until the listing is exhausted. The
 * browser needs each part's ETag to include it in CompleteMultipartUpload —
 * S3 assembles the object from submitted parts only. A provider that keeps
 * truncating without exhausting fails closed instead of looping forever.
 */
const LIST_PARTS_MAX_PAGES = Math.ceil(MAX_PART_COUNT / 1000) + 1;

async function listUploadedParts(
  s3Client: S3Client,
  bucketName: string,
  objectKey: string,
  s3UploadId: string,
): Promise<UploadedPart[]> {
  const parts: UploadedPart[] = [];
  let partNumberMarker: string | undefined;
  let pages = 0;
  do {
    if (pages === LIST_PARTS_MAX_PAGES) {
      throw new Error(
        `ListParts for upload "${s3UploadId}" kept truncating after ${LIST_PARTS_MAX_PAGES} pages`,
      );
    }
    pages += 1;
    const listed: ListPartsCommandOutput = await s3Client.send(
      new ListPartsCommand({
        Bucket: bucketName,
        Key: objectKey,
        UploadId: s3UploadId,
        ...(partNumberMarker !== undefined ? { PartNumberMarker: partNumberMarker } : {}),
      }),
    );
    for (const part of listed.Parts ?? []) {
      if (part.PartNumber !== undefined && part.ETag !== undefined) {
        parts.push({ partNumber: part.PartNumber, etag: part.ETag });
      }
    }
    partNumberMarker = listed.IsTruncated
      ? (listed.NextPartNumberMarker ?? partNumberMarker)
      : undefined;
  } while (partNumberMarker !== undefined);
  return parts;
}
