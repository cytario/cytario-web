import { CompleteMultipartUploadCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";

import type { UploadSession } from "~/.generated/client";
import { authContext, authMiddleware } from "~/.server/auth/authMiddleware";
import { prisma } from "~/.server/db/prisma";
import { jsonError } from "~/.server/httpResponse";
import { createLabel } from "~/.server/logging";
import {
  computeCompositeMultipartEtag,
  resolveUploadS3Access,
} from "~/.server/storage/presignUpload";
import { isS3ErrorName } from "~/.server/storage/s3Errors";
import {
  UploadAuthorizationError,
  resolveWritableUploadConnection,
} from "~/.server/storage/uploadAuthorization";
import { resolveConnectionPrefix } from "~/utils/pathUtils";

const label = createLabel("uploads", "cyan");

export const middleware = [authMiddleware];

const partSchema = z.object({
  ETag: z.string().min(1),
  PartNumber: z.number().int().min(1).max(10_000),
});

const completeUploadSchema = z
  .object({
    upload_id: z.string().min(1),
    parts: z.array(partSchema).min(1).max(10_000),
  })
  .refine(
    (body) =>
      body.parts.every((part, i) => i === 0 || part.PartNumber > body.parts[i - 1]!.PartNumber),
    {
      message: "Parts must be strictly ascending by PartNumber",
    },
  );

interface CompleteUploadResponse {
  version_id: string;
}

/**
 * Completes a browser-direct multipart upload server-side: the browser sends
 * the part list, the host drives CompleteMultipartUpload with the session's
 * cached STS credentials, and the object's S3 VersionId is persisted and
 * returned. Idempotent — a retry of a completed upload returns the stored
 * version id without touching S3.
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

  const parsed = completeUploadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonError(
      400,
      `Validation failed: ${parsed.error.issues[0]?.message ?? "invalid body"}`,
    );
  }
  const { upload_id: uploadId, parts } = parsed.data;

  const row = await prisma.uploadSession.findFirst({
    where: { id: uploadId, organization },
  });
  if (!row) {
    return jsonError(404, `Upload session "${uploadId}" not found`);
  }
  if (row.userId !== contextData.user.sub) {
    return jsonError(403, "This upload session belongs to another user");
  }
  if (row.status === "COMPLETED") {
    return Response.json({ version_id: row.versionId ?? "" } satisfies CompleteUploadResponse);
  }
  if (row.status === "ABORTED" || row.status === "FAILED") {
    return jsonError(409, `Upload session "${uploadId}" is ${row.status.toLowerCase()}`);
  }
  if (parts.some((part) => part.PartNumber > row.partCount)) {
    return jsonError(400, "A submitted part number exceeds the upload's part count");
  }

  try {
    const { connection } = await resolveWritableUploadConnection(
      contextData,
      row.connectionId,
      row.objectPath,
    );

    const access = resolveUploadS3Access(contextData, row.connectionId, connection.bucketName);
    if ("credentialError" in access) {
      return jsonError(403, access.credentialError);
    }

    const objectKey = resolveConnectionPrefix(connection.prefix, row.objectPath).pathName;
    const multipart = {
      Bucket: connection.bucketName,
      Key: objectKey,
      UploadId: row.s3UploadId ?? undefined,
      MultipartUpload: {
        Parts: parts.map((part) => ({ ETag: part.ETag, PartNumber: part.PartNumber })),
      },
    };

    try {
      const completed = await access.s3Client.send(new CompleteMultipartUploadCommand(multipart));
      const versionId = await persistCompletedVersion(row, completed.VersionId ?? null);
      console.info(`${label} completed multipart upload "${uploadId}"`);
      return Response.json({ version_id: versionId ?? "" } satisfies CompleteUploadResponse);
    } catch (error) {
      if (isS3ErrorName(error, "NoSuchUpload")) {
        const recovered = await recoverCompleteAfterNoSuchUpload(
          access.s3Client,
          connection.bucketName,
          objectKey,
          parts.map((part) => part.ETag),
        );
        if (recovered) {
          const versionId = await persistCompletedVersion(row, recovered);
          console.info(
            `${label} recovered completed multipart upload "${uploadId}" after NoSuchUpload`,
          );
          return Response.json({ version_id: versionId ?? "" } satisfies CompleteUploadResponse);
        }
        return jsonError(409, "The multipart upload no longer exists on the storage provider");
      }
      if (isS3ErrorName(error, "InvalidPart") || isS3ErrorName(error, "InvalidPartOrder")) {
        return jsonError(
          400,
          "A submitted part is invalid or stale — re-upload the affected parts",
        );
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof CompleteRacedTerminalError) {
      return jsonError(409, `Upload session "${uploadId}" is ${error.status.toLowerCase()}`);
    }
    if (error instanceof UploadAuthorizationError) {
      return jsonError(error.status, error.message);
    }
    console.error(`${label} complete failed:`, error);
    return jsonError(502, "The storage provider rejected the multipart upload completion.");
  }
};

async function persistCompletedVersion(
  row: UploadSession,
  versionId: string | null,
): Promise<string | null> {
  const updated = await prisma.uploadSession.updateMany({
    where: { id: row.id, status: "PENDING" },
    data: { status: "COMPLETED", versionId },
  });
  if (updated.count > 0) return versionId;
  const winner = await prisma.uploadSession.findFirst({ where: { id: row.id } });
  if (winner && winner.status !== "COMPLETED") {
    throw new CompleteRacedTerminalError(winner.status);
  }
  return winner?.versionId ?? versionId;
}

/** The row reached a different terminal state while our CompleteMultipartUpload was in flight. */
class CompleteRacedTerminalError extends Error {
  constructor(readonly status: string) {
    super(`Upload session reached status ${status} while completion was in flight`);
  }
}

/**
 * A retry whose CompleteMultipartUpload raced a previous accepted attempt
 * sees NoSuchUpload — the upload is gone because it already completed. The
 * head's ETag proves the object under the key is the one these parts built:
 * S3's multipart ETag is deterministic over the part digests. A 404 means the
 * bucket lifecycle reaped the upload before anything completed — no object
 * exists to recover, so the caller answers its terminal 409.
 */
async function recoverCompleteAfterNoSuchUpload(
  s3Client: S3Client,
  bucketName: string,
  objectKey: string,
  partEtags: string[],
): Promise<string | null> {
  try {
    const head = await s3Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: objectKey }));
    const expected = computeCompositeMultipartEtag(partEtags, partEtags.length);
    if (head.ETag?.replace(/"/g, "") !== expected) return null;
    return head.VersionId ?? null;
  } catch (error) {
    if (isS3ErrorName(error, "NotFound") || isS3ErrorName(error, "404")) return null;
    throw error;
  }
}
