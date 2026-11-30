import type { ToastData } from "@cytario/design";
import { castDraft } from "immer";

import { getInitialChannelsState } from "./getInitialChannelsState";
import { getSelectionStats } from "../../../utils/getSelectionStats";
import {
  BRIGHTFIELD_GROUP_ID,
  ByteDomain,
  ChannelsState,
  ChannelsStateColumns,
  createDefaultLayersStateEntry,
  detectBrightfieldGroup,
  RGB,
  RGBA,
  ViewerSlice,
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
  return `Cannot compute channel statistics: ${message}`;
}

/** Channel state: channel data, contrast, visibility, color, opacity, stats. */
export const createChannelsSlice: ViewerSlice<ChannelsSlice> = (set, get, api) => {
  const getShowToast = (): ((toast: Omit<ToastData, "id">) => void) | undefined =>
    (api as unknown as { __showToast?: typeof getShowToast }).__showToast;

  const initChannelStats = async (key: string): Promise<boolean> => {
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
      const { domain, contrastLimits, histogram } = await getSelectionStats({
        loader: state.loader,
        selection: channel.selection,
      });

      set(
        (viewerStore) => {
          const c = viewerStore.channels[key];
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
          viewerStore.channels[key].isLoading = false;
        },
        false,
        "initChannelStats/error",
      );
      getShowToast()?.({ variant: "error", message: describeStatsError(error) });
      return false;
    }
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

      // The channel set is re-derived from metadata on every load and never
      // persisted, so it cannot go stale. Per-preset settings survive only
      // for channels the new set still has; entries that lose nothing keep
      // their identity so subscribers do not re-render.
      const survivors = new Set(channelIds);
      const pruneLayerChannels = (
        layerState: (typeof state.layersStates)[number],
      ): typeof layerState.channels => {
        const kept: typeof layerState.channels = {};
        for (const [key, config] of Object.entries(layerState.channels)) {
          if (!survivors.has(key)) continue;
          kept[key] = config;
        }
        return kept;
      };
      const prunedLayersStates = state.layersStates.map((layerState) => {
        const pruned = pruneLayerChannels(layerState);
        if (pruned === layerState.channels) return layerState;
        return { ...layerState, channels: pruned };
      });

      set(
        (viewerStore) => {
          viewerStore.layersStates = castDraft(prunedLayersStates);
          viewerStore.channels = castDraft(channelsState);
          viewerStore.channelIds = channelIds;
          // Keep the selection when the channel still exists; clamp to the
          // first channel when it does not.
          if (!channelIds.includes(viewerStore.selectedChannelId ?? "")) {
            viewerStore.selectedChannelId = firstChannelKey;
          }
        },
        false,
        "initChannelsState",
      );

      // View wiring — panel pointers, adoption, the first-channel enable —
      // is first-run state, not derived state: it runs once per store
      // instance. The gate is not persisted, so a rehydrated store always
      // runs it while a same-session re-derivation never does.
      if (state.viewsInitialized) return;
      get().setViewsInitialized(true);

      const postState = get();
      const ownSharedIdx = postState.layersStates.findIndex(
        (layerState) => layerState.shared && layerState.author === postState.currentUserId,
      );
      const ownIdx = postState.layersStates.findIndex(
        (layerState) => layerState.author === postState.currentUserId,
      );
      const peerSharedIdx =
        ownIdx >= 0 ? -1 : postState.layersStates.findIndex((layerState) => layerState.shared);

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
          // A rehydrated store carries panel pointers from the user's last
          // session — a split view must survive the load. Only wire panels
          // when there are none; existing ones stay, clamped to the presets
          // that survived the prune.
          const existing = viewerStore.imagePanels.filter(
            (index) => index >= 0 && index < viewerStore.layersStates.length,
          );
          if (existing.length > 0) {
            viewerStore.imagePanels = existing;
            viewerStore.imagePanelIndex = Math.min(
              viewerStore.imagePanelIndex,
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

      const activeImagePanelIndex = get().imagePanels[0]!;
      const layerState = get().layersStates[activeImagePanelIndex];
      if (layerState?.shared) {
        get().setActivePresetIndex(activeImagePanelIndex);
        return;
      }

      // Enable the first channel only when the adopted view shows nothing —
      // a preset with visible channels keeps exactly what the user left.
      const hasVisibleChannel = Object.values(layerState?.channels ?? {}).some(
        (config) => config?.isVisible,
      );
      if (hasVisibleChannel) return;

      const bfGroup = detectBrightfieldGroup(get().channelIds);
      const initKey = bfGroup ? BRIGHTFIELD_GROUP_ID : firstChannelKey;
      void get().setChannelVisibility(initKey as keyof ChannelsStateColumns, true);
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
                getSelectionStats({
                  loader: state.loader!,
                  selection: state.channels[k].selection,
                }).then((stats) => ({ key: k, ...stats })),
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
