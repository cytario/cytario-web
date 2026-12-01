import { createStore, get, update, type UseStore } from "idb-keyval";

import type { Image, Loader } from "../core/ome.tif.types";
import type { ByteDomain } from "../types";

export interface ChannelStats {
  domain: ByteDomain;
  contrastLimits: ByteDomain;
  histogram: number[];
}

interface CachedChannelStats {
  fingerprint: string;
  stats: Record<string, ChannelStats>;
}

let statsStore: UseStore | null = null;
const getStatsStore = (): UseStore => {
  statsStore ??= createStore("cytario-channel-stats", "stats");
  return statsStore;
};

/** Identifies the pixels channel stats are computed from and the code that
 *  computed them; any change invalidates every cached stat for the image. */
export const getChannelStatsFingerprint = (metadata: Image, loader: Loader): string =>
  JSON.stringify({
    build: __BUILD_ID__,
    channels: metadata.Pixels.Channels.map((channel, index) => channel.Name ?? index),
    size: [metadata.Pixels.SizeX, metadata.Pixels.SizeY, metadata.Pixels.SizeC],
    type: metadata.Pixels.Type,
    levels: loader.map((level) => [level.shape, level.dtype]),
  });

export const readCachedChannelStats = async (
  imageId: string,
  fingerprint: string,
): Promise<Record<string, ChannelStats>> => {
  try {
    const cached = await get<CachedChannelStats>(imageId, getStatsStore());
    return cached?.fingerprint === fingerprint ? cached.stats : {};
  } catch (error) {
    console.warn("[channelStats] cache read failed:", error);
    return {};
  }
};

export const writeCachedChannelStats = async (
  imageId: string,
  fingerprint: string,
  channelId: string,
  stats: ChannelStats,
): Promise<void> => {
  try {
    await update<CachedChannelStats>(
      imageId,
      (cached) => ({
        fingerprint,
        stats: {
          ...(cached?.fingerprint === fingerprint ? cached.stats : {}),
          [channelId]: stats,
        },
      }),
      getStatsStore(),
    );
  } catch (error) {
    console.warn("[channelStats] cache write failed:", error);
  }
};
