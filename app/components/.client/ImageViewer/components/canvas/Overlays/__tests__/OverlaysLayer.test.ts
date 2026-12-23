import { Binary, tableFromArrays, vectorFromArray } from "apache-arrow";
import { vi } from "vitest";

import type { CellMarker, OverlayConfig } from "../../../../state/store/types";
import { AdditiveScatterplotLayer } from "../AdditiveScatterplotLayer";
import { createMarkerProps } from "../markerUniforms";
import { OverlaysLayer } from "../OverlaysLayer";
import { SingleFrameTileset } from "../SingleFrameTileset";
import { OVERLAY_POLYGON_TILE_LIMIT } from "~/utils/db/getGeomQuery";

// deck.gl's TileLayer constructor pulls in the whole runtime (luma.gl, gl
// matrices, etc.) which happy-dom can't handle. We only care about the
// props object the layer was constructed with, so stub TileLayer to a
// minimal class that captures the props verbatim.
vi.mock("@deck.gl/geo-layers", () => ({
  TileLayer: class {
    props: Record<string, unknown>;
    constructor(props: Record<string, unknown>) {
      this.props = props;
    }
  },
  _Tileset2D: class {},
}));

vi.mock("@deck.gl/layers", () => ({
  PolygonLayer: class {
    constructor(public props: Record<string, unknown>) {}
  },
}));

vi.mock("../AdditiveScatterplotLayer", () => ({
  AdditiveScatterplotLayer: class {
    constructor(public props: Record<string, unknown>) {}
  },
}));

vi.mock("../AdditivePolygonLayer", () => ({
  AdditivePolygonLayer: class {
    constructor(public props: Record<string, unknown>) {}
  },
}));

const showToast = vi.fn();

const makeFileMarkers = (): Record<string, CellMarker> => ({
  marker_positive_CD3: {
    color: [255, 0, 0, 1],
    count: 0,
    isVisible: true,
  },
});

const buildLayer = (overrides: Partial<Parameters<typeof OverlaysLayer>[0]> = {}) => {
  const fileMarkers = makeFileMarkers();
  const markerProps = createMarkerProps(fileMarkers, 0.8);

  const layer = OverlaysLayer({
    resourceId: "res-1",
    overlayConfig: null,
    fileMarkers,
    enabledMarkers: ["marker_positive_CD3"],
    markerProps,
    imageWidth: 1024,
    imageHeight: 1024,
    minZoom: 0,
    maxZoom: 8,
    strokeOpacity: 1,
    loadTile: vi.fn(),
    finishTile: vi.fn(),
    showToast,
    ...overrides,
  });

  return layer as unknown as { props: Record<string, unknown> };
};

describe("OverlaysLayer", () => {
  test("uses a TileLayer id that includes the resourceId to avoid collisions across overlays", () => {
    const a = buildLayer({ resourceId: "alpha" });
    const b = buildLayer({ resourceId: "beta" });

    expect(a.props.id).toBe("MarkersLayer-alpha");
    expect(b.props.id).toBe("MarkersLayer-beta");
    expect(a.props.id).not.toBe(b.props.id);
  });

  test("getTileData failures emit exactly one toast per resource+config", async () => {
    showToast.mockClear();
    const layer = buildLayer() as unknown as {
      props: {
        getTileData: (t: {
          id: string;
          index: { z: number; x: number; y: number };
        }) => Promise<unknown>;
      };
    };

    const tile = { id: "tile-1", index: { z: 0, x: 0, y: 0 } };
    await Promise.allSettled([
      layer.props.getTileData(tile),
      layer.props.getTileData(tile),
      layer.props.getTileData(tile),
    ]);
    // one failure per resource+config per store run — repeated tile errors stay silent
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  test("reconfiguration changes the cache key and updateTriggers", () => {
    const configA: OverlayConfig = {
      version: 1,
      columns: { id: "object", geometry: "geom", x: "x", y: "y" },
      classes: [{ sourceColumn: "a", label: "A", mode: "boolean" }],
    };
    const configB: OverlayConfig = {
      ...configA,
      classes: [{ sourceColumn: "b", label: "B", mode: "boolean" }],
    };

    const withA = buildLayer({ overlayConfig: configA });
    const withB = buildLayer({ overlayConfig: configB });

    const triggerA = (withA.props.updateTriggers as { getTileData: unknown[] }).getTileData;
    const triggerB = (withB.props.updateTriggers as { getTileData: unknown[] }).getTileData;
    expect(triggerA).not.toEqual(triggerB);
  });

  test("updateTriggers.getTileData is unchanged when only markerProps changes (no tile reload)", () => {
    const fileMarkers = makeFileMarkers();
    const propsBefore = createMarkerProps(fileMarkers, 0.8);
    const propsAfter = createMarkerProps(
      {
        ...fileMarkers,
        marker_positive_CD3: {
          ...fileMarkers.marker_positive_CD3,
          color: [0, 255, 0, 1],
        },
      },
      0.8,
    );

    const before = buildLayer({ markerProps: propsBefore });
    const after = buildLayer({ markerProps: propsAfter });

    const getTileDataBefore = (before.props.updateTriggers as { getTileData: unknown[] })
      .getTileData;
    const getTileDataAfter = (after.props.updateTriggers as { getTileData: unknown[] }).getTileData;

    expect(getTileDataBefore).toEqual(getTileDataAfter);
  });

  test("a live panel keeps the viewport tile grid, a static frame queries once", () => {
    expect(buildLayer({ frameDensity: null }).props.TilesetClass).toBeUndefined();
    expect(buildLayer({ frameDensity: { span: 4096 } }).props.TilesetClass).toBe(
      SingleFrameTileset,
    );
  });

  test("the frame query is keyed on the frame rectangle, not the tile index", async () => {
    vi.resetModules();
    const calls: unknown[] = [];
    vi.doMock("~/utils/db/getTileDataWasm", () => ({
      getTileDataWasm: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve(null);
      },
    }));
    vi.doMock("../../../../utils/sharedTileCache", () => ({
      OVERLAY_CACHE_NS: {},
      getCachedTile: (_ns: object, _key: string, fetcher: () => Promise<unknown>) => fetcher(),
    }));
    const { OverlaysLayer: LayerWithMocks } = await import("../OverlaysLayer");
    const fileMarkers = makeFileMarkers();
    const layer = LayerWithMocks({
      resourceId: "res-1",
      overlayConfig: null,
      fileMarkers,
      enabledMarkers: ["marker_positive_CD3"],
      markerProps: createMarkerProps(fileMarkers, 0.8),
      imageWidth: 1024,
      imageHeight: 1024,
      minZoom: 0,
      maxZoom: 8,
      strokeOpacity: 1,
      loadTile: vi.fn(),
      finishTile: vi.fn(),
      showToast,
      frameDensity: { span: 4096 },
    }) as unknown as { props: { getTileData: (t: unknown) => Promise<unknown> } };

    await layer.props.getTileData({
      id: "frame",
      index: { z: -4, x: 0, y: 0 },
      bbox: { left: 0, top: 0, right: 3000, bottom: 2000 },
    });

    expect(calls).toEqual([
      [
        "res-1",
        { z: -4, x: 0, y: 0 },
        ["marker_positive_CD3"],
        null,
        [0, 0, 4096, 4096],
        { span: 4096 },
      ],
    ]);
    vi.doUnmock("~/utils/db/getTileDataWasm");
    vi.doUnmock("../../../../utils/sharedTileCache");
  });

  test("a live tile query asks for its own tile box, not the frame", async () => {
    vi.resetModules();
    const calls: unknown[] = [];
    vi.doMock("~/utils/db/getTileDataWasm", () => ({
      getTileDataWasm: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve(null);
      },
    }));
    vi.doMock("../../../../utils/sharedTileCache", () => ({
      OVERLAY_CACHE_NS: {},
      getCachedTile: (_ns: object, _key: string, fetcher: () => Promise<unknown>) => fetcher(),
    }));
    const { OverlaysLayer: LayerWithMocks } = await import("../OverlaysLayer");
    const fileMarkers = makeFileMarkers();
    const layer = LayerWithMocks({
      resourceId: "res-1",
      overlayConfig: null,
      fileMarkers,
      enabledMarkers: ["marker_positive_CD3"],
      markerProps: createMarkerProps(fileMarkers, 0.8),
      imageWidth: 1024,
      imageHeight: 1024,
      minZoom: 0,
      maxZoom: 8,
      strokeOpacity: 1,
      loadTile: vi.fn(),
      finishTile: vi.fn(),
      showToast,
    }) as unknown as { props: { getTileData: (t: unknown) => Promise<unknown> } };

    await layer.props.getTileData({
      id: "tile-1",
      index: { z: 0, x: 0, y: 0 },
      bbox: { left: 0, top: 0, right: 512, bottom: 512 },
    });

    expect(calls).toEqual([
      ["res-1", { z: 0, x: 0, y: 0 }, ["marker_positive_CD3"], null, null, null],
    ]);
    vi.doUnmock("~/utils/db/getTileDataWasm");
    vi.doUnmock("../../../../utils/sharedTileCache");
  });

  test("tiles without a geom column render a point sub-layer instead of throwing", () => {
    const layer = buildLayer();
    const renderSubLayers = layer.props.renderSubLayers as (
      props: Record<string, unknown>,
    ) => unknown;

    const arrowTable = tableFromArrays({
      id: [1, 2],
      x: [10.5, 20.5],
      y: [30.5, 40.5],
      marker_bitmask: [1, 1],
    });

    const subLayer = renderSubLayers({
      id: "tile-1",
      data: arrowTable,
      tile: { index: { z: 0, x: 0, y: 0 } },
    });

    expect(subLayer).toBeInstanceOf(AdditiveScatterplotLayer);
    const subLayerData = (
      subLayer as { props: { data: { attributes: { getPosition: { value: unknown } } } } }
    ).props.data;
    expect(subLayerData.attributes.getPosition.value).toEqual(
      new Float64Array([10.5, 30.5, 20.5, 40.5]),
    );
    expect((subLayer as { props: { pickable: unknown } }).props.pickable).toBe(true);
  });

  const tileWithGeometry = (rows: number) => {
    const arrowTable = tableFromArrays({
      id: Array.from({ length: rows }, (_, index) => index),
      x: Array.from({ length: rows }, () => 10.5),
      y: Array.from({ length: rows }, () => 30.5),
      marker_bitmask: Array.from({ length: rows }, () => 1),
      geom: Array.from({ length: rows }, () => new Uint8Array([1, 2, 3])),
    });

    return arrowTable;
  };

  const renderTile = (
    renderSubLayers: (props: Record<string, unknown>) => unknown,
    rows: number,
    z: number,
  ) =>
    renderSubLayers({
      id: "tile-1",
      data: tileWithGeometry(rows),
      tile: { index: { z, x: 0, y: 0 } },
    });

  test("a sparse tile draws polygons regardless of how far the view is zoomed out", () => {
    const layer = buildLayer();
    const renderSubLayers = layer.props.renderSubLayers as (
      props: Record<string, unknown>,
    ) => unknown;

    // Five polygons at z=-5: the old zoom rule turned this into dots.
    const subLayers = renderTile(renderSubLayers, 5, -5) as unknown[];

    expect(Array.isArray(subLayers)).toBe(true);
    expect(subLayers).toHaveLength(2);
    expect(subLayers.some((layer) => layer instanceof AdditiveScatterplotLayer)).toBe(false);
  });

  test("a tile past the polygon cap falls back to centroid dots even at polygon zoom", () => {
    const layer = buildLayer();
    const renderSubLayers = layer.props.renderSubLayers as (
      props: Record<string, unknown>,
    ) => unknown;

    const subLayer = renderTile(renderSubLayers, OVERLAY_POLYGON_TILE_LIMIT + 1, 2);

    expect(subLayer).toBeInstanceOf(AdditiveScatterplotLayer);
  });

  test("a tile at the polygon cap still draws polygons", () => {
    const layer = buildLayer();
    const renderSubLayers = layer.props.renderSubLayers as (
      props: Record<string, unknown>,
    ) => unknown;

    const subLayers = renderTile(renderSubLayers, OVERLAY_POLYGON_TILE_LIMIT, 2) as unknown[];

    expect(subLayers).toHaveLength(2);
  });

  test("a live tile with only some geometry still draws one polygon run", () => {
    const layer = buildLayer();
    const renderSubLayers = layer.props.renderSubLayers as (
      props: Record<string, unknown>,
    ) => unknown;

    // A live tile is one bucket: its row count decides, not nulls in geom.
    const arrowTable = tableFromArrays({
      id: [1, 2, 3],
      x: [1.5, 2.5, 3.5],
      y: [1.5, 2.5, 3.5],
      marker_bitmask: [1, 1, 1],
      geom: vectorFromArray(
        [new Uint8Array([1]), null, new Uint8Array([2])],
        new Binary(),
      ) as never,
    });

    const subLayers = renderSubLayers({
      id: "tile-1",
      data: arrowTable,
      tile: { index: { z: -4, x: 0, y: 0 } },
    }) as unknown[];

    expect(Array.isArray(subLayers)).toBe(true);
    expect(subLayers).toHaveLength(2);
    expect(subLayers.some((layer) => layer instanceof AdditiveScatterplotLayer)).toBe(false);
  });

  test("a frame renders polygon and centroid runs from one table, per bucket", () => {
    const layer = buildLayer({ frameDensity: { span: 4096 } });
    const renderSubLayers = layer.props.renderSubLayers as (
      props: Record<string, unknown>,
    ) => unknown;

    // A frame query orders its rows by bucket and nulls each dense bucket's
    // geometry: rows 0-1 are a sparse bucket (polygons), rows 2-3 a dense one.
    const arrowTable = tableFromArrays({
      id: [1, 2, 3, 4],
      x: [10.5, 20.5, 30.5, 40.5],
      y: [1.5, 2.5, 3.5, 4.5],
      marker_bitmask: [1, 1, 1, 1],
      geom: vectorFromArray(
        [new Uint8Array([1]), new Uint8Array([2]), null, null],
        new Binary(),
      ) as never,
    });

    const subLayers = renderSubLayers({
      id: "MarkersLayer-res-1-frame",
      data: arrowTable,
      tile: { index: { z: -4, x: 0, y: 0 } },
    }) as unknown[];

    // Two polygon layers for the sparse bucket, one scatter layer for the dense.
    expect(subLayers).toHaveLength(3);
    expect(subLayers.filter((s) => s instanceof AdditiveScatterplotLayer)).toHaveLength(1);
    const points = subLayers[2] as {
      props: { data: { length: number; attributes: { getPosition: { value: Float64Array } } } };
    };
    expect(points.props.data.length).toBe(2);
    expect(Array.from(points.props.data.attributes.getPosition.value)).toEqual([
      30.5, 3.5, 40.5, 4.5,
    ]);
  });
});
