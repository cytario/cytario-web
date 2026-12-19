import { selectBundle, createWorker, AsyncDuckDB } from "@duckdb/duckdb-wasm";
import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  __resetDuckDbHandlesForTests,
  createDatabase,
  releaseDatabase,
  warmDuckDbEngine,
} from "../createDatabase";
import { getLocalDuckDbBundles } from "../duckdbBundles";
import mock from "~/utils/__tests__/__mocks__";

vi.mock("@duckdb/duckdb-wasm", () => ({
  selectBundle: vi.fn(),
  createWorker: vi.fn(),
  AsyncDuckDB: vi.fn(),
  ConsoleLogger: vi.fn(),
}));

vi.mock("../duckdbBundles", () => ({
  getLocalDuckDbBundles: vi.fn(),
}));

vi.mock("../../s3Provider", () => ({
  shouldUseSSL: vi.fn(() => true),
  getEndpointHostname: vi.fn(() => "s3.amazonaws.com"),
}));

describe("warmDuckDbEngine", () => {
  const credentials = mock.credentials();
  let created: number;
  let failNextBoot: boolean;
  let query: ReturnType<typeof vi.fn>;
  let closes: ReturnType<typeof vi.fn>[];
  let terminations: ReturnType<typeof vi.fn>[];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    __resetDuckDbHandlesForTests();
    created = 0;
    failNextBoot = false;
    query = vi.fn().mockResolvedValue({});
    closes = [];
    terminations = [];

    vi.mocked(getLocalDuckDbBundles).mockReturnValue({} as never);
    vi.mocked(selectBundle).mockResolvedValue({
      mainWorker: "worker.js",
      mainModule: "module.wasm",
      pthreadWorker: "pthread.js",
    } as never);
    vi.mocked(createWorker).mockImplementation(async () => ({}) as never);
    vi.mocked(AsyncDuckDB).mockImplementation(function (this: Record<string, unknown>) {
      created += 1;
      this.instantiate = vi.fn(async () => {
        if (failNextBoot) {
          failNextBoot = false;
          throw new Error("boot failed");
        }
      });
      this.open = vi.fn().mockResolvedValue(undefined);
      const close = vi.fn();
      const terminate = vi.fn();
      closes.push(close);
      terminations.push(terminate);
      this.connect = vi.fn().mockResolvedValue({ query, close });
      this.terminate = terminate;
    } as never);
  });

  test("boots the engine once and hands it to the first SQL caller", async () => {
    await warmDuckDbEngine();
    expect(created).toBe(1);

    await createDatabase("warm-reuse", credentials, undefined);
    releaseDatabase("warm-reuse");

    // The warm already paid the boot; the caller must not boot a second engine.
    expect(created).toBe(1);
  });

  test("a warm nobody takes is torn down after its TTL", async () => {
    vi.useFakeTimers();
    try {
      await warmDuckDbEngine();
      expect(closes[0]).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(closes[0]).toHaveBeenCalledTimes(1);
      expect(terminations[0]).toHaveBeenCalledTimes(1);

      // The next SQL caller boots cold rather than resurrecting a dead worker.
      await createDatabase("warm-expired", credentials, undefined);
      releaseDatabase("warm-expired");
      expect(created).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a warm taken before its TTL is not torn down", async () => {
    vi.useFakeTimers();
    try {
      await warmDuckDbEngine();
      await createDatabase("warm-taken", credentials, undefined);

      await vi.advanceTimersByTimeAsync(60_000);

      // The primer handed the engine over; the LRU now owns it, not the timer.
      expect(closes[0]).not.toHaveBeenCalled();
      expect(terminations[0]).not.toHaveBeenCalled();
      releaseDatabase("warm-taken");
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not boot when an engine is already live", async () => {
    await createDatabase("warm-live", credentials, undefined);
    expect(created).toBe(1);

    await warmDuckDbEngine();

    expect(created).toBe(1);
  });

  test("shares one boot across overlapping warms", async () => {
    await Promise.all([warmDuckDbEngine(), warmDuckDbEngine(), warmDuckDbEngine()]);

    expect(created).toBe(1);
  });

  test("a failed warm falls back to a fresh boot for the next SQL caller", async () => {
    failNextBoot = true;

    await warmDuckDbEngine();
    await expect(createDatabase("warm-fallback", credentials, undefined)).resolves.toBeDefined();

    expect(created).toBe(2);
    releaseDatabase("warm-fallback");
  });

  test("does not install the spatial extension unless asked", async () => {
    await warmDuckDbEngine();

    expect(query).not.toHaveBeenCalledWith("INSTALL spatial;");
    expect(query).not.toHaveBeenCalledWith("LOAD spatial;");
  });

  test("installs the spatial extension when asked", async () => {
    await warmDuckDbEngine(true);

    expect(query).toHaveBeenCalledWith("INSTALL spatial;");
    expect(query).toHaveBeenCalledWith("LOAD spatial;");
  });

  test("a later spatial warm reuses the engine a plain warm already booted", async () => {
    await warmDuckDbEngine();
    await warmDuckDbEngine(true);

    expect(created).toBe(1);
    expect(query).toHaveBeenCalledWith("LOAD spatial;");
  });
});
