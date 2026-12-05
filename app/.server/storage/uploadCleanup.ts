import { prisma } from "~/.server/db/prisma";

/** PENDING rows older than this are terminal — S3 has long since reaped them. */
export const STALE_UPLOAD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The sweep stays bounded so a large backlog cannot stall one request. */
const SWEEP_BATCH_LIMIT = 100;

/** The stale-PENDING sweep is rate-limited per org via this module state. */
const SWEEP_MIN_INTERVAL_MS = 5 * 60 * 1000;
const lastSweepAtByOrg = new Map<string, number>();

/** Test-only: resets the module-level sweep rate limit. */
export const __resetUploadSweepRateLimit = (): void => {
  lastSweepAtByOrg.clear();
};

export interface UploadSweepDeps {
  findStalePendingIds: (organization: string, cutoff: Date, limit: number) => Promise<string[]>;
  markFailedByIds: (ids: string[]) => Promise<number>;
  now: () => Date;
}

const defaultDeps: UploadSweepDeps = {
  findStalePendingIds: async (organization, cutoff, limit) => {
    const rows = await prisma.uploadSession.findMany({
      where: { organization, status: "PENDING", createdAt: { lt: cutoff } },
      select: { id: true },
      take: limit,
    });
    return rows.map((row) => row.id);
  },
  markFailedByIds: async (ids) =>
    (
      await prisma.uploadSession.updateMany({
        where: { id: { in: ids }, status: "PENDING" },
        data: { status: "FAILED" },
      })
    ).count,
  now: () => new Date(),
};

/**
 * DB-only bounded sweep: flips the request org's ancient PENDING upload rows
 * to FAILED. Never touches S3 — the bucket's lifecycle rules reap the
 * abandoned upload parts. Returns the number of rows swept, and 0 when the
 * per-org rate limit suppresses the run.
 */
export async function sweepStaleUploadSessions(
  organization: string,
  deps: UploadSweepDeps = defaultDeps,
): Promise<number> {
  const current = deps.now().getTime();
  if (current - (lastSweepAtByOrg.get(organization) ?? 0) < SWEEP_MIN_INTERVAL_MS) return 0;
  lastSweepAtByOrg.set(organization, current);

  const ids = await deps.findStalePendingIds(
    organization,
    new Date(current - STALE_UPLOAD_AFTER_MS),
    SWEEP_BATCH_LIMIT,
  );
  if (ids.length === 0) return 0;
  return deps.markFailedByIds(ids);
}
