import { createStore, del, entries, get, set, setMany, type UseStore } from "idb-keyval";

/**
 * Byte-range cache in front of signed S3 reads. The browser HTTP cache is
 * unusable here: Chromium discards a file's whole sparse-cache entry when a
 * range transaction is cancelled before its response headers arrive (per-tile
 * aborts do this constantly), and Firefox never serves repeated 206s at all.
 * The HTTP cache stays as a fallback via `response-cache-control`.
 *
 * Index operations are O(1): the LRU index is a `Map` whose insertion order
 * is the eviction order (a hit re-inserts to move to the end), a running
 * byte total avoids summing, and eviction only runs while the partition is
 * over its byte or entry budget. Entry records are persisted one IndexedDB
 * record per entry, so no operation ever clones or rewrites the whole index.
 */

export const IMAGE_CACHE_PREFIX = "cytario-image-cache";

/** One cache per (user, org) partition — the tenant boundary for cached bytes. */
export const partitionName = (userId: string, organization: string): string =>
  `${IMAGE_CACHE_PREFIX}:${userId}:${organization}`;

/** Cache Storage budget per user/org partition, kept under the browser quota. */
const PARTITION_BYTE_BUDGET = 2 ** 30;

/** At most this fraction of the origin's storage quota may be image bytes. */
const QUOTA_FRACTION = 0.5;

/** Max age of an entry before it is dropped on read. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Hard entry cap per partition. A slide's tiles are ~100 KB when they are
 * large and a few hundred bytes when they are tiny; unbounded, the byte
 * budget alone would admit millions of entries and the in-memory index
 * with them.
 */
const DEFAULT_MAX_ENTRIES = 100_000;

const OBJECTS_PERSIST_DEBOUNCE_MS = 500;

const SWEEP_BATCH = 500;

const warnOnce = (() => {
  const warned = new Set<string>();
  return (scope: string, error: unknown) => {
    if (warned.has(scope)) return;
    warned.add(scope);
    console.warn(`[rangeCache] ${scope} failed:`, error);
  };
})();

interface LruEntry {
  byteLength: number;
  lastUsed: number;
}

interface ObjectRecord {
  etag: string;
  size: number | null;
}

/**
 * Bodies live in one Cache Storage cache per partition, stored as synthetic
 * 200s under a made-up key (Cache.put rejects 206 responses). The key embeds
 * the ETag so a changed object never matches: `<url>?etag=<etag>&range=a-b`.
 * No SigV4 material is ever stored — keys carry the plain object URL.
 */
/**
 * The key is the canonical URL form: Cache Storage's sweep returns Request
 * URLs normalized (`new URL(key).href`), and a non-canonical origin (an
 * uppercase custom endpoint host, a default port) would otherwise differ
 * from the stored key and be deleted by every sweep without ever caching.
 */
export const rangeKey = (url: string, etag: string, start: number, end: number): string =>
  `${new URL(url).href}?etag=${encodeURIComponent(etag)}&range=${start}-${end}`;

/** Everything this module needs from the platform, injectable for tests. */
export interface CacheDependencies {
  openCache: (name: string) => Promise<Cache>;
  listCaches: () => Promise<string[]>;
  removeCache: (name: string) => Promise<boolean>;
  estimate: () => Promise<{ usage?: number; quota?: number } | undefined>;
}

// A module-level singleton: the shared-instance bookkeeping compares
// dependency identity, so a fresh object per default-argument evaluation
// would defeat it.
const browserDependenciesInstance: CacheDependencies | null =
  typeof caches === "undefined"
    ? null
    : {
        openCache: (name) => caches.open(name),
        listCaches: () => caches.keys(),
        removeCache: (name) => caches.delete(name),
        estimate: async () => navigator.storage?.estimate?.(),
      };

const browserDependencies = (): CacheDependencies | null => browserDependenciesInstance;

const objectStores = new Map<string, UseStore>();
const entryStores = new Map<string, UseStore>();

// One IndexedDB DATABASE per record kind per partition: idb-keyval's
// createStore opens the DB without a version, so a second store in the same
// DB name never gets its onupgradeneeded — the transaction would throw
// NoSuchObjectStore and every record would silently fail to persist.
const objectsStoreOf = (partition: string): UseStore => {
  let store = objectStores.get(partition);
  if (!store) {
    store = createStore(`${partition}#objects`, "records");
    objectStores.set(partition, store);
  }
  return store;
};

const entriesStoreOf = (partition: string): UseStore => {
  let store = entryStores.get(partition);
  if (!store) {
    store = createStore(`${partition}#entries`, "records");
    entryStores.set(partition, store);
  }
  return store;
};

const forgetStores = (partition: string): void => {
  objectStores.delete(partition);
  entryStores.delete(partition);
};

/**
 * Deletes a partition's Cache Storage cache AND its two IndexedDB databases —
 * `clear()` alone would leave empty databases behind, their names still
 * carrying the user's id and organization. `deleteDatabase` resolves once
 * the page's open connections close (at the unload a logout or /login clear
 * precedes); a blocked call logs and moves on — the databases are then
 * empty, and the next session's clear deletes them.
 */
const dropPartition = async (name: string, dependencies: CacheDependencies): Promise<void> => {
  await Promise.all([
    dependencies.removeCache(name),
    deleteDatabase(`${name}#objects`),
    deleteDatabase(`${name}#entries`),
  ]);
  forgetStores(name);
};

const deleteDatabase = (name: string): Promise<void> =>
  new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve();
      return;
    }
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => {
      warnOnce("database delete", request.error);
      resolve();
    };
    request.onblocked = () => {
      warnOnce("database delete", new Error(`deletion of ${name} blocked by an open connection`));
      resolve();
    };
  });

/**
 * The per-(user, org) view over persistent state: the Cache Storage handle,
 * the per-object ETag/size records, and the LRU index. Shared across loads —
 * a viewer, a directory of previews, and a released-and-reloaded image must
 * all see the same index or entries written by one load are lost by the next.
 */
export class RangeCachePartition {
  /** Insertion order is the LRU order: a hit re-inserts at the end. */
  private readonly lru = new Map<string, LruEntry>();
  private totalBytes = 0;
  private objects: Record<string, ObjectRecord> | null = null;
  private loading: Promise<void> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private swept = false;
  private byteBudget: number;
  private budgetResolved = false;

  constructor(
    private readonly scope: { userId: string; organization: string },
    private readonly dependencies: CacheDependencies | null = browserDependencies(),
    byteBudget = PARTITION_BYTE_BUDGET,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
  ) {
    this.byteBudget = byteBudget;
  }

  private get partition(): string {
    return partitionName(this.scope.userId, this.scope.organization);
  }

  private async load(): Promise<void> {
    if (this.objects) return;
    if (!this.dependencies) {
      this.objects = {};
      return;
    }
    this.loading ??= this.initialize().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  private async initialize(): Promise<void> {
    let entryRecordsReadFailed = false;
    const [objects, entryRecords, cache] = await Promise.all([
      get<Record<string, ObjectRecord>>("objects", objectsStoreOf(this.partition)).catch(
        (error) => {
          warnOnce("object records read", error);
          return undefined;
        },
      ),
      entries<string, LruEntry>(entriesStoreOf(this.partition)).catch((error) => {
        warnOnce("entry records read", error);
        entryRecordsReadFailed = true;
        return [] as [string, LruEntry][];
      }),
      this.openCache(),
    ]);
    this.objects = objects ?? {};
    const now = Date.now();
    // Entries past MAX_AGE_MS are dropped here, not merely on read: an
    // entry the user never touches again must still expire. The survivors
    // are inserted in lastUsed order so the Map's insertion order IS the
    // eviction order across reloads (records come back in key order, which
    // would otherwise make eviction alphabetical).
    const store = entriesStoreOf(this.partition);
    const live: [string, LruEntry][] = [];
    for (const [key, entry] of entryRecords) {
      if (now - entry.lastUsed >= MAX_AGE_MS) {
        void del(key, store).catch(() => undefined);
        cache?.delete(key).catch(() => undefined);
        continue;
      }
      live.push([key, entry]);
      this.totalBytes += entry.byteLength;
    }
    live.sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
    for (const [key, entry] of live) {
      this.lru.set(key, entry);
    }
    // An unread index must not arm the sweep: every body would look like an
    // orphan. The cache then simply misses until records are readable again.
    if (cache && !entryRecordsReadFailed) this.scheduleSweep(cache);
  }

  /**
   * Removes bodies that have no index entry. Reads never wait on this: they
   * go through the in-memory index, and an orphan body is never matched. A
   * body put whose index update is still in flight is re-checked against the
   * live index before deletion, so the sweep cannot race a concurrent write
   * into deleting it (worst case, one lost entry — the cache is best-effort).
   */
  private scheduleSweep(cache: Cache): void {
    if (this.swept) return;
    this.swept = true;
    const idle = (callback: () => void) =>
      typeof requestIdleCallback === "function"
        ? requestIdleCallback(() => callback())
        : setTimeout(callback, 0);
    idle(() => {
      void (async () => {
        const bodies = await cache.keys().catch(() => [] as Request[]);
        for (let index = 0; index < bodies.length; index += SWEEP_BATCH) {
          const batch = bodies.slice(index, index + SWEEP_BATCH);
          const doomed = batch.map((request) => request.url).filter((url) => !this.lru.has(url));
          if (doomed.length === 0) continue;
          await Promise.all(doomed.map((url) => cache.delete(url).catch(() => undefined)));
        }
      })();
    });
  }

  /**
   * The byte budget, computed once per instance: the fixed partition budget
   * capped by a fraction of the browser's storage estimate.
   */
  private async resolveBudget(): Promise<number> {
    if (this.budgetResolved) return this.byteBudget;
    this.budgetResolved = true;
    if (!this.dependencies) return this.byteBudget;
    const estimate = await this.dependencies.estimate().catch(() => undefined);
    if (estimate?.quota !== undefined) {
      this.byteBudget = Math.min(this.byteBudget, Math.floor(estimate.quota * QUOTA_FRACTION));
    }
    return this.byteBudget;
  }

  /** The last-known ETag for an object URL; undefined on a first-ever open. */
  async getEtag(url: string): Promise<string | undefined> {
    await this.load();
    return this.objects?.[url]?.etag;
  }

  /** The last-known size for an object URL under its current ETag. */
  async getObjectSize(url: string): Promise<number | null | undefined> {
    await this.load();
    return this.objects?.[url]?.size;
  }

  /**
   * Records an object's current ETag (and, when known, its size), dropping
   * any entries keyed to a previous one so a changed object never serves
   * cached ranges. Runs once per object ETag change, not per tile.
   */
  async setEtag(url: string, etag: string, size?: number): Promise<void> {
    await this.load();
    const objects = this.objects;
    const cache = await this.openCache();
    if (!objects || !cache) return;
    const known = objects[url];
    if (known?.etag === etag) {
      if (size !== undefined && known.size === null) {
        objects[url] = { etag, size };
        this.persistObjects();
      }
      return;
    }
    await this.purgeEtag(cache, url, known?.etag);
    objects[url] = { etag, size: size ?? null };
    this.persistObjects();
  }

  async read(
    url: string,
    etag: string,
    start: number,
    end: number,
  ): Promise<ArrayBuffer | undefined> {
    await this.load();
    const cache = await this.openCache();
    if (!cache) return undefined;
    const key = rangeKey(url, etag, start, end);
    const entry = this.lru.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.lastUsed > MAX_AGE_MS) {
      this.dropEntry(cache, key, entry);
      return undefined;
    }
    try {
      const response = await cache.match(key);
      if (!response) {
        // The body was evicted underneath the index entry.
        this.lru.delete(key);
        this.totalBytes -= entry.byteLength;
        void del(key, entriesStoreOf(this.partition)).catch(() => undefined);
        return undefined;
      }
      entry.lastUsed = Date.now();
      this.lru.delete(key);
      this.lru.set(key, entry);
      // lastUsed must survive a reload or the 7-day expiry never fires:
      // persist the bump, throttled so a hot tile is not rewritten per hit.
      this.persistLastUsed(key, entry);
      return await response.arrayBuffer();
    } catch (error) {
      warnOnce("body read", error);
      return undefined;
    }
  }

  /**
   * At most one lastUsed record write per entry per interval, and the writes
   * are batched: a warm open of a thousand tiles must not open a thousand
   * separate IndexedDB transactions while tiles render — the changed keys
   * flush in one setMany transaction every few seconds.
   */
  private static readonly LAST_USED_PERSIST_MS = 60_000;
  private static readonly LAST_USED_FLUSH_MS = 2_000;
  private readonly lastUsedWrittenAt = new Map<string, number>();
  private dirtyEntries = new Map<string, LruEntry>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  private persistLastUsed(key: string, entry: LruEntry): void {
    const lastWrite = this.lastUsedWrittenAt.get(key) ?? 0;
    const now = entry.lastUsed;
    if (now - lastWrite < RangeCachePartition.LAST_USED_PERSIST_MS) return;
    this.lastUsedWrittenAt.set(key, now);
    this.dirtyEntries.set(key, entry);
    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      const dirty = [...this.dirtyEntries];
      this.dirtyEntries = new Map();
      void setMany(dirty, entriesStoreOf(this.partition)).catch((error) =>
        warnOnce("entry record write", error),
      );
    }, RangeCachePartition.LAST_USED_FLUSH_MS);
  }

  async write(
    url: string,
    etag: string,
    start: number,
    end: number,
    data: ArrayBuffer,
  ): Promise<void> {
    await this.load();
    const cache = await this.openCache();
    if (!cache) return;
    const key = rangeKey(url, etag, start, end);
    const budget = await this.resolveBudget();

    try {
      await cache.put(key, new Response(data));
    } catch (error) {
      warnOnce("body write", error);
      return;
    }

    const now = Date.now();
    const previous = this.lru.get(key);
    if (previous) this.totalBytes -= previous.byteLength;
    this.lru.delete(key);
    const entry = { byteLength: data.byteLength, lastUsed: now };
    this.lru.set(key, entry);
    this.totalBytes += entry.byteLength;
    await set(key, entry, entriesStoreOf(this.partition)).catch((error) =>
      warnOnce("entry record write", error),
    );
    this.evict(cache, budget);
  }

  /**
   * Drops least-recently-used entries until the partition fits its byte and
   * entry budgets. Each entry is evicted at most once per session, so the
   * amortized cost per write is O(1). The storage deletions trail the index
   * update: a crash in between leaves an orphan body, which the next load's
   * sweep removes.
   */
  private evict(cache: Cache, budget: number): void {
    const store = entriesStoreOf(this.partition);
    while (this.lru.size > this.maxEntries || this.totalBytes > budget) {
      const oldest = this.lru.keys().next();
      if (oldest.done) break;
      const key = oldest.value;
      const entry = this.lru.get(key)!;
      this.lru.delete(key);
      this.totalBytes -= entry.byteLength;
      void cache.delete(key).catch(() => undefined);
      void del(key, store).catch(() => undefined);
    }
  }

  private dropEntry(cache: Cache, key: string, entry: LruEntry): void {
    this.lru.delete(key);
    this.totalBytes -= entry.byteLength;
    void cache.delete(key).catch(() => undefined);
    void del(key, entriesStoreOf(this.partition)).catch(() => undefined);
  }

  /** Drops this partition entirely — identity boundaries only. */
  async drop(): Promise<void> {
    clearTimeout(this.persistTimer);
    clearTimeout(this.flushTimer);
    this.objects = null;
    this.lru.clear();
    this.totalBytes = 0;
    this.openedCache = undefined;
    sharedInstances.delete(this.partition);
    if (!this.dependencies) return;
    await dropPartition(this.partition, this.dependencies);
  }

  // The opened handle is memoized: caches.open resolves quickly after the
  // first call, but a promise per read/write is pure overhead on the tile
  // path. A failed open retries on the next call.
  private openedCache: Cache | null | undefined;

  private async openCache(): Promise<Cache | null> {
    if (!this.dependencies) return null;
    if (this.openedCache !== undefined) return this.openedCache;
    try {
      this.openedCache = await this.dependencies.openCache(this.partition);
    } catch (error) {
      warnOnce("cache open", error);
      return null;
    }
    return this.openedCache;
  }

  private async purgeEtag(
    cache: Cache,
    url: string,
    previousEtag: string | undefined,
  ): Promise<void> {
    if (previousEtag === undefined) return;
    // Keys are built from the canonical URL form; a raw-url prefix would
    // never match a non-canonical origin's entries.
    const marker = `${new URL(url).href}?etag=${encodeURIComponent(previousEtag)}&`;
    const store = entriesStoreOf(this.partition);
    for (const key of [...this.lru.keys()]) {
      if (!key.startsWith(marker)) continue;
      const entry = this.lru.get(key)!;
      this.lru.delete(key);
      this.totalBytes -= entry.byteLength;
      await cache.delete(key).catch(() => undefined);
      await del(key, store).catch(() => undefined);
    }
  }

  private persistObjects(): void {
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      if (!this.objects) return;
      set("objects", this.objects, objectsStoreOf(this.partition)).catch((error) =>
        warnOnce("object records write", error),
      );
    }, OBJECTS_PERSIST_DEBOUNCE_MS);
  }

  /** Flushes a pending object-records write immediately (used by tests). */
  async flush(): Promise<void> {
    clearTimeout(this.persistTimer);
    if (!this.objects) return;
    await set("objects", this.objects, objectsStoreOf(this.partition)).catch((error) =>
      warnOnce("object records write", error),
    );
  }
}

/**
 * One partition instance per (user, org), shared by every load. A per-load
 * instance would race its own metadata copy against every other load's on
 * the same IndexedDB record, and the last debounced write would win.
 */
const sharedInstances = new Map<string, RangeCachePartition>();

/** The shared partition for a scope; test code constructs its own. */
export const rangeCachePartition = (
  scope: { userId: string; organization: string },
  dependencies: CacheDependencies | null = browserDependencies(),
): RangeCachePartition => {
  const name = partitionName(scope.userId, scope.organization);
  let instance = sharedInstances.get(name);
  if (!instance || instanceDependencies.get(name) !== dependencies) {
    instance = new RangeCachePartition(scope, dependencies);
    sharedInstances.set(name, instance);
    instanceDependencies.set(name, dependencies);
  }
  return instance;
};

const instanceDependencies = new Map<string, CacheDependencies | null>();

/** Deletes every image-cache partition belonging to `userId`. */
export const clearUserPartitions = async (
  userId: string,
  dependencies: CacheDependencies | null = browserDependencies(),
): Promise<void> => {
  const mine = new RegExp(`^${escapeRegExp(IMAGE_CACHE_PREFIX)}:${escapeRegExp(userId)}:`);
  await clearPartitions(dependencies, (name) => mine.test(name));
};

/** Deletes every image-cache partition, whatever user owns it. */
export const clearAllPartitions = async (
  dependencies: CacheDependencies | null = browserDependencies(),
): Promise<void> => {
  await clearPartitions(dependencies, (name) => name.startsWith(IMAGE_CACHE_PREFIX));
};

/**
 * Deletes every image-cache partition NOT belonging to `userId`
 * (expired-session leftovers).
 */
export const purgeForeignPartitions = async (
  userId: string,
  dependencies: CacheDependencies | null = browserDependencies(),
): Promise<void> => {
  const ownPrefix = `${IMAGE_CACHE_PREFIX}:${userId}:`;
  await clearPartitions(
    dependencies,
    (name) => name.startsWith(IMAGE_CACHE_PREFIX) && !name.startsWith(ownPrefix),
  );
};

async function clearPartitions(
  dependencies: CacheDependencies | null,
  matches: (name: string) => boolean,
): Promise<void> {
  if (!dependencies) return;
  const names = (await dependencies.listCaches()).filter(matches);
  for (const name of names) {
    sharedInstances.delete(name);
    instanceDependencies.delete(name);
    await dropPartition(name, dependencies).catch((error) => warnOnce("partition drop", error));
  }
  // An IndexedDB pair can outlive its Cache Storage cache (a partial drop,
  // a browser that evicted Cache Storage only). enumerate-databases is not
  // universal, so this is best-effort: where the API exists, orphaned
  // databases named after matching partitions are deleted too.
  const databases =
    typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function"
      ? await indexedDB.databases().catch(() => [] as { name?: string }[])
      : [];
  const partitionNames = new Set(names);
  for (const database of databases) {
    const databaseName = database.name ?? "";
    const separator = databaseName.lastIndexOf("#");
    if (separator === -1) continue;
    const partition = databaseName.slice(0, separator);
    if (!partitionNames.has(partition) && matches(partition)) {
      await deleteDatabase(databaseName).catch(() => undefined);
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
