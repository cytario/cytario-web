import type { SupportedDtype } from "@vivjs/types";

import type { Image, Loader } from "./ome.tif.types";
import { getImageSize } from "./viewport.store";
import { getDtypeMax } from "../../../utils/getDtypeMax";
import type { ByteDomain, ViewerSlice } from "../types";

export interface CoreSlice {
  metadata: Image | null;
  loader: Loader | null;
  /** Full value range of the loader's pixel dtype (e.g. [0, 65535] for 16-bit). */
  valueRange: ByteDomain;
  error: Error | null;
  isViewerLoading: boolean;
  /** Whether the async S3 settings-sidecar read has completed (success or
   *  failure). Gates channel-state init so it doesn't fire before peer-shared
   *  views have had a chance to arrive. Not persisted. */
  sharedViewsLoaded: boolean;
  /** Whether view wiring (panel pointers, adoption, first-channel enable) has
   *  run for this store instance. Not persisted. */
  viewsInitialized: boolean;

  setError: (error: Error | null) => void;
  setMetadata: (metadata: Image) => void;
  setLoader: (loader: Loader) => void;
  setIsViewerLoading: (val: boolean) => void;
  setSharedViewsLoaded: (val: boolean) => void;
  setViewsInitialized: (val: boolean) => void;
}

/** Core image lifecycle: loader, metadata, dtype value range, load/error flags. */
export const createCoreSlice: ViewerSlice<CoreSlice> = (set) => ({
  metadata: null,
  loader: [],
  valueRange: [0, 0],
  error: null,
  isViewerLoading: true,
  sharedViewsLoaded: false,
  viewsInitialized: false,

  setError: (error) =>
    set(
      (viewerStore) => {
        viewerStore.error = error;
      },
      false,
      "setError",
    ),

  setMetadata: (metadata) =>
    set(
      (viewerStore) => {
        viewerStore.metadata = metadata;
        // A view framed for another extent is dropped so the panel re-fits.
        const [width, height] = getImageSize(metadata);
        const framedFor = viewerStore.viewStateImageSize;
        if (framedFor?.[0] !== width || framedFor?.[1] !== height) {
          viewerStore.viewStateActive = null;
          viewerStore.viewStateImageSize = null;
        }
      },
      false,
      "setMetadata",
    ),

  setLoader: (loader) =>
    set(
      (viewerStore) => {
        viewerStore.loader = loader;
        if (loader?.[0]) {
          viewerStore.valueRange = [0, getDtypeMax(loader[0].dtype as SupportedDtype)];
        }
        // The view state's zoom-out bound derives from the pyramid level count;
        // a view state set before the loader landed must adopt it once it does,
        // or the first interaction clamps against a stale bound.
        const viewStateActive = viewerStore.viewStateActive;
        if (viewStateActive && loader.length > 0) {
          viewStateActive.minZoom = -loader.length;
        }
      },
      false,
      "setLoader",
    ),

  setIsViewerLoading: (isViewerLoading) =>
    set(
      (viewerStore) => {
        viewerStore.isViewerLoading = isViewerLoading;
      },
      false,
      "setIsViewerLoading",
    ),

  setSharedViewsLoaded: (val) =>
    set(
      (viewerStore) => {
        viewerStore.sharedViewsLoaded = val;
      },
      false,
      "setSharedViewsLoaded",
    ),

  setViewsInitialized: (val) =>
    set(
      (viewerStore) => {
        viewerStore.viewsInitialized = val;
      },
      false,
      "setViewsInitialized",
    ),
});
