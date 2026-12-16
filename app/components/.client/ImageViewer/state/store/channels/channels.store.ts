import type { ToastData } from "@cytario/design";
import { castDraft } from "immer";

import {
  type ChannelStats,
  getChannelStatsFingerprint,
  readCachedChannelStats,
  writeCachedChannelStats,
} from "./channelStatsCache";
import { getInitialChannelsState } from "./getInitialChannelsState";
import { getSelectionStats } from "../../../utils/getSelectionStats";
import type { Loader } from "../core/ome.tif.types";
import { resolveChannelsState } from "../selectors";
import {
  BRIGHTFIELD_GROUP_ID,
  ByteDomain,
  ChannelsState,
  ChannelsStateColumns,
  createDefaultLayersStateEntry,
  detectBrightfieldGroup,
  LayersStateEntry,
  RGB,
  RGBA,
  Selection,
  ViewerSlice,
  ViewerStore,
} from "../types";

export interface ChannelsSlice {
  selectedChannelId: keyof ChannelsState | null;
  channels: ChannelsState;
  channelIds: string[];

  setSelectedChannelId: (selectedChannelId: keyof ChannelsState | null) => void;
  initChannelStats: (key: string) => Promise<boolean>;
  initChannelsState: () => void;
  addChannelsState: () => void;
  setContrastLimits: (contrastLimits: ByteDomain) => void;
  resetContrastLimits: () => void;
  setChannelVisibility: (key: keyof ChannelsStateColumns, isVisible: boolean) => void;
  setChannelColor: (key: keyof ChannelsState, color: RGBA) => void;
  setChannelsOpacity: (opacity: number) => void;
}

function describeStatsError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const compression = /compression method identifier:\s*(\d+)/.exec(message);
  if (compression) {
    return `Cannot decode this image: TIFF compression ${compression[1]} is not supported.`;
  }
  // geotiff's block cache reports a failed read as a bare "Request failed"
  // whose aggregate entries are all undefined — the cause is dropped.
  if (message === "Request failed") {
    return "Cannot compute channel statistics: the image data could not be read.";
  }
  return `Cannot compute channel statistics: ${message}`;
}

/** Channel state: channel data, contrast, visibility, color, opacity, stats. */
export const createChannelsSlice: ViewerSlice<ChannelsSlice> = (set, get, api) => {
  const getShowToast = (): ((toast: Omit<ToastData, "id">) => void) | undefined =>
    (api as unknown as { __showToast?: typeof getShowToast }).__showToast;

  let statsFingerprint: string | null = null;
  let cachedStats: Promise<Record<string, ChannelStats>> = Promise.resolve({});
  const statsInFlight = new Map<string, Promise<boolean>>();

  /** Cached stats for the current fingerprint, else a raster read that is then cached. */
  const loadChannelStats = async (
    key: string,
    selection: Selection,
    loader: Loader,
  ): Promise<ChannelStats> => {
    const fingerprint = statsFingerprint;
    const cached = (await cachedStats)[key];
    if (cached) return cached;
    // Signal-carrying reads take the per-block read path, whose failures name
    // the HTTP status instead of geotiff's causeless "Request failed".
    const stats = await getSelectionStats({
      loader,
      selection,
      signal: new AbortController().signal,
    });
    if (fingerprint && fingerprint === statsFingerprint) {
      void writeCachedChannelStats(get().id, fingerprint, key, stats);
    }
    return stats;
  };

  const requestChannelStats = async (key: string): Promise<boolean> => {
    const state = get();
    if (!state.loader) return false;
    const channel = state.channels[key];
    if (!channel || channel.isInitialized) return false;

    set(
      (viewerStore) => {
        viewerStore.channels[key].isLoading = true;
      },
      false,
      "initChannelStats/request",
    );

    try {
      const { domain, contrastLimits, histogram } = await loadChannelStats(
        key,
        channel.selection,
        state.loader,
      );

      set(
        (viewerStore) => {
          const c = viewerStore.channels[key];
          if (!c) return;
          c.isInitialized = true;
          c.isLoading = false;
          c.domain = castDraft(domain);
          c.histogram = castDraft(histogram);
          c.contrastLimits = castDraft(contrastLimits);
        },
        false,
        "initChannelStats/success",
      );
      return true;
    } catch (error) {
      set(
        (viewerStore) => {
          const c = viewerStore.channels[key];
          if (c) c.isLoading = false;
        },
        false,
        "initChannelStats/error",
      );
      getShowToast()?.({ variant: "error", message: describeStatsError(error) });
      return false;
    }
  };

  const initChannelStats = (key: string): Promise<boolean> => {
    const inFlight = statsInFlight.get(key);
    if (inFlight) return inFlight;
    const request = requestChannelStats(key).finally(() => statsInFlight.delete(key));
    statsInFlight.set(key, request);
    return request;
  };

  /** Stats for every channel visible in any panel; restored presets need them to render. */
  const loadVisibleChannelStats = () => {
    const state = get();
    const visible = new Set<string>();
    for (const presetIndex of new Set(state.imagePanels)) {
      const layerState = state.layersStates[presetIndex];
      if (!layerState) continue;
      for (const id of state.channelIds) {
        if (layerState.channels[id]?.isVisible) visible.add(id);
      }
    }
    for (const id of visible) {
      if (!state.channels[id]?.isInitialized) void initChannelStats(id);
    }
  };

  /** Shows the first channel (or the brightfield RGB group) on each given
   *  preset. Writes the presets directly: setChannelVisibility only targets
   *  the active panel and its action name triggers auto-fork. */
  const enableDefaultChannels = async (
    presetIndices: number[],
    firstChannelKey: string,
  ): Promise<void> => {
    const bfGroup = detectBrightfieldGroup(get().channelIds);
    const keys = bfGroup ? [bfGroup.red, bfGroup.green, bfGroup.blue] : [firstChannelKey];

    const setVisibility = (keysToSet: string[], isVisible: boolean, actionName: string) =>
      set(
        (viewerStore) => {
          for (const presetIndex of presetIndices) {
            const layerState = viewerStore.layersStates[presetIndex];
            if (!layerState) continue;
            for (const key of keysToSet) {
              (layerState.channels[key] ??= {}).isVisible = isVisible;
            }
          }
        },
        false,
        actionName,
      );

    setVisibility(keys, true, "enableDefaultChannels");
    await Promise.all(keys.map((key) => initChannelStats(key)));

    const failed = keys.filter((key) => !get().channels[key]?.isInitialized);
    if (failed.length > 0) {
      setVisibility(failed, false, "enableDefaultChannels/stats/error");
    }
    if (!bfGroup || failed.length > 0) return;

    // Brightfield renders over the full domain, not the percentile contrast.
    set(
      (viewerStore) => {
        for (const key of keys) {
          const channel = viewerStore.channels[key];
          channel.contrastLimits = [...channel.domain] as ByteDomain;
          for (const presetIndex of presetIndices) {
            const layerState = viewerStore.layersStates[presetIndex];
            if (!layerState) continue;
            (layerState.channels[key] ??= {}).contrastLimits = [...channel.domain] as ByteDomain;
          }
        }
      },
      false,
      "enableDefaultChannels/brightfield",
    );
  };

  /** Whether a preset renders an image: at least one of its channels is visible
   *  and present in the derived channel set. */
  const rendersImage = (layerState: LayersStateEntry, state: ViewerStore): boolean => {
    const resolved = resolveChannelsState(state.channels, layerState.channels, state.channelIds);
    return Object.values(resolved ?? {}).some((config) => config.isVisible);
  };

  /** Panel pointers, view adoption and the blank-preset rescue. */
  const wireViews = (firstChannelKey: string) => {
    const postState = get();
    // A shared view is adopted read-only and skipped by the blank-preset rescue
    // below (rewriting it on load would sync to S3 or fork a peer's view), so a
    // shared view with no visible channel would open a blank canvas the user
    // cannot fill. Such a view is not adopted: the next candidate, or a fresh
    // default view, takes the first-visit slot; the empty view stays listed.
    const adoptable = (layerState: LayersStateEntry) =>
      layerState.shared && rendersImage(layerState, postState);
    const ownSharedIdx = postState.layersStates.findIndex(
      (layerState) => layerState.author === postState.currentUserId && adoptable(layerState),
    );
    const ownIdx = postState.layersStates.findIndex(
      (layerState) =>
        layerState.author === postState.currentUserId &&
        (!layerState.shared || adoptable(layerState)),
    );
    const peerSharedIdx =
      ownIdx >= 0 ? -1 : postState.layersStates.findIndex((layerState) => adoptable(layerState));
    set(
      (viewerStore) => {
        let activeImagePanelIndex: number;
        if (ownSharedIdx >= 0) {
          activeImagePanelIndex = ownSharedIdx;
        } else if (ownIdx >= 0) {
          activeImagePanelIndex = ownIdx;
        } else if (peerSharedIdx >= 0) {
          activeImagePanelIndex = peerSharedIdx;
        } else {
          viewerStore.layersStates.push(createDefaultLayersStateEntry(viewerStore.currentUserId));
          activeImagePanelIndex = viewerStore.layersStates.length - 1;
        }
        // Rehydrated panel pointers (e.g. a split view) win over adoption.
        const existing = viewerStore.imagePanels.filter(
          (index) => index >= 0 && index < viewerStore.layersStates.length,
        );
        if (existing.length > 0) {
          viewerStore.imagePanels = existing;
          // Panels exist, so one must be active.
          viewerStore.imagePanelIndex = Math.min(
            Math.max(viewerStore.imagePanelIndex, 0),
            existing.length - 1,
          );
          return;
        }
        viewerStore.imagePanelIndex = 0;
        viewerStore.imagePanels = [activeImagePanelIndex];
      },
      false,
      "initChannelsStateViews",
    );

    const firstPresetIndex = get().imagePanels[0]!;
    if (get().layersStates[firstPresetIndex]?.shared) {
      get().setActivePresetIndex(firstPresetIndex);
    }

    // Shared presets are left alone: rewriting them on load would sync to
    // S3 or fork a peer's view.
    const wired = get();
    const blankPresetIndices = [...new Set(wired.imagePanels)].filter((presetIndex) => {
      const layerState = wired.layersStates[presetIndex];
      if (!layerState || layerState.shared) return false;
      return !rendersImage(layerState, wired);
    });
    if (blankPresetIndices.length === 0) return;

    void enableDefaultChannels(blankPresetIndices, firstChannelKey);
  };

  return {
    selectedChannelId: null,
    channels: {},
    channelIds: [],

    setSelectedChannelId: (selectedChannelId) =>
      set(
        (viewerStore) => {
          viewerStore.selectedChannelId = selectedChannelId;
        },
        false,
        "setSelectedChannelId",
      ),

    initChannelStats,

    initChannelsState: () => {
      const state = get();
      if (!state.metadata || !state.loader?.length) return;

      const { channelsState, channelIds, firstChannelKey } = getInitialChannelsState(
        state.metadata,
        state.loader,
      );

      // An unchanged fingerprint means the derived channels would be identical;
      // keeping them keeps their loaded stats.
      const fingerprint = getChannelStatsFingerprint(state.metadata, state.loader);
      const keepChannels = fingerprint === statsFingerprint && state.channelIds.length > 0;
      if (!keepChannels) {
        statsFingerprint = fingerprint;
        cachedStats = readCachedChannelStats(state.id, fingerprint);
      }

      // Preset settings for channels missing from the new set are left in
      // place: rendering resolves through channelIds, and rewriting presets
      // here would sync the loss to shared views on S3.
      set(
        (viewerStore) => {
          if (!keepChannels) {
            viewerStore.channels = castDraft(channelsState);
            viewerStore.channelIds = channelIds;
          }
          if (!channelIds.includes(viewerStore.selectedChannelId ?? "")) {
            viewerStore.selectedChannelId = firstChannelKey;
          }
        },
        false,
        "initChannelsState",
      );

      // View wiring is first-run state: once per store instance, never on re-derivation.
      if (!state.viewsInitialized) {
        get().setViewsInitialized(true);
        wireViews(firstChannelKey);
      }
      loadVisibleChannelStats();
    },

    addChannelsState: () => {
      const newPresetIndex = get().layersStates.length;

      set(
        (draft) => {
          draft.imagePanels = draft.imagePanels.map((imagePanelIndex, index) => {
            if (index === draft.imagePanelIndex) {
              return newPresetIndex;
            }
            return imagePanelIndex;
          });
          draft.layersStates.push(createDefaultLayersStateEntry(draft.currentUserId));
        },
        false,
        "addChannelsStateNew",
      );

      const firstChannelKey = get().channelIds[0] as keyof ChannelsStateColumns;
      if (firstChannelKey) {
        get().setChannelVisibility(firstChannelKey, true);
      }
    },

    setContrastLimits: (contrastLimits) =>
      set(
        (viewerStore) => {
          const activePresetIndex = viewerStore.imagePanels[viewerStore.imagePanelIndex];
          const layerState = viewerStore.layersStates[activePresetIndex];
          if (!layerState) return;

          if (viewerStore.selectedChannelId === BRIGHTFIELD_GROUP_ID) {
            const group = detectBrightfieldGroup(viewerStore.channelIds);
            if (!group) return;
            for (const key of [group.red, group.green, group.blue]) {
              if (!viewerStore.channels[key]) continue;
              (layerState.channels[key] ??= {}).contrastLimits = contrastLimits;
            }
          } else {
            const key = viewerStore.selectedChannelId as keyof ChannelsStateColumns;
            if (!viewerStore.channels[key]) return;
            (layerState.channels[key] ??= {}).contrastLimits = contrastLimits;
          }
        },
        false,
        "setContrastLimits",
      ),

    resetContrastLimits: () =>
      set(
        (viewerStore) => {
          const activePresetIndex = viewerStore.imagePanels[viewerStore.imagePanelIndex];
          const layerState = viewerStore.layersStates[activePresetIndex];
          if (!layerState) return;

          if (viewerStore.selectedChannelId === BRIGHTFIELD_GROUP_ID) {
            const group = detectBrightfieldGroup(viewerStore.channelIds);
            if (!group) return;
            for (const key of [group.red, group.green, group.blue]) {
              const defaultChannel = viewerStore.channels[key];
              if (!defaultChannel) continue;
              (layerState.channels[key] ??= {}).contrastLimits = [
                ...defaultChannel.contrastLimits,
              ] as ByteDomain;
            }
          } else {
            const key = viewerStore.selectedChannelId as keyof ChannelsStateColumns;
            const defaultChannel = viewerStore.channels[key];
            if (!defaultChannel) return;
            (layerState.channels[key] ??= {}).contrastLimits = [
              ...defaultChannel.contrastLimits,
            ] as ByteDomain;
          }
        },
        false,
        "resetContrastLimits",
      ),

    setChannelVisibility: async (key: keyof ChannelsState, isVisible: boolean) => {
      const state = get();

      if (!state.loader || state.imagePanelIndex < 0) return;

      if (key === BRIGHTFIELD_GROUP_ID) {
        const group = detectBrightfieldGroup(state.channelIds);
        if (!group) return;
        const keys = [group.red, group.green, group.blue];

        const uninitialized = keys.filter((k) => !state.channels[k]?.isInitialized);

        if (uninitialized.length > 0) {
          set(
            (viewerStore) => {
              for (const k of uninitialized) {
                viewerStore.channels[k].isLoading = true;
              }
            },
            false,
            "setBrightfieldVisibility/stats/request",
          );

          try {
            const results = await Promise.all(
              uninitialized.map((k) =>
                loadChannelStats(k, state.channels[k].selection, state.loader!).then((stats) => ({
                  key: k,
                  ...stats,
                })),
              ),
            );

            return set(
              (viewerStore) => {
                const idx = viewerStore.imagePanels[viewerStore.imagePanelIndex];
                const ls = viewerStore.layersStates[idx];
                for (const { key: k, domain, histogram } of results) {
                  const channel = viewerStore.channels[k];
                  channel.isInitialized = true;
                  channel.isLoading = false;
                  channel.domain = castDraft(domain);
                  channel.histogram = castDraft(histogram);

                  (ls.channels[k] ??= {}).contrastLimits = [...domain] as ByteDomain;
                  channel.contrastLimits = [...domain] as ByteDomain;
                }
                for (const k of keys) {
                  (ls.channels[k] ??= {}).isVisible = isVisible;
                }
              },
              false,
              "setBrightfieldVisibility/stats/success",
            );
          } catch {
            return set(
              (viewerStore) => {
                const idx = viewerStore.imagePanels[viewerStore.imagePanelIndex];
                const ls = viewerStore.layersStates[idx];
                for (const k of uninitialized) {
                  viewerStore.channels[k].isLoading = false;
                  (ls.channels[k] ??= {}).isVisible = false;
                }
              },
              false,
              "setBrightfieldVisibility/stats/error",
            );
          }
        }

        return set(
          (viewerStore) => {
            const idx = viewerStore.imagePanels[viewerStore.imagePanelIndex];
            const ls = viewerStore.layersStates[idx];
            for (const k of keys) {
              (ls.channels[k] ??= {}).isVisible = isVisible;
            }
          },
          false,
          "setBrightfieldVisibility",
        );
      }

      const topLevelChannel = state.channels[key];
      if (!topLevelChannel) return;

      if (!topLevelChannel.isInitialized) {
        const ok = await initChannelStats(key as string);
        if (!ok) {
          return set(
            (viewerStore) => {
              const idx = viewerStore.imagePanels[viewerStore.imagePanelIndex];
              (viewerStore.layersStates[idx].channels[key] ??= {}).isVisible = false;
            },
            false,
            "setChannelVisibility/stats/error",
          );
        }

        const loaded = get().channels[key];
        return set(
          (viewerStore) => {
            const idx = viewerStore.imagePanels[viewerStore.imagePanelIndex];
            const lc = (viewerStore.layersStates[idx].channels[key] ??= {});
            lc.contrastLimits = loaded.contrastLimits as ByteDomain;
            lc.isVisible = isVisible;
          },
          false,
          "setChannelVisibility/stats/success",
        );
      }

      set(
        (viewerStore) => {
          const idx = viewerStore.imagePanels[viewerStore.imagePanelIndex];
          (viewerStore.layersStates[idx].channels[key] ??= {}).isVisible = isVisible;
        },
        false,
        "setChannelVisibility",
      );
    },

    setChannelColor: (key, color) =>
      set(
        (viewerStore) => {
          const activePresetIndex = viewerStore.imagePanels[viewerStore.imagePanelIndex];
          const layerState = viewerStore.layersStates[activePresetIndex];
          if (!layerState) return;

          if (!viewerStore.channels[key]) return;
          (layerState.channels[key] ??= {}).color = color.slice(0, 3) as RGB;
        },
        false,
        "setChannelColor",
      ),

    setChannelsOpacity: (channelsOpacity) =>
      set(
        (viewerStore) => {
          const activeImagePanelIndex = viewerStore.imagePanels[viewerStore.imagePanelIndex];
          const layerState = viewerStore.layersStates[activeImagePanelIndex];

          if (layerState) {
            layerState.channelsOpacity = channelsOpacity;
          }
        },
        false,
        "setChannelsOpacity",
      ),
  };
};
