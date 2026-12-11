import { prisma } from "~/.server/db/prisma";

/** PENDING rows older than this are terminal — S3 has long since reaped them. */
export const STALE_UPLOAD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The sweep stays bounded so a large backlog cannot stall one request. */
const SWEEP_BATCH_LIMIT = 100;

/** The stale-PENDING sweep is rate-limited per org via this module state. */
const SWEEP_MIN_INTERVAL_MS = 5 * 60 * 1000;
const lastSweepAtByOrg = new Map<string, number>();

/** Upper bound on tracked orgs so the module map cannot grow without limit. */
const SWEEP_RATE_LIMIT_ORGS = 1000;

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

/** Records the per-org rate-limit timestamp, capping the tracked-org map. */
const recordSweepTimestamp = (organization: string, timestamp: number): void => {
  if (lastSweepAtByOrg.size >= SWEEP_RATE_LIMIT_ORGS) lastSweepAtByOrg.clear();
  lastSweepAtByOrg.set(organization, timestamp);
};

/**
 * DB-only bounded sweep: flips the request org's ancient PENDING upload rows
 * to FAILED. Never touches S3 — the bucket's lifecycle rules reap the
 * abandoned upload parts. Returns the number of rows swept, and 0 when the
 * per-org rate limit suppresses the run. The rate-limit timestamp is written
 * only after the run succeeds — a failed sweep retries on the next request.
 */
export async function sweepStaleUploadSessions(
  organization: string,
  deps: UploadSweepDeps = defaultDeps,
): Promise<number> {
  const current = deps.now().getTime();
  if (current - (lastSweepAtByOrg.get(organization) ?? 0) < SWEEP_MIN_INTERVAL_MS) return 0;

  const ids = await deps.findStalePendingIds(
    organization,
    new Date(current - STALE_UPLOAD_AFTER_MS),
    SWEEP_BATCH_LIMIT,
  );
  if (ids.length === 0) {
    recordSweepTimestamp(organization, current);
    return 0;
  }
  const swept = await deps.markFailedByIds(ids);
  recordSweepTimestamp(organization, current);
  return swept;
}
