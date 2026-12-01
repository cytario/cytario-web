import { beforeEach, describe, expect, test, vi } from "vitest";

import type { Image, Loader } from "../../core/ome.tif.types";
import {
  getChannelStatsFingerprint,
  readCachedChannelStats,
  writeCachedChannelStats,
} from "../channelStatsCache";

const idb = vi.hoisted(() => ({ entries: new Map<string, unknown>(), failReads: false }));

vi.mock("idb-keyval", () => ({
  createStore: () => "store",
  get: async (key: string) => {
    if (idb.failReads) throw new Error("IndexedDB unavailable");
    return idb.entries.get(key);
  },
  update: async (key: string, updater: (value: unknown) => unknown) => {
    idb.entries.set(key, updater(idb.entries.get(key)));
  },
}));

const image = (channelNames: string[], sizeX = 512) =>
  ({
    Pixels: {
      Type: "Uint16",
      SizeX: sizeX,
      SizeY: 512,
      SizeC: channelNames.length,
      Channels: channelNames.map((name, i) => ({ ID: `Channel:${i}`, Name: name })),
    },
  }) as unknown as Image;

const loader = (shapes: number[][]) =>
  shapes.map((shape) => ({ shape, dtype: "Uint16" })) as unknown as Loader;

const stats = (value: number) => ({
  domain: [0, value] as [number, number],
  contrastLimits: [0, value] as [number, number],
  histogram: [value],
});

describe("getChannelStatsFingerprint", () => {
  const baseLoader = loader([
    [1, 2, 1, 512, 512],
    [1, 2, 1, 256, 256],
  ]);

  test("is stable for the same image and loader output", () => {
    expect(getChannelStatsFingerprint(image(["DAPI", "FITC"]), baseLoader)).toBe(
      getChannelStatsFingerprint(image(["DAPI", "FITC"]), baseLoader),
    );
  });

  test("changes when the channel set, image size or pyramid levels change", () => {
    const base = getChannelStatsFingerprint(image(["DAPI", "FITC"]), baseLoader);
    expect(getChannelStatsFingerprint(image(["DAPI", "Cy5"]), baseLoader)).not.toBe(base);
    expect(getChannelStatsFingerprint(image(["DAPI", "FITC"], 1024), baseLoader)).not.toBe(base);
    expect(
      getChannelStatsFingerprint(image(["DAPI", "FITC"]), loader([[1, 2, 1, 512, 512]])),
    ).not.toBe(base);
  });
});

describe("channel stats cache", () => {
  beforeEach(() => {
    idb.entries.clear();
    idb.failReads = false;
  });

  test("returns stats written under the same fingerprint", async () => {
    await writeCachedChannelStats("image-1", "fp-a", "DAPI", stats(10));
    await writeCachedChannelStats("image-1", "fp-a", "FITC", stats(20));

    expect(await readCachedChannelStats("image-1", "fp-a")).toEqual({
      DAPI: stats(10),
      FITC: stats(20),
    });
  });

  test("ignores stats written under another fingerprint", async () => {
    await writeCachedChannelStats("image-1", "fp-a", "DAPI", stats(10));

    expect(await readCachedChannelStats("image-1", "fp-b")).toEqual({});
  });

  test("a write under a new fingerprint discards the old stats", async () => {
    await writeCachedChannelStats("image-1", "fp-a", "DAPI", stats(10));
    await writeCachedChannelStats("image-1", "fp-b", "FITC", stats(20));

    expect(await readCachedChannelStats("image-1", "fp-b")).toEqual({ FITC: stats(20) });
  });

  test("an unavailable IndexedDB reads as an empty cache", async () => {
    idb.failReads = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await readCachedChannelStats("image-1", "fp-a")).toEqual({});
  });
});
