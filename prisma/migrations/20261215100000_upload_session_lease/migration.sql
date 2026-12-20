-- Lease-guard for an in-progress upload session: the begin endpoint parks a
-- short-lived lease on the PENDING row so a second concurrent begin for the
-- same (user, connection, path) cannot share one storage upload id. A lease
-- expires, so a crashed client never locks the path permanently.

ALTER TABLE "UploadSession" ADD COLUMN "leaseUntil" TIMESTAMP(3);
