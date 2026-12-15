import type { LoaderFunctionArgs } from "react-router";

import { authContext, authMiddleware } from "~/.server/auth/authMiddleware";
import { prisma } from "~/.server/db/prisma";
import { jsonError } from "~/.server/httpResponse";
import { createLabel } from "~/.server/logging";
import { presignUploadPartUrl, resolveUploadS3Access } from "~/.server/storage/presignUpload";
import {
  UploadAuthorizationError,
  resolveWritableUploadConnection,
} from "~/.server/storage/uploadAuthorization";
import { leaseUploadSession } from "~/.server/storage/uploadLease";
import { ConnectionPrefixError, resolveConnectionPrefix } from "~/utils/pathUtils";

const label = createLabel("uploads", "cyan");

export const middleware = [authMiddleware];

/** Presigned-URL pages are bounded so one response stays small. */
const MAX_URL_PAGE_SIZE = 100;

interface PartUrlsResponse {
  urls: { part_number: number; url: string }[];
}

/**
 * One page of presigned UploadPart PUT URLs for the browser to execute
 * directly. Begin hands out no URLs at all — the client asks per page while
 * a transfer is active, so a 10,000-part file never materializes a 16 MB
 * begin response (or a multi-second synchronous signing stall) and a resume
 * only mints the parts it actually still needs.
 */
export const loader = async (args: LoaderFunctionArgs): Promise<Response> => {
  const contextData = args.context.get(authContext);
  const organization = contextData.requestOrganization;
  if (!organization) {
    return jsonError(403, "Active organization required");
  }

  const uploadId = args.params.uploadId;
  if (!uploadId) {
    return jsonError(400, "An upload id is required");
  }

  const url = new URL(args.request.url);
  const from = Number.parseInt(url.searchParams.get("from") ?? "1", 10);
  const count = Number.parseInt(url.searchParams.get("count") ?? String(MAX_URL_PAGE_SIZE), 10);
  if (!Number.isInteger(from) || from < 1) {
    return jsonError(400, "The from parameter must be a positive part number");
  }
  if (!Number.isInteger(count) || count < 1 || count > MAX_URL_PAGE_SIZE) {
    return jsonError(400, `The count parameter must be between 1 and ${MAX_URL_PAGE_SIZE}`);
  }

  try {
    const row = await prisma.uploadSession.findFirst({
      where: { id: uploadId, organization },
    });
    if (!row) {
      return jsonError(404, `Upload session "${uploadId}" not found`);
    }
    if (row.userId !== contextData.user.sub) {
      return jsonError(403, "This upload session belongs to another user");
    }
    if (row.status !== "PENDING") {
      return jsonError(409, `Upload session "${uploadId}" is ${row.status.toLowerCase()}`);
    }
    if (!row.s3UploadId) {
      return jsonError(409, "Upload session has no storage upload to address");
    }
    if (from + count - 1 > row.partCount) {
      return jsonError(400, "The requested part range exceeds the upload's part count");
    }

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
    const urls = await Promise.all(
      Array.from({ length: count }, (_, index) => {
        const partNumber = from + index;
        return presignUploadPartUrl(
          access.s3Client,
          connection.bucketName,
          objectKey,
          row.s3UploadId!,
          partNumber,
          access.maxPresignSeconds,
        ).then((url) => ({ part_number: partNumber, url }));
      }),
    );

    // The transfer stays owned while it is actively minting URLs.
    await leaseUploadSession(prisma, row.id, organization, new Date());

    return Response.json({ urls } satisfies PartUrlsResponse);
  } catch (error) {
    if (error instanceof UploadAuthorizationError) {
      return jsonError(error.status, error.message);
    }
    if (error instanceof ConnectionPrefixError) {
      return jsonError(400, error.message);
    }
    console.error(`${label} part-url mint failed:`, error);
    return jsonError(502, "The storage provider rejected the part-URL request.");
  }
};
