import type { PrismaClient, UploadSession } from "~/.generated/client";

/**
 * How long one accepted begin owns the PENDING row for its (user, connection,
 * path). Every part-URL page mint extends the lease, so an actively
 * transferring client keeps ownership; a client that crashed or closed its
 * tab lets the lease lapse and the next begin may adopt the row.
 *
 * The lease must comfortably cover the presign window so URLs never outlive
 * ownership, but stay short enough that a dead client's lock releases while
 * the user still cares.
 */
export const UPLOAD_LEASE_MS = 15 * 60 * 1000;

/**
 * Whether this begin may adopt the PENDING row: always for a fresh start
 * (no row), and for an existing row only once its previous lease has lapsed.
 * A live lease means another client is actively transferring into the same
 * upload — sharing it could interleave two payloads' parts into one object.
 */
export function adoptOrRejectPendingLease(row: UploadSession | null, now: Date): boolean {
  if (!row) return true;
  return row.leaseUntil === null || row.leaseUntil.getTime() <= now.getTime();
}

/**
 * Parks (or extends) the lease on a PENDING row this request just adopted.
 * The guarded updateMany keeps a raced-in terminal transition terminal —
 * an abort or complete that landed between the findFirst and here wins.
 */
export async function leaseUploadSession(
  prisma: PrismaClient,
  id: string,
  organization: string,
  now: Date,
): Promise<void> {
  await prisma.uploadSession.updateMany({
    where: { id, organization, status: "PENDING" },
    data: { leaseUntil: new Date(now.getTime() + UPLOAD_LEASE_MS) },
  });
}
