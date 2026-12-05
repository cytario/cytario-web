import { AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";

import { authContext, authMiddleware } from "~/.server/auth/authMiddleware";
import { prisma } from "~/.server/db/prisma";
import { jsonError } from "~/.server/httpResponse";
import { createLabel } from "~/.server/logging";
import { resolveUploadS3Access } from "~/.server/storage/presignUpload";
import {
  UploadAuthorizationError,
  resolveWritableUploadConnection,
} from "~/.server/storage/uploadAuthorization";

const label = createLabel("uploads", "cyan");

export const middleware = [authMiddleware];

const abortUploadSchema = z.object({
  upload_id: z.string().min(1),
});

interface AbortUploadResponse {
  status: string;
}

const isS3ErrorName = (error: unknown, name: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  (error as { name?: string }).name === name;

/**
 * Aborts a browser-direct multipart upload. A no-op on any terminal row; on a
 * PENDING row the S3 abort is attempted first (a NoSuchUpload there means the
 * bucket lifecycle already reaped the parts) and the row is then marked
 * ABORTED.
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

  const parsed = abortUploadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonError(400, "upload_id is required");
  }

  const row = await prisma.uploadSession.findFirst({
    where: { id: parsed.data.upload_id, organization },
  });
  if (!row) {
    return jsonError(404, `Upload session "${parsed.data.upload_id}" not found`);
  }
  if (row.userId !== contextData.user.sub) {
    return jsonError(403, "This upload session belongs to another user");
  }
  if (row.status !== "PENDING") {
    return Response.json({ status: row.status.toLowerCase() } satisfies AbortUploadResponse);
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

    if (row.s3UploadId) {
      try {
        await access.s3Client.send(
          new AbortMultipartUploadCommand({
            Bucket: connection.bucketName,
            Key: buildObjectKey(connection.prefix, row.objectPath),
            UploadId: row.s3UploadId,
          }),
        );
      } catch (error) {
        // The bucket lifecycle may have reaped the upload before this abort —
        // the parts are gone either way, so the row still moves to ABORTED.
        if (!isS3ErrorName(error, "NoSuchUpload")) throw error;
      }
    }

    const updated = await prisma.uploadSession.updateMany({
      where: { id: row.id, status: "PENDING" },
      data: { status: "ABORTED" },
    });
    if (updated.count === 0) {
      const winner = await prisma.uploadSession.findFirst({ where: { id: row.id } });
      return Response.json({
        status: (winner?.status ?? "aborted").toLowerCase(),
      } satisfies AbortUploadResponse);
    }

    console.info(`${label} aborted multipart upload "${row.id}"`);
    return Response.json({ status: "aborted" } satisfies AbortUploadResponse);
  } catch (error) {
    if (error instanceof UploadAuthorizationError) {
      return jsonError(error.status, error.message);
    }
    console.error(`${label} abort failed:`, error);
    return jsonError(502, "The storage provider rejected the multipart upload abort.");
  }
};

function buildObjectKey(connectionPrefix: string | null, objectPath: string): string {
  const segments = objectPath.split("/");
  const hasTrailingSlash = objectPath.endsWith("/");
  const urlPathClean = segments.filter((s) => s !== "" && s !== ".").join("/");
  const urlPath = hasTrailingSlash && urlPathClean ? `${urlPathClean}/` : urlPathClean;
  const normalizedConnPrefix = (connectionPrefix ?? "").replace(/^\/+|\/+$/g, "");
  return normalizedConnPrefix ? `${normalizedConnPrefix}/${urlPath}` : urlPath;
}
