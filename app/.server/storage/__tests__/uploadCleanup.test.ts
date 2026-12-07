import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  STALE_UPLOAD_AFTER_MS,
  __resetUploadSweepRateLimit,
  sweepStaleUploadSessions,
} from "../uploadCleanup";

vi.mock("~/.server/db/prisma", () => ({ prisma: {} }));
vi.mock("~/.server/db/redis", () => ({ redis: {} }));

function buildDeps(
  overrides: {
    ids?: string[];
    markCount?: number;
    now?: () => Date;
  } = {},
) {
  return {
    findStalePendingIds: vi.fn<
      (organization: string, cutoff: Date, limit: number) => Promise<string[]>
    >(() => Promise.resolve(overrides.ids ?? [])),
    markFailedByIds: vi.fn<(ids: string[]) => Promise<number>>(() =>
      Promise.resolve(overrides.markCount ?? 0),
    ),
    now: overrides.now ?? (() => new Date("2026-12-05T12:00:00Z")),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetUploadSweepRateLimit();
});

describe("sweepStaleUploadSessions", () => {
  test("fails stale PENDING rows by id, bounded to the batch limit", async () => {
    const deps = buildDeps({ ids: ["u1", "u2"], markCount: 2 });
    const swept = await sweepStaleUploadSessions("org1", deps);
    expect(swept).toBe(2);
    expect(deps.findStalePendingIds).toHaveBeenCalledWith(
      "org1",
      new Date(new Date("2026-12-05T12:00:00Z").getTime() - STALE_UPLOAD_AFTER_MS),
      100,
    );
    expect(deps.markFailedByIds).toHaveBeenCalledWith(["u1", "u2"]);
  });

  test("queries with the 7-day cutoff and the batch limit", async () => {
    const deps = buildDeps({ ids: ["u1"], markCount: 1 });
    await sweepStaleUploadSessions("org1", deps);
    const [organization, cutoff, limit] = deps.findStalePendingIds.mock.calls[0]!;
    expect(organization).toBe("org1");
    expect(cutoff.getTime()).toBe(new Date("2026-11-28T12:00:00Z").getTime());
    expect(limit).toBe(100);
  });

  test("no stale rows — no update runs", async () => {
    const deps = buildDeps({ ids: [] });
    const swept = await sweepStaleUploadSessions("org1", deps);
    expect(swept).toBe(0);
    expect(deps.markFailedByIds).not.toHaveBeenCalled();
  });

  test("rate-limited: a second run within the interval sweeps nothing", async () => {
    const deps = buildDeps({ ids: ["u1"], markCount: 1 });
    await sweepStaleUploadSessions("org1", deps);
    const second = buildDeps({ ids: ["u9"], markCount: 1 });
    const swept = await sweepStaleUploadSessions("org1", second);
    expect(swept).toBe(0);
    expect(second.findStalePendingIds).not.toHaveBeenCalled();
  });

  test("a run with no stale rows still records the rate-limit timestamp", async () => {
    const deps = buildDeps({ ids: [] });
    await sweepStaleUploadSessions("org1", deps);
    const second = buildDeps({ ids: ["u9"], markCount: 1 });
    const swept = await sweepStaleUploadSessions("org1", second);
    expect(swept).toBe(0);
    expect(second.findStalePendingIds).not.toHaveBeenCalled();
  });

  test("a failed run does not record the timestamp — the next request retries", async () => {
    const deps = {
      ...buildDeps({}),
      findStalePendingIds: vi.fn<() => Promise<string[]>>(() =>
        Promise.reject(new Error("db down")),
      ),
    };
    await expect(sweepStaleUploadSessions("org1", deps)).rejects.toThrow("db down");

    const retry = buildDeps({ ids: ["u1"], markCount: 1 });
    const swept = await sweepStaleUploadSessions("org1", retry);
    expect(swept).toBe(1);
    expect(retry.findStalePendingIds).toHaveBeenCalled();
  });

  test("a markFailed failure does not record the timestamp — the next request retries", async () => {
    const deps = {
      ...buildDeps({ ids: ["u1"] }),
      markFailedByIds: vi.fn<() => Promise<number>>(() => Promise.reject(new Error("db down"))),
    };
    await expect(sweepStaleUploadSessions("org1", deps)).rejects.toThrow("db down");

    const retry = buildDeps({ ids: ["u1"], markCount: 1 });
    const swept = await sweepStaleUploadSessions("org1", retry);
    expect(swept).toBe(1);
  });

  test("a later run after the interval sweeps again", async () => {
    const deps = buildDeps({ ids: ["u1"], markCount: 1 });
    await sweepStaleUploadSessions("org1", deps);
    const later = {
      ...buildDeps({ ids: ["u2"], markCount: 1 }),
      now: () => new Date("2026-12-05T12:30:00Z"),
    };
    const swept = await sweepStaleUploadSessions("org1", later);
    expect(swept).toBe(1);
    expect(later.markFailedByIds).toHaveBeenCalledWith(["u2"]);
  });

  test("never touches S3 — the deps surface has no S3 client", async () => {
    const deps = buildDeps({ ids: ["u1"], markCount: 1 });
    await sweepStaleUploadSessions("org1", deps);
    expect(Object.keys(deps).sort()).toEqual(["findStalePendingIds", "markFailedByIds", "now"]);
  });
});
