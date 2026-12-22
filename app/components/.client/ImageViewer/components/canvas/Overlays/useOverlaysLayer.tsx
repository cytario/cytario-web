import { useToast } from "@cytario/design";
import { PickingInfo } from "@deck.gl/core";
import { parseSync } from "@loaders.gl/core";
import { WKBLoader } from "@loaders.gl/wkt";
import { type Table } from "apache-arrow";
import type { Geometry } from "geojson";
import { useCallback, useMemo } from "react";

import { createMarkerProps } from "./markerUniforms";
import { OVERLAYS_ID_PREFIX, OverlaysLayer } from "./OverlaysLayer";
import { useViewerStore } from "../../../state/store/core/ViewerStoreContext";
import { layersStateForPanel, select } from "../../../state/store/selectors";
import {
  type CytarioLayerResult,
  type LayerTooltipItem,
  type RGBA,
} from "../../../state/store/types";
import { useTilesLoading } from "../../../utils/useTilesLoading";
import { screenTileSpan } from "~/utils/db/getTileBoundingBox";
import { DEFAULT_OVERLAYS_FILL_OPACITY } from "~/utils/overlayDefaults";

/** Creates the overlay marker layers for one image panel. */
export const useOverlaysLayers = (imagePanelId: number, frameQuery = false): CytarioLayerResult => {
  const { toast } = useToast();
  const metadata = useViewerStore(select.metadata);
  const minZoom = useViewerStore(select.minZoom);
  const maxZoom = useViewerStore(select.maxZoom);
  const layersState = useViewerStore(layersStateForPanel(imagePanelId));
  // Only the capture's static frame needs the on-screen tile grid; subscribing
  // the live panel to zoom would rebuild its layers on every zoom step.
  const frameZoom = useViewerStore((state) => (frameQuery ? select.currentZoom(state) : null));
  const setIsOverlaysLoading = useViewerStore(select.setIsOverlaysLoading);
  const { loadTile, finishTile } = useTilesLoading(imagePanelId, setIsOverlaysLoading);

  const imageWidth = metadata?.Pixels?.SizeX ?? 0;
  const imageHeight = metadata?.Pixels?.SizeY ?? 0;

  const fillOpacity = layersState?.overlaysFillOpacity ?? DEFAULT_OVERLAYS_FILL_OPACITY;
  const showCellOutline = layersState?.showCellOutline ?? true;

  const overlayState = layersState?.overlays ?? null;
  const frameDensity = useMemo(
    () => (frameZoom === null ? null : { span: screenTileSpan(frameZoom, minZoom, maxZoom) }),
    [frameZoom, minZoom, maxZoom],
  );

  const overlaysLayers = useMemo(() => {
    if (!overlayState) return [];

    return Object.entries(overlayState).map(([resourceId, entry]) => {
      const fileMarkers = entry.markers;

      const enabledMarkers = Object.keys(fileMarkers).filter((key) => fileMarkers[key].isVisible);

      const markerProps = createMarkerProps(fileMarkers, fillOpacity);

      return OverlaysLayer({
        resourceId,
        overlayConfig: entry.config,
        enabledMarkers,
        fileMarkers,
        markerProps,
        imageWidth,
        imageHeight,
        minZoom,
        maxZoom,
        strokeOpacity: showCellOutline ? 1 : 0,
        loadTile,
        finishTile,
        frameQuery,
        frameDensity,
        showToast: toast,
      });
    });
  }, [
    overlayState,
    imageWidth,
    imageHeight,
    minZoom,
    maxZoom,
    fillOpacity,
    showCellOutline,
    frameQuery,
    frameDensity,
    loadTile,
    finishTile,
    toast,
  ]);

  const tooltipCtx = useMemo(() => {
    if (!overlayState) return null;
    const entries = Object.entries(overlayState);
    return entries.map(([resourceId, entry]) => ({
      resourceId,
      fileMarkers: entry.markers,
      enabledMarkers: Object.keys(entry.markers).filter((key) => entry.markers[key].isVisible),
      allMarkerKeys: Object.keys(entry.markers),
    }));
  }, [overlayState]);

  const getTooltipItems = useCallback(
    (info: PickingInfo): LayerTooltipItem[] => {
      if (!info.picked || info.index === undefined || !tooltipCtx) return [];

      const rawData = info.sourceLayer?.props?.data;
      const arrowTable = ((rawData as { src?: Table })?.src ?? rawData) as Table | undefined;
      if (!arrowTable) return [];

      const index = info.index;

      const bitmaskCol = arrowTable.getChild("marker_bitmask");
      if (!bitmaskCol) return [];

      const bitmask = bitmaskCol.get(index) as number;

      // Parse WKB geometry for the thumbnail preview.
      const geomCol = arrowTable.getChild("geom");
      let geometry: Geometry | null = null;
      if (geomCol) {
        const wkbBuffer = geomCol.get(index);
        if (wkbBuffer) {
          try {
            geometry = parseSync(wkbBuffer, WKBLoader) as Geometry;
          } catch {
            // Corrupt WKB — skip the preview.
          }
        }
      }

      const layerId = info.layer?.id ?? "";
      const ctx = tooltipCtx.find((c) =>
        layerId.startsWith(`${OVERLAYS_ID_PREFIX}${c.resourceId}`),
      );
      if (!ctx) return [];

      // Stable feature id from the Arrow `id` column (fallback: row index).
      const idCol = arrowTable.getChild("id");
      const id = idCol ? String(idCol.get(index)) : String(index);

      const activeMarkers = ctx.enabledMarkers.filter((markerKey) => {
        const bitIndex = ctx.allMarkerKeys.indexOf(markerKey);
        if (bitIndex < 0 || bitIndex >= 32) return false;
        return (bitmask & (1 << bitIndex)) !== 0;
      });

      if (activeMarkers.length === 0) return [];

      const { values, geometryColor } = activeMarkers.reduce(
        (acc, marker) => {
          const color = ctx.fileMarkers[marker].color as RGBA;
          const name = ctx.fileMarkers[marker].label ?? marker;
          acc.values[name] = { value: "", color };
          acc.geometryColor[0] = Math.min(acc.geometryColor[0] + color[0], 255);
          acc.geometryColor[1] = Math.min(acc.geometryColor[1] + color[1], 255);
          acc.geometryColor[2] = Math.min(acc.geometryColor[2] + color[2], 255);
          return acc;
        },
        {
          values: {} as Record<string, { value: string; color?: number[] }>,
          geometryColor: [0, 0, 0] as number[],
        },
      );

      return [{ type: "Overlays" as const, id, values, geometry, geometryColor }];
    },
    [tooltipCtx],
  );

  return { layers: overlaysLayers, getTooltipItems };
};
