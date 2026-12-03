import {
  RangeCachePartition,
  clearUserPartitions,
  partitionName,
  purgeForeignPartitions,
  type CacheDependencies,
} from "~/utils/rangeCache";

const URL = "https://bucket.s3.eu-central-1.amazonaws.com/slide.ome.tif";
const ETAG_1 = JSON.stringify("etag-1");

// In-memory idb-keyval: the partition persists metadata through these
// functions, and happy-dom has no indexedDB.
vi.mock("idb-keyval", () => {
  const stores = new Map<string, Map<string, unknown>>();
  const name = (store?: { __name?: string }) => store?.__name ?? "default";
  return {
    createStore: (storeName: string) => ({ __name: storeName }),
    get: async (key: string, store?: { __name?: string }) => stores.get(name(store))?.get(key),
    set: async (key: string, value: unknown, store?: { __name?: string }) => {
      const map = stores.get(name(store)) ?? new Map();
      map.set(key, value);
      stores.set(name(store), map);
    },
    del: async (key: string, store?: { __name?: string }) => {
      stores.get(name(store))?.delete(key);
    },
    entries: async (store?: { __name?: string }) => [
      ...(stores.get(name(store)) ?? new Map()).entries(),
    ],
    setMany: async (pairs: [string, unknown][], store?: { __name?: string }) => {
      const map = stores.get(name(store)) ?? new Map();
      for (const [key, value] of pairs) map.set(key, value);
      stores.set(name(store), map);
    },
    clear: async (store?: { __name?: string }) => {
      stores.delete(name(store));
    },
  };
});

const bytes = (length: number, fill = 0): ArrayBuffer => {
  const buffer = new ArrayBuffer(length);
  new Uint8Array(buffer).fill(fill);
  return buffer;
};

/** Cache Storage stand-in — only the contract the partition depends on. */
function makeMemoryStorage() {
  const caches = new Map<string, Map<string, ArrayBuffer>>();
  const cacheKey = (keyOrRequest: string | { url: string }) =>
    typeof keyOrRequest === "string" ? keyOrRequest : keyOrRequest.url;
  const dependencies: CacheDependencies = {
    openCache: async (cacheName) => {
      const cache = caches.get(cacheName) ?? new Map();
      caches.set(cacheName, cache);
      return {
        match: async (key: string) => {
          const body = cache.get(cacheKey(key));
          return body === undefined ? undefined : { arrayBuffer: async () => body };
        },
        put: async (key: string, response: { arrayBuffer(): Promise<ArrayBuffer> }) => {
          cache.set(cacheKey(key), await response.arrayBuffer());
        },
        delete: async (key: string | { url: string }) => cache.delete(cacheKey(key)),
        keys: async () => [...cache.keys()].map((key) => ({ url: key })) as unknown as Request[],
      } as unknown as Cache;
    },
    listCaches: async () => [...caches.keys()],
    removeCache: async (cacheName) => caches.delete(cacheName),
    estimate: async () => undefined,
  };
  return { caches, dependencies };
}

let scopeCounter = 0;
const nextScope = () => ({
  userId: `user-${(scopeCounter += 1)}`,
  organization: "org-1",
});

describe("RangeCachePartition", () => {
  test("20 concurrent writes are all readable", async () => {
    const storage = makeMemoryStorage();
    const cache = new RangeCachePartition(nextScope(), storage.dependencies);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        cache.write(URL, ETAG_1, index * 10, index * 10 + 9, bytes(10, index)),
      ),
    );

    for (let index = 0; index < 20; index += 1) {
      const read = await cache.read(URL, ETAG_1, index * 10, index * 10 + 9);
      expect(read).toBeDefined();
      expect(new Uint8Array(read!)[0]).toBe(index);
    }
  });

  test("entries written by one partition instance survive a second instance of the same scope", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const firstLoad = new RangeCachePartition(scope, storage.dependencies);
    await firstLoad.write(URL, ETAG_1, 0, 9, bytes(10, 1));
    await firstLoad.flush();

    const secondLoad = new RangeCachePartition(scope, storage.dependencies);
    await secondLoad.write(URL, ETAG_1, 10, 19, bytes(10, 2));
    await secondLoad.flush();

    const thirdLoad = new RangeCachePartition(scope, storage.dependencies);
    expect(await thirdLoad.read(URL, ETAG_1, 0, 9)).toBeDefined();
    expect(await thirdLoad.read(URL, ETAG_1, 10, 19)).toBeDefined();
  });

  test("evicts by lastUsed, not by write order, and deletes evicted bodies", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const storage = makeMemoryStorage();
      const scope = nextScope();
      const cache = new RangeCachePartition(scope, storage.dependencies, 20);
      vi.setSystemTime(10_000);
      await cache.write(URL, ETAG_1, 0, 7, bytes(8, 1));
      vi.setSystemTime(20_000);
      await cache.write(URL, ETAG_1, 8, 15, bytes(8, 2));
      // Touch the oldest entry so the second-written one is the LRU victim.
      vi.setSystemTime(30_000);
      await cache.read(URL, ETAG_1, 0, 7);
      vi.setSystemTime(40_000);
      await cache.write(URL, ETAG_1, 16, 23, bytes(8, 3));

      expect(await cache.read(URL, ETAG_1, 0, 7)).toBeDefined();
      expect(await cache.read(URL, ETAG_1, 8, 15)).toBeUndefined();
      expect(await cache.read(URL, ETAG_1, 16, 23)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("reads resolve before the load-time sweep removes orphan bodies", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const partition = new RangeCachePartition(scope, storage.dependencies);
    await partition.write(URL, ETAG_1, 0, 7, bytes(8, 1));
    await partition.flush();

    // Simulate drift: a body with no index entry, an index entry with no body.
    const name = partitionName(scope.userId, scope.organization);
    const store = storage.caches.get(name)!;
    store.set(`${URL}?etag=${encodeURIComponent(ETAG_1)}&range=100-107`, bytes(8, 9));

    const reloaded = new RangeCachePartition(scope, storage.dependencies);
    // The first read resolves immediately — the sweep runs in idle time, and
    // reads go through the in-memory index either way.
    const readable = await reloaded.read(URL, ETAG_1, 0, 7);
    expect(readable).toBeDefined();

    // The orphan is swept afterwards, in small idle-time batches.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const bodies = storage.caches.get(name)!;
    const orphan = [...bodies.keys()].find((key) => key.includes("range=100-107"));
    expect(orphan).toBeUndefined();
  });

  test("object records keep the ETag and size across sessions", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const first = new RangeCachePartition(scope, storage.dependencies);
    await first.setEtag(URL, ETAG_1, 1234);
    await first.flush();

    const second = new RangeCachePartition(scope, storage.dependencies);
    expect(await second.getEtag(URL)).toBe(ETAG_1);
    expect(await second.getObjectSize(URL)).toBe(1234);
  });

  test("a changed ETag drops the previous ETag's entries", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const partition = new RangeCachePartition(scope, storage.dependencies);
    await partition.setEtag(URL, ETAG_1);
    await partition.write(URL, ETAG_1, 0, 7, bytes(8, 1));
    await partition.setEtag(URL, JSON.stringify("etag-2"));
    await partition.flush();

    expect(await partition.read(URL, ETAG_1, 0, 7)).toBeUndefined();
    expect(await partition.getEtag(URL)).toBe(JSON.stringify("etag-2"));
  });

  test("index operations stay flat as the partition grows", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const cache = new RangeCachePartition(scope, storage.dependencies, 2 ** 40, 500_000);

    const timeRound = async (count: number): Promise<number> => {
      const started = performance.now();
      for (let index = 0; index < count; index += 1) {
        await cache.write(URL, ETAG_1, index * 10, index * 10 + 9, bytes(10, index % 251));
        const read = await cache.read(URL, ETAG_1, index * 10, index * 10 + 9);
        expect(read).toBeDefined();
      }
      return performance.now() - started;
    };

    // Seed, then compare a write+read round late in a small partition with
    // the same round in a 10x partition: the ratio is the flatness signal.
    await timeRound(5_000);
    const small = await timeRound(1_000);
    await timeRound(45_000);
    const large = await timeRound(1_000);

    expect(large / small).toBeLessThan(2);
  });

  test("the entry cap evicts the oldest entries and the index never exceeds it", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const cache = new RangeCachePartition(scope, storage.dependencies, 2 ** 40, 50);
    for (let index = 0; index < 80; index += 1) {
      await cache.write(URL, ETAG_1, index * 10, index * 10 + 9, bytes(10, index % 251));
    }

    const store = storage.caches.get(partitionName(scope.userId, scope.organization))!;
    expect(store.size).toBeLessThanOrEqual(50);
    // The oldest entries were evicted; the newest survive.
    expect(await cache.read(URL, ETAG_1, 0, 9)).toBeUndefined();
    expect(await cache.read(URL, ETAG_1, 790, 799)).toBeDefined();
  });

  test("an entry older than the max age is gone after a reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const storage = makeMemoryStorage();
      const scope = nextScope();
      const partition = new RangeCachePartition(scope, storage.dependencies);
      const written = 10_000_000_000;
      vi.setSystemTime(written);
      await partition.write(URL, ETAG_1, 0, 7, bytes(8, 1));
      await partition.flush();

      // Eight days later, a fresh instance (a reload) drops the entry.
      vi.setSystemTime(written + 8 * 24 * 60 * 60 * 1000);
      const reloaded = new RangeCachePartition(scope, storage.dependencies);
      expect(await reloaded.read(URL, ETAG_1, 0, 7)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a reload preserves lastUsed order: the entry read most recently evicts last", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const storage = makeMemoryStorage();
      const scope = nextScope();
      const partition = new RangeCachePartition(scope, storage.dependencies);

      // One entry written early, one later; the EARLY one is read again at a
      // time past the persist throttle, so its persisted lastUsed is newer.
      const base = 10_000_000_000;
      vi.setSystemTime(base);
      await partition.write(URL, ETAG_1, 0, 7, bytes(8, 1));
      vi.setSystemTime(base + 500_000);
      await partition.write(URL, ETAG_1, 8, 15, bytes(8, 2));
      vi.setSystemTime(base + 500_000 + 120_000);
      expect(await partition.read(URL, ETAG_1, 0, 7)).toBeDefined();
      await partition.flush();

      // A reload with an entry cap of one: the stale-written entry (8-15,
      // lastUsed at +500k) must be evicted before the freshly-read one
      // (0-7, lastUsed at +620k) — proving the reloaded Map's insertion
      // order follows persisted lastUsed, not key order. The cap enforces
      // on the next write.
      const reloaded = new RangeCachePartition(scope, storage.dependencies, 2 ** 40, 2);
      expect(await reloaded.read(URL, ETAG_1, 0, 7)).toBeDefined();
      // The write forces the cap: the reloaded index evicts from its
      // front, which must be 8-15 (older lastUsed), not 0-7.
      await reloaded.write(URL, ETAG_1, 16, 23, bytes(8, 3));
      expect(await reloaded.read(URL, ETAG_1, 0, 7)).toBeDefined();
      expect(await reloaded.read(URL, ETAG_1, 8, 15)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("partition clearing", () => {
  test("clearUserPartitions drops only the named user's partitions", async () => {
    const storage = makeMemoryStorage();
    for (const name of ["cytario-image-cache:user-1:org-a", "cytario-image-cache:user-2:org-a"]) {
      await storage.dependencies.openCache(name);
    }

    await clearUserPartitions("user-1", storage.dependencies);

    expect(await storage.dependencies.listCaches()).toEqual(["cytario-image-cache:user-2:org-a"]);
  });

  test("purgeForeignPartitions drops every partition that is not the current user's", async () => {
    const storage = makeMemoryStorage();
    for (const name of [
      "cytario-image-cache:user-1:org-a",
      "cytario-image-cache:user-2:org-a",
      "cytario-image-cache:user-2:org-b",
    ]) {
      await storage.dependencies.openCache(name);
    }

    await purgeForeignPartitions("user-1", storage.dependencies);

    expect(await storage.dependencies.listCaches()).toEqual(["cytario-image-cache:user-1:org-a"]);
  });
});
