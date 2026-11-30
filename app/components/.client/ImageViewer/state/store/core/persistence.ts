import type { PersistStorage, StorageValue } from "zustand/middleware";

import type { AnnotationClass } from "../annotations/annotations.store";
import { LEGACY_CLASSES_KEY } from "../annotations/annotations.store";
import type { ViewerStore } from "../types";
import { DEFAULT_ANNOTATIONS_OPACITY } from "~/utils/annotationDefaults";
import { createMigrate } from "~/utils/persistMigration";

/** The subset of viewer state persisted to localStorage — the single source of
 *  truth for both the migrate fallback and `createViewerStore`'s `partialize`.
 *  Channel metadata (`channels`, `channelIds`) is deliberately absent: the
 *  loader re-derives it from the image on every open, so persisting it only
 *  froze a stale echo across loader changes (see migration 8). */
type PersistedViewerState = Pick<
  ViewerStore,
  | "currentUserId"
  | "selectedChannelId"
  | "imagePanelIndex"
  | "imagePanels"
  | "layersStates"
  | "viewStateActive"
  | "annotationClasses"
  | "annotationActiveClass"
>;

const VIEWER_FALLBACK_STATE: PersistedViewerState = {
  currentUserId: "",
  selectedChannelId: null,
  imagePanelIndex: -1,
  imagePanels: [],
  layersStates: [],
  viewStateActive: null,
  annotationClasses: {},
  annotationActiveClass: null,
};

export const viewerStoreMigrate = createMigrate<PersistedViewerState>(
  {
    0: (state) => {
      const s = state as Record<string, unknown>;
      return {
        selectedChannelId: null,
        imagePanelIndex: -1,
        imagePanels: [],
        layersStates: [],
        viewStateActive: s?.viewStateActive ?? null,
      };
    },
    // resourceId format changed from provider/bucket/path to connectionName/path;
    // clear persisted overlay keys — they'll be re-added on next use.
    1: (state) => {
      const s = state as PersistedViewerState;
      return {
        ...s,
        layersStates: (s.layersStates ?? []).map((ls) => ({
          ...ls,
          overlays: {},
        })),
      };
    },
    // Annotation opacity + outline toggle are now persisted; backfill defaults for
    // stores saved before this change.
    2: (state) => {
      const s = state as Record<string, unknown> & Partial<PersistedViewerState>;
      return {
        ...s,
        annotationsOpacity:
          (s.annotationsOpacity as number | undefined) ?? DEFAULT_ANNOTATIONS_OPACITY,
        showAnnotationOutline: (s.showAnnotationOutline as boolean | undefined) ?? true,
      } as PersistedViewerState & {
        annotationsOpacity: number;
        showAnnotationOutline: boolean;
      };
    },
    // annotationsOpacity and showAnnotationOutline moved from top-level persisted
    // state into per-preset layersStates entries; migrate the old top-level values
    // into every existing layersStates entry.
    3: (state) => {
      const s = state as Record<string, unknown> & Partial<PersistedViewerState>;
      const oldOpacity =
        (s.annotationsOpacity as number | undefined) ?? DEFAULT_ANNOTATIONS_OPACITY;
      const oldOutline = (s.showAnnotationOutline as boolean | undefined) ?? true;
      const rest = { ...s };
      delete (rest as Record<string, unknown>).annotationsOpacity;
      delete (rest as Record<string, unknown>).showAnnotationOutline;
      return {
        ...rest,
        layersStates: (rest.layersStates ?? []).map((ls) => ({
          ...ls,
          annotationsOpacity: ls.annotationsOpacity ?? oldOpacity,
          showAnnotationOutline: ls.showAnnotationOutline ?? oldOutline,
        })),
      } as PersistedViewerState;
    },
    // Persisted state now carries a top-level currentUserId used to filter layersStates
    // per user; migrate by resetting to the fallback state.
    4: () => VIEWER_FALLBACK_STATE,
    // Overlay entries changed shape: a resource's value used to be the bare
    // marker record; it now carries { markers, config }. Wrap legacy values
    // (config re-derives on next load) and drop unparseable ones.
    5: (state) => {
      const s = state as Record<string, unknown> & Partial<PersistedViewerState>;
      const layersStates = (s.layersStates ?? []).map((ls) => {
        const overlays = ls.overlays ?? {};
        const migrated: Record<string, { markers: unknown; config: null }> = {};
        for (const [resourceId, value] of Object.entries(overlays as Record<string, unknown>)) {
          if (
            value &&
            typeof value === "object" &&
            "markers" in (value as Record<string, unknown>) &&
            (value as { config?: unknown }).config !== undefined
          ) {
            migrated[resourceId] = value as { markers: unknown; config: null };
          } else if (value && typeof value === "object") {
            migrated[resourceId] = { markers: value, config: null };
          }
        }
        return { ...ls, overlays: migrated };
      });
      return { ...s, layersStates } as PersistedViewerState;
    },
    // Class registries are now per annotation set (C-635); wrap a legacy flat
    // array under the legacy key — seedAnnotations adopts it into the user's
    // first annotation set once real set ids are known.
    6: (state) => {
      const s = state as Record<string, unknown> & Partial<PersistedViewerState>;
      const classes = s.annotationClasses as
        AnnotationClass[] | Record<string, AnnotationClass[]> | undefined;
      if (!Array.isArray(classes)) return s as PersistedViewerState;
      return {
        ...s,
        annotationClasses: { [LEGACY_CLASSES_KEY]: classes },
      } as PersistedViewerState;
    },
    // Channel metadata stopped being persisted: the loader re-derives it on
    // every open, and a persisted echo froze the channel set across loader
    // changes. Strip both keys so older snapshots re-derive too.
    7: (state) => {
      const s = state as Record<string, unknown> & Partial<PersistedViewerState>;
      const rest = { ...s };
      delete rest.channels;
      delete rest.channelIds;
      return rest as PersistedViewerState;
    },
  },
  VIEWER_FALLBACK_STATE,
);

export const viewerStorePartialize = (state: ViewerStore): PersistedViewerState => {
  const own = state.layersStates.filter((ls) => ls.author === state.currentUserId);
  // Remap panel → layerState pointers onto the filtered array: a panel
  // pointing at a filtered-out peer view must not survive the write as a
  // dangling index — after rehydrate the channels panel would read an
  // undefined layerState and silently fall back to channel defaults.
  // imagePanelIndex itself is a POSITION within imagePanels and is kept as-is.
  const remap = new Map(state.layersStates.map((ls) => [ls, own.indexOf(ls)] as const));
  const remapPointer = (i: number) => {
    const mapped = remap.get(state.layersStates[i]);
    return mapped === undefined || mapped < 0 ? (own.length > 0 ? 0 : -1) : mapped;
  };
  return {
    currentUserId: state.currentUserId,
    selectedChannelId: state.selectedChannelId,
    imagePanelIndex: state.imagePanelIndex,
    imagePanels: state.imagePanels.map(remapPointer),
    layersStates: own,
    viewStateActive: state.viewStateActive,
    annotationClasses: state.annotationClasses,
    annotationActiveClass: state.annotationActiveClass,
  };
};

/**
 * Custom persist merge that clamps panel pointers to the rehydrated
 * layersStates. The partialize remap keeps newly written state consistent,
 * but sessions persisted before the remap (or by any other writer) can carry
 * dangling indices — without the clamp the channels panel reads an undefined
 * layerState and silently falls back to channel defaults.
 */
export const viewerStoreMerge = (persisted: unknown, current: ViewerStore): ViewerStore => {
  // Channel metadata is never persisted; strip it defensively so a foreign
  // snapshot cannot inject a stale channel set past the metadata derivation.
  const p = { ...((persisted ?? {}) as Partial<ViewerStore>) };
  delete p.channels;
  delete p.channelIds;
  const max = Array.isArray(p.layersStates) ? p.layersStates.length : 0;
  const panels = (p.imagePanels ?? []).filter((i) => i >= 0 && i < max);
  const imagePanels = panels.length > 0 ? panels : max > 0 ? [0] : [];
  const imagePanelIndex =
    max === 0 ? -1 : Math.min(Math.max(p.imagePanelIndex ?? -1, -1), imagePanels.length - 1);
  // annotationClasses must be a per-set record (C-635); a flat array from an
  // older or foreign checkout would poison classColor and the legacy join.
  const annotationClasses =
    p.annotationClasses && !Array.isArray(p.annotationClasses)
      ? p.annotationClasses
      : current.annotationClasses;
  return {
    ...current,
    ...p,
    imagePanels,
    imagePanelIndex,
    annotationClasses,
  } as ViewerStore;
};

const PERSIST_DEBOUNCE_MS = 500;
const pendingWrites = new Map<string, StorageValue<PersistedViewerState>>();
let flushRegistered = false;

function flushPendingWrites() {
  for (const [name, value] of pendingWrites) {
    try {
      localStorage.setItem(name, JSON.stringify(value));
    } catch {
      // Quota errors surface via the persist middleware's own handler.
    }
  }
  pendingWrites.clear();
}

if (typeof window !== "undefined" && !flushRegistered) {
  flushRegistered = true;
  window.addEventListener("pagehide", flushPendingWrites);
}

let debounceTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * localStorage-backed PersistStorage with a debounced write side.
 *
 * `PersistStorage` receives the already-partialized state object, so the
 * expensive part — `JSON.stringify` of the whole viewer state (per-channel
 * 256-bin histograms, layer state) — is deferred to the flush instead of
 * running synchronously on every `set`. A viewport frame, a tile load and a
 * tile finish each triggered a full serialize before; now they only queue a
 * reference and one stringify happens per debounce window.
 */
export const debouncedStorage: PersistStorage<PersistedViewerState> = {
  getItem: (name: string) => {
    const str = localStorage.getItem(name);
    if (!str) return null;
    try {
      return JSON.parse(str) as StorageValue<PersistedViewerState>;
    } catch {
      return null;
    }
  },
  setItem: (name: string, value: StorageValue<PersistedViewerState>) => {
    pendingWrites.set(name, value);
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      flushPendingWrites();
    }, PERSIST_DEBOUNCE_MS);
  },
  removeItem: (name: string) => {
    pendingWrites.delete(name);
    localStorage.removeItem(name);
  },
};
