-- A browser-direct multipart upload in progress: one row per (user,
-- connection, object path) while PENDING. The DB-only stale sweep flips
-- ancient PENDING rows to FAILED; S3-side reaping is the bucket lifecycle's
-- job.

CREATE TYPE "UploadSessionStatus" AS ENUM ('PENDING', 'COMPLETED', 'ABORTED', 'FAILED');

CREATE TABLE "UploadSession" (
    "id" TEXT NOT NULL,
    "organization" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "objectPath" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "partCount" INTEGER NOT NULL,
    "s3UploadId" TEXT,
    "versionId" TEXT,
    "status" "UploadSessionStatus" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UploadSession_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "UploadSession_userId_connectionId_objectPath_status_idx" ON "UploadSession"("userId", "connectionId", "objectPath", "status");
CREATE INDEX "UploadSession_organization_connectionId_status_idx" ON "UploadSession"("organization", "connectionId", "status");
CREATE INDEX "UploadSession_organization_status_createdAt_idx" ON "UploadSession"("organization", "status", "createdAt");

ALTER TABLE "UploadSession" ADD CONSTRAINT "UploadSession_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "ConnectionConfig"("id") ON DELETE CASCADE ON UPDATE CASCADE;
