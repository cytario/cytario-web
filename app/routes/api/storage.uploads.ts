import { CreateMultipartUploadCommand, ListPartsCommand } from "@aws-sdk/client-s3";
import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";

import { authContext, authMiddleware } from "~/.server/auth/authMiddleware";
import { prisma } from "~/.server/db/prisma";
import { jsonError } from "~/.server/httpResponse";
import { createLabel } from "~/.server/logging";
import {
  UploadPartCountError,
  planUploadParts,
  presignUploadPartUrl,
  resolveUploadS3Access,
} from "~/.server/storage/presignUpload";
import {
  UploadAuthorizationError,
  resolveWritableUploadConnection,
} from "~/.server/storage/uploadAuthorization";
import { sweepStaleUploadSessions } from "~/.server/storage/uploadCleanup";
import { ConnectionPrefixError, resolveConnectionPrefix } from "~/utils/pathUtils";

const label = createLabel("uploads", "cyan");

export const middleware = [authMiddleware];

const beginUploadSchema = z.object({
  connectionId: z.string().min(1),
  objectPath: z.string().min(1).max(1024),
  contentType: z.string().min(1).max(255),
  size: z.number().int().positive(),
});

interface BeginUploadResponse {
  upload_id: string;
  urls: string[];
  uploaded_parts?: number[];
  resumable?: boolean;
}

/**
 * Begin (or resume) a browser-direct multipart upload. The browser never
 * holds credentials — it receives per-part presigned PUT URLs minted with the
 * session's cached STS credentials and completes through this endpoint.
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
        userId: contextData.user.sub,
        connectionId,
        objectPath: prefixResolution.urlPath,
        status: "PENDING",
      },
      orderBy: { createdAt: "desc" },
    });

    let s3UploadId = existing?.s3UploadId ?? null;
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

    const urls: string[] = [];
    for (let partNumber = 1; partNumber <= row.partCount; partNumber += 1) {
      urls.push(
        await presignUploadPartUrl(
          access.s3Client,
          connection.bucketName,
          objectKey,
          row.s3UploadId!,
          partNumber,
        ),
      );
    }

    const body: BeginUploadResponse = { upload_id: row.id, urls };

    if (existing) {
      const listed = await access.s3Client.send(
        new ListPartsCommand({
          Bucket: connection.bucketName,
          Key: objectKey,
          UploadId: row.s3UploadId!,
        }),
      );
      body.uploaded_parts =
        listed.Parts?.map((part) => part.PartNumber).filter((n): n is number => n !== undefined) ??
        [];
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
