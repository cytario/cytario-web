import { type ToastData } from "@cytario/design";
import { AccessorContext, type Layer } from "@deck.gl/core";
import { type _TileLoadProps as TileLoadProps, TileLayer } from "@deck.gl/geo-layers";
import { PolygonLayer } from "@deck.gl/layers";
import { type Table } from "apache-arrow";

import { additiveBlendParameters } from "./additiveBlending.glsl";
import { AdditivePolygonLayer } from "./AdditivePolygonLayer";
import { AdditiveScatterplotLayer } from "./AdditiveScatterplotLayer";
import { getPolygon } from "./getPolygon";
import { blendMarkerColor, MarkerProps } from "./markerUniforms";
import { SingleFrameTileset, frameBoundsOf } from "./SingleFrameTileset";
import { type CellMarker, type OverlayConfig } from "../../../state/store/types";
import { OVERLAY_CACHE_NS, getCachedTile } from "../../../utils/sharedTileCache";
import { OVERLAY_POLYGON_TILE_LIMIT, type FrameDensity } from "~/utils/db/getGeomQuery";
import { snapToTileGrid } from "~/utils/db/getTileBoundingBox";
import { overlayConfigHash } from "~/utils/db/overlayConfig";
import { shouldReportOverlayError } from "~/utils/db/overlayErrorOnce";

/** Layer-id prefix for every overlay resource — compositing, main-pass filtering,
 *  and pick routing all key off it. Mint ids only via this constant. */
export const OVERLAYS_ID_PREFIX = "MarkersLayer-";

export const isOverlayLayerId = (id: string) => id.startsWith(OVERLAYS_ID_PREFIX);

interface OverlaysLayerProps {
  resourceId: string;
  overlayConfig: OverlayConfig | null;
  fileMarkers: Record<string, CellMarker>;
  enabledMarkers: string[];
  markerProps: MarkerProps;
  imageWidth: number;
  imageHeight: number;
  minZoom: number;
  maxZoom: number;
  strokeOpacity: number;
  loadTile: (id: string) => void;
  finishTile: (id: string) => void;
  /** Set for the capture's static frame: fetch the whole frame in one query and
   *  judge polygon density per on-screen tile. Null for live screen tiles. */
  frameDensity?: FrameDensity | null;
  /** Bound at the React call site (useToast) — deck layers live outside the tree. */
  showToast?: (toast: Omit<ToastData, "id">) => void;
}

interface SubLayersProps {
  [key: string]: unknown;
  data: unknown;
  id: string;
  tile: { index: { z: number; x: number; y: number } };
}

interface RenderContext {
  arrowTable: Table;
  numRows: number;
  positionsFlat: Float64Array;
  props: SubLayersProps;
  pointRadius: number;
  pointRadiusMin: number;
  markerProps: MarkerProps;
  fileMarkers: Record<string, CellMarker>;
  enabledMarkers: string[];
}

interface PolygonRenderContext {
  arrowTable: Table;
  numRows: number;
  props: SubLayersProps;
  markerProps: MarkerProps;
  fileMarkers: Record<string, CellMarker>;
  enabledMarkers: string[];
}

/** Contiguous runs of rows that draw as polygons (geometry present) or as
 *  centroids (geometry null); a frame query orders its rows by bucket. */
interface GeomRun {
  table: Table;
  start: number;
  end: number;
  hasGeometry: boolean;
  suffix: string;
}

const geomRuns = (arrowTable: Table, perBucket: boolean): GeomRun[] => {
  const numRows = arrowTable.numRows;
  const geomCol = arrowTable.getChild("geom");
  if (!geomCol) {
    return [{ table: arrowTable, start: 0, end: numRows, hasGeometry: false, suffix: "" }];
  }
  // A live tile is one bucket already: its row count alone decides, as before.
  if (!perBucket) {
    return [
      {
        table: arrowTable,
        start: 0,
        end: numRows,
        hasGeometry: numRows <= OVERLAY_POLYGON_TILE_LIMIT,
        suffix: "",
      },
    ];
  }
  if (geomCol.nullCount === 0) {
    return [{ table: arrowTable, start: 0, end: numRows, hasGeometry: true, suffix: "" }];
  }
  if (geomCol.nullCount === numRows) {
    return [{ table: arrowTable, start: 0, end: numRows, hasGeometry: false, suffix: "" }];
  }

  const runs: GeomRun[] = [];
  let start = 0;
  let hasGeometry = numRows === 0 ? true : geomCol.get(0) !== null;
  const push = (end: number) => {
    const table = start === 0 && end === numRows ? arrowTable : arrowTable.slice(start, end);
    runs.push({ table, start, end, hasGeometry, suffix: `-r${start}` });
  };
  for (let index = 1; index < numRows; index++) {
    const current = geomCol.get(index) !== null;
    if (current !== hasGeometry) {
      push(index);
      start = index;
      hasGeometry = current;
    }
  }
  push(numRows);
  return runs;
};

/** Per-row bitmask of the enabled markers, computed from the tile's
 *  marker_bitmask column with the full-bitmask extraction cached per table. */
const buildMarkerMasks = (
  arrowTable: Table,
  numRows: number,
  fileMarkers: Record<string, CellMarker>,
  enabledMarkers: string[],
): Float32Array => {
  const bitmaskCol = arrowTable.getChild("marker_bitmask");
  if (!bitmaskCol) {
    throw new Error("marker_bitmask column not found in Arrow table");
  }

  // @ts-expect-error - Adding cache property to Arrow table
  if (!arrowTable._cachedFullBitmask) {
    const fullBitmask = new Float32Array(numRows);
    let outputIndex = 0;

    for (let chunkIdx = 0; chunkIdx < bitmaskCol.data.length; chunkIdx++) {
      const chunk = bitmaskCol.data[chunkIdx];
      const values = chunk.values as Float32Array;
      const chunkLength = chunk.length;

      for (let i = 0; i < chunkLength; i++) {
        fullBitmask[outputIndex++] = values[i];
      }
    }

    // @ts-expect-error - Cache on table
    arrowTable._cachedFullBitmask = fullBitmask;
  }

  // @ts-expect-error - Retrieve cached full bitmask
  const fullBitmask = arrowTable._cachedFullBitmask as Float32Array;

  // Bitmask of the enabled markers in UI state.
  const allMarkerKeys = Object.keys(fileMarkers);
  let enabledBitmask = 0;
  for (const markerKey of enabledMarkers) {
    const bitIndex = allMarkerKeys.indexOf(markerKey);
    if (bitIndex >= 0 && bitIndex < 32) {
      enabledBitmask |= 1 << bitIndex;
    }
  }

  const markerMasks = new Float32Array(numRows);
  for (let i = 0; i < numRows; i++) {
    markerMasks[i] = fullBitmask[i] & enabledBitmask;
  }
  return markerMasks;
};

const renderPolygonSubLayers = (
  { arrowTable, numRows, props, markerProps, fileMarkers, enabledMarkers }: PolygonRenderContext,
  strokeOpacity: number,
) => {
  const markerMasks = buildMarkerMasks(arrowTable, numRows, fileMarkers, enabledMarkers);

  const getLineWidth = 1;
  const lineWidthMinPixels = 1;

  const polygonAccessor = getPolygon(arrowTable);

  const fillLayer = new AdditivePolygonLayer({
    ...props,
    id: `${props.id}-fill`,
    parameters: additiveBlendParameters,
    data: arrowTable,
    getPolygon: (_d: unknown, context: AccessorContext<unknown>) =>
      polygonAccessor(context.index, context),
    // @ts-expect-error - Custom props not in deck.gl's base layer types
    getMarkerMask: (_d: unknown, { index }: { index: number }) => {
      return markerMasks[index];
    },
    markerProps,
    filled: true,
    pickable: true,
  });

  // Separate stroke layer (SolidPolygonLayer doesn't support strokes); both layers are
  // always created to keep structure consistent and avoid tile reloads.
  const strokeLayer = new PolygonLayer({
    ...props,
    id: `${props.id}-stroke`,
    // Additive like the fills: strokes from separate overlay files accumulate
    // in the offscreen pass instead of the last-drawn file overwriting the rest.
    parameters: additiveBlendParameters,
    data: arrowTable,
    getPolygon: (_d: unknown, context: AccessorContext<unknown>) =>
      polygonAccessor(context.index, context),
    getLineColor: (_d: unknown, { index }: { index: number }) => {
      if (strokeOpacity === 0 || markerMasks[index] === 0) {
        return [0, 0, 0, 0];
      }
      return blendMarkerColor(markerProps, markerMasks[index]);
    },
    getLineWidth: getLineWidth,
    lineWidthMinPixels,
    filled: false,
    stroked: true,
    pickable: false,
    updateTriggers: {
      getLineColor: [strokeOpacity, enabledMarkers, markerProps],
    },
  });

  return [fillLayer, strokeLayer];
};

const renderPointSubLayer = ({
  arrowTable,
  numRows,
  positionsFlat,
  props,
  pointRadius,
  pointRadiusMin,
  markerProps,
  fileMarkers,
  enabledMarkers,
}: RenderContext) => {
  const markerMasks = buildMarkerMasks(arrowTable, numRows, fileMarkers, enabledMarkers);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = {
    src: arrowTable, // for tooltip hover access
    length: numRows,
    attributes: {
      getPosition: { value: positionsFlat, size: 2 },
      getMarkerMask: { value: markerMasks, size: 1 },
    },
  };

  // Explicit: the TileLayer's defaulted `parameters: {}` would clobber a
  // subclass defaultProps value through the `...props` spread.
  return new AdditiveScatterplotLayer({
    ...props,
    parameters: additiveBlendParameters,
    data,
    getRadius: pointRadius,
    radiusMinPixels: pointRadiusMin,
    // @ts-expect-error - Custom props not in deck.gl's base layer types
    markerProps,
    pickable: true,
  });
};

export const OverlaysLayer = ({
  resourceId,
  overlayConfig,
  fileMarkers,
  enabledMarkers,
  markerProps,
  imageWidth,
  imageHeight,
  minZoom,
  maxZoom,
  strokeOpacity,
  loadTile,
  finishTile,
  frameDensity = null,
  showToast,
}: OverlaysLayerProps) => {
  const frameQuery = frameDensity !== null;
  // Config participates in cache/error identity: reconfiguring must invalidate cached
  // tiles and re-arm the one-shot error toast.
  const configHash = overlayConfigHash(overlayConfig);

  const reportTileError = (message: string) => {
    if (!shouldReportOverlayError(resourceId, configHash)) return;
    showToast?.({ variant: "error", message });
  };

  const getTileData = async ({ id, index, bbox }: TileLoadProps): Promise<Table | null> => {
    loadTile(id);

    try {
      const allMarkerKeys = Object.keys(fileMarkers);
      // A frame query covers the whole rendered rectangle, so its result must
      // never be served for a screen tile at the same index.
      const frameBounds = frameDensity === null ? null : frameBoundsOf(bbox);
      const span = frameDensity === null || frameBounds === null ? null : frameDensity.span;
      // The query predicates are centroid-in-rectangle: query the frame's whole
      // edge tiles, or their partly visible cells drop out and their density
      // reads low against the tiles the viewer drew.
      const bounds = frameBounds && span !== null ? snapToTileGrid(frameBounds, span) : frameBounds;
      const scope = bounds
        ? `frame:${bounds.join(",")}:${span ?? "dense"}`
        : `${index.z}-${index.x}-${index.y}`;

      // Shared across panels: the 2nd ImagePanel reuses the 1st panel's DuckDB result.
      const cacheKey = `${resourceId}|${scope}|${allMarkerKeys.join(",")}|${configHash}`;
      const data = await getCachedTile(OVERLAY_CACHE_NS, cacheKey, async () => {
        const { getTileDataWasm } = await import("~/utils/db/getTileDataWasm");
        return getTileDataWasm(
          resourceId,
          index,
          allMarkerKeys,
          overlayConfig,
          bounds,
          span === null ? null : { span },
        );
      });

      return data;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return null;
      }
      reportTileError(`Error fetching tile data: ${(error as Error).message ?? error}`);
      console.error("Error fetching tile data:", error);
      return null;
    } finally {
      finishTile(id);
    }
  };

  return new TileLayer({
    // Unique id per overlay resource — multiple overlays would otherwise collide and
    // deck.gl would reconcile them as the same layer, clobbering each other.
    id: `${OVERLAYS_ID_PREFIX}${resourceId}`,
    refinementStrategy: "no-overlap",
    maxZoom,
    minZoom,
    extent: [0, 0, imageWidth, imageHeight],
    ...(frameQuery ? { TilesetClass: SingleFrameTileset } : {}),

    updateTriggers: {
      getTileData: [resourceId, Object.keys(fileMarkers).join(","), configHash],
      getMarkerMask: [enabledMarkers, fileMarkers],
      getFillColor: [enabledMarkers, fileMarkers],
      getLineColor: [enabledMarkers, strokeOpacity, markerProps],
    },
    pickable: true,
    getTileData,
    renderSubLayers: (props) => {
      const { data } = props;

      if (!data) return null;

      const pointRadius = 12;
      const pointRadiusMin = 0.1;

      // Interleave Arrow chunks directly (toArray() would copy each chunk) for zero-copy access.
      const arrowTable = data as Table;
      const numRows = arrowTable.numRows;

      const xCol = arrowTable.getChild("x")!;
      const yCol = arrowTable.getChild("y")!;

      // @ts-expect-error - Adding cache properties to Arrow table
      if (!arrowTable._cachedPositions) {
        const positionsFlat = new Float64Array(numRows * 2);

        let outputIndex = 0;
        const numChunks = xCol.data.length;

        for (let chunkIdx = 0; chunkIdx < numChunks; chunkIdx++) {
          const xChunk = xCol.data[chunkIdx];
          const yChunk = yCol.data[chunkIdx];

          const xValues = xChunk.values as Float64Array;
          const yValues = yChunk.values as Float64Array;
          const chunkLength = xChunk.length;

          // Interleave this chunk's x,y values
          for (let i = 0; i < chunkLength; i++) {
            positionsFlat[outputIndex++] = xValues[i];
            positionsFlat[outputIndex++] = yValues[i];
          }
        }

        // @ts-expect-error - Cache on table
        arrowTable._cachedPositions = positionsFlat;
      }

      // @ts-expect-error - Retrieve cached positions
      const positionsFlat = arrowTable._cachedPositions as Float64Array;

      const pointRenderContext = {
        arrowTable,
        numRows,
        positionsFlat,
        props,
        pointRadius,
        pointRadiusMin,
        markerProps,
        fileMarkers,
        enabledMarkers,
      };

      const runs = geomRuns(arrowTable, frameQuery);
      const subLayers: Layer[] = [];
      for (const run of runs) {
        const runProps = run.suffix ? { ...props, id: `${props.id}${run.suffix}` } : props;
        if (!run.hasGeometry) {
          subLayers.push(
            renderPointSubLayer({
              ...pointRenderContext,
              arrowTable: run.table,
              numRows: run.end - run.start,
              positionsFlat: positionsFlat.subarray(run.start * 2, run.end * 2),
              props: runProps,
            }),
          );
          continue;
        }
        subLayers.push(
          ...renderPolygonSubLayers(
            {
              arrowTable: run.table,
              numRows: run.end - run.start,
              props: runProps,
              markerProps,
              fileMarkers,
              enabledMarkers,
            },
            strokeOpacity,
          ),
        );
      }
      return subLayers.length === 1 ? subLayers[0] : subLayers;
    },

    onTileError: (error) => {
      if (error?.name === "AbortError") return;
      reportTileError(`Error loading tile: ${error.message}`);
      console.error("Error loading tile:", error);
    },
  });
};
