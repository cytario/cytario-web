import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  bucketCatalogCache,
  findBucketByName,
  getBucketCatalog,
  getBucketCatalogForService,
} from "../bucketCatalog.server";
import { cytarioConfig } from "~/config";

vi.mock("~/config", () => ({
  cytarioConfig: {
    providers: {
      source: "portal",
      portalInternalUrl: "http://portal.internal:4000",
      lookupSecret: "s3cr3t",
      connectionsApiSecret: "conn-secret",
      catalogFailureBackoffMs: 5_000,
    },
  },
}));

const providers = cytarioConfig.providers as {
  connectionsApiSecret?: string;
};

const CATALOG = {
  buckets: [
    {
      id: "bucket-1",
      providerConnectionId: "pc-1",
      bucketName: "lab-data",
      region: "eu-central-1",
      kmsKeyArn: null,
    },
  ],
};

const BACKOFF_MS = 5_000;

beforeEach(() => {
  vi.useFakeTimers();
  providers.connectionsApiSecret = "conn-secret";
  bucketCatalogCache.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("getBucketCatalog (portal build)", () => {
  test("a token-bearing lookup sends the bearer, a service lookup the connections secret", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(CATALOG),
    });
    vi.stubGlobal("fetch", fetchMock);

    await getBucketCatalog("acme", "user-token");
    expect(fetchMock.mock.calls[0][1].headers["Authorization"]).toBe("Bearer user-token");
    expect(fetchMock.mock.calls[0][1].headers["X-Connections-API-Secret"]).toBeUndefined();

    await getBucketCatalogForService("acme");
    const [, serviceInit] = fetchMock.mock.calls[1];
    expect(serviceInit.headers["X-Providers-Lookup-Secret"]).toBe("s3cr3t");
    expect(serviceInit.headers["X-Connections-API-Secret"]).toBe("conn-secret");
    expect(serviceInit.headers["Authorization"]).toBeUndefined();
  });

  test("a token-less in-flight 401 is never handed to a token-bearing caller", async () => {
    const pending: Array<(response: unknown) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const service = getBucketCatalogForService("acme");
    const user = getBucketCatalog("acme", "user-token");
    expect(pending).toHaveLength(2);

    pending[0]({ ok: false, status: 401 });
    await expect(service).rejects.toThrow(/unavailable/i);

    pending[1]({ ok: true, json: () => Promise.resolve(CATALOG) });
    const userCatalog = await user;
    expect(userCatalog.buckets).toHaveLength(1);
  });

  test("a user-token 401 is never memoized; a service-auth 401 is (fails fast)", async () => {
    const serviceFetch = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal("fetch", serviceFetch);

    await expect(getBucketCatalogForService("acme")).rejects.toThrow(/unavailable/i);
    await expect(getBucketCatalogForService("acme")).rejects.toThrow(/unavailable/i);
    expect(serviceFetch).toHaveBeenCalledTimes(1);

    const userFetch = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal("fetch", userFetch);
    await expect(getBucketCatalog("acme", "user-token")).rejects.toThrow(/unavailable/i);
    await expect(getBucketCatalog("acme", "user-token")).rejects.toThrow(/unavailable/i);
    expect(userFetch).toHaveBeenCalledTimes(2);
  });

  test("a token-less user-mode failure is not handed to the service mode and vice versa", async () => {
    const serviceFetch = vi.fn().mockRejectedValueOnce(new Error("ECONNREFUSED"));
    vi.stubGlobal("fetch", serviceFetch);

    await expect(getBucketCatalogForService("acme")).rejects.toThrow(/unavailable/i);
    expect(serviceFetch).toHaveBeenCalledTimes(1);

    const userFetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(CATALOG) });
    vi.stubGlobal("fetch", userFetch);
    const catalog = await getBucketCatalog("acme", "user-token");
    expect(catalog.buckets).toHaveLength(1);
  });

  test("throws a clear error when the connections secret is unset for a token-less lookup", async () => {
    providers.connectionsApiSecret = undefined;
    await expect(getBucketCatalogForService("acme")).rejects.toThrow(/CONNECTIONS_API_SECRET/);
  });

  test("an empty user token never reaches the service path (no secret header, no service fetch)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(CATALOG),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBucketCatalog("acme", "")).rejects.toThrow(/user token/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a failure fast-fails within the backoff window without another round-trip", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBucketCatalog("acme", "user-token")).rejects.toThrow(/unavailable/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(getBucketCatalog("acme", "user-token")).rejects.toThrow(/unavailable/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BACKOFF_MS);
    await expect(getBucketCatalog("acme", "user-token")).rejects.toThrow(/unavailable/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("degrades to a clear error on a non-OK response and on a fetch throw", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503 }));
    await expect(getBucketCatalog("acme", "user-token")).rejects.toThrow(/unavailable/i);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    await expect(getBucketCatalog("acme", "user-token")).rejects.toThrow(/unavailable/i);
  });
});

describe("findBucketByName", () => {
  test("locates a bucket by provider connection and name", () => {
    expect(findBucketByName(CATALOG, "pc-1", "lab-data")?.id).toBe("bucket-1");
    expect(findBucketByName(CATALOG, "pc-1", "other")).toBeUndefined();
    expect(findBucketByName(CATALOG, "pc-2", "lab-data")).toBeUndefined();
  });
});
