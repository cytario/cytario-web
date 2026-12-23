import DeckGL, { type DeckGLRef } from "@deck.gl/react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { scalePixelSizes } from "./scalePixelSizes";
import type { ViewState } from "../../state/store/types";
import { useView } from "../canvas/useView";
import { useViewerLayers } from "../canvas/useViewerLayers";

export interface CaptureDeckProps {
  /** The image panel whose layers the deck renders. */
  imagePanelId: number;
  /** Framing the deck renders — width/height must equal the CSS size below. */
  viewState: ViewState;
  /** CSS size of the deck — also its drawing-buffer size, since the deck
   *  renders one device pixel per CSS pixel. */
  width: number;
  height: number;
  /** Output px per viewer CSS px: pixel-sized marks (annotation outlines,
   *  point radii) are drawn this much larger so they read as in the viewer. */
  pixelScale?: number;
  /** The on-screen overlay tile grid's level-0 span at the captured zoom. */
  overlayTileSpan: number;
  /** Called once the framed extent has rendered with no failed tiles. */
  onSettled: (canvas: HTMLCanvasElement) => void;
  /** Called when the framed extent cannot render — nothing was selected, or a
   *  tile failed. A capture that renders nothing must not be delivered. */
  onFailed: (message: string) => void;
  /** One annotation feature id to leave out — the region being exported must
   *  not draw its own boundary onto the capture. */
  excludeAnnotationId?: string | null;
}

const HIDDEN_STYLE: CSSProperties = {
  position: "fixed",
  left: 0,
  top: 0,
  opacity: 0,
  pointerEvents: "none",
  zIndex: -1,
};

/** The tileset plus deck's built tile sublayers. `isLoaded` alone is not
 *  enough: a warm tile cache makes the tileset report loaded on the very first
 *  frame, before any tile sublayer exists, and settling there copies a canvas
 *  nothing was drawn into. `tile.layers` are those sublayers; `tile.content`
 *  distinguishes a tile whose read resolved null (terminal — no sublayer will
 *  ever be built from it) from one whose sublayers simply have not been built
 *  yet (transient). */
interface TileTileset {
  isLoaded?: boolean;
  selectedTiles?: { content?: unknown; layers?: unknown[] | null }[] | null;
}

const tileHasSublayers = (tile: { layers?: unknown[] | null }): boolean =>
  Array.isArray(tile.layers) && tile.layers.length > 0;

/** A tile whose read resolved null: deck counts it loaded, but no sublayer
 *  will ever be built from it — the request is over, not pending. A composite
 *  with no visible channel selects tiles whose reads all resolve null: that is
 *  a legitimately empty render (every channel turned off), not a pending load
 *  and not an off-slide region. */
const tileIsTerminalNull = (tile: { content?: unknown }): boolean => tile.content === null;

/** The tileset finished and selected nothing: the framed extent holds no image. */
const selectedNothing = (tileset: TileTileset | undefined): boolean =>
  Boolean(tileset?.isLoaded) && (tileset?.selectedTiles?.length ?? 0) === 0;

type DeckLayer = { state?: { tileset?: TileTileset } };

type DeckLike = {
  isInitialized?: boolean;
  getCanvas?: () => HTMLCanvasElement | null;
  layerManager?: { getLayers?: () => DeckLayer[] };
};

/** Every tileset-bearing layer of the composition, ready: the channels stack and
 *  each overlay layer (both deck TileLayers) — the readiness the old gate
 *  checked only for the first tileset it found, which is the channels layer.
 *  An overlay that selected nothing is that overlay's own emptiness (a tile
 *  grid narrower than the slide), never the capture's: the off-slide failure
 *  stays reserved for a composition where NO finished tileset selected anything. */
const allTilesetsRendered = (layers: DeckLayer[]): { ready: boolean; empty: boolean } => {
  const tilesets = layers
    .map((layer) => layer.state?.tileset)
    .filter((tileset): tileset is TileTileset => tileset !== undefined);
  if (tilesets.length === 0) return { ready: false, empty: false };
  const finished = tilesets.filter((tileset) => tileset.isLoaded === true);
  // A tileset is settled when it finished loading and every selected tile
  // either drew or resolved null — nothing more can come from it. Content
  // present but not yet built is the transient mid-build moment.
  const settled = (tileset: TileTileset): boolean =>
    tileset.isLoaded === true &&
    (tileset.selectedTiles ?? []).every(
      (tile) => tileHasSublayers(tile) || tileIsTerminalNull(tile),
    );
  return {
    // Settling on a tileset whose every tile resolved null copies a blank
    // canvas — the right export when nothing is visible to draw, and the
    // completion toast's notes say so. Content present with no sublayers yet
    // is the ordinary mid-build moment: keep waiting.
    ready: tilesets.every((tileset) => selectedNothing(tileset) || settled(tileset)),
    // The off-slide verdict needs the whole composition settled on emptiness:
    // every tileset finished, and none of them selected a single tile.
    empty:
      finished.length === tilesets.length &&
      finished.length > 0 &&
      tilesets.every((tileset) => selectedNothing(tileset)),
  };
};

/**
 * The one deck surface the capture runs on: a plain `<DeckGL>` rendering the
 * shared layer composition (`useViewerLayers`) at the framed view state. The
 * drawing buffer is pinned to one device pixel per CSS pixel: deck's viewport
 * is measured in CSS pixels, so any other ratio would change the resolution
 * without the view state accounting for it. luma sizes the buffer from the
 * DOM, so the container is always CSS-sized — never detached.
 *
 * Ready means a frame was drawn with every selected tile of every tile-bearing
 * layer — the channels stack and each overlay layer — loaded and built: the
 * check runs in `onAfterRender`, so the canvas it hands over holds those tiles
 * and the overlays drawn onto them. `isLoaded` alone is not enough — a fresh
 * tileset with no built sublayers, or one whose selection is empty, reports
 * loaded too, and settling there copies a canvas that was never drawn into. An
 * empty selection fails the capture instead.
 *
 * The capture never reads the viewer's loading counters: they are a cosmetic
 * indicator (see `useTilesLoading`), they are written by both this deck and
 * the live panel, and they undercount a multi-channel tile. Readiness belongs
 * to this deck's own layers.
 */
export const CaptureDeck = ({
  imagePanelId,
  viewState,
  width,
  height,
  pixelScale = 1,
  overlayTileSpan,
  onSettled,
  onFailed,
  excludeAnnotationId = null,
}: CaptureDeckProps) => {
  const deckRef = useRef<DeckGLRef | null>(null);
  const settledRef = useRef(false);
  const failedRef = useRef(false);
  const [failedTile, setFailedTile] = useState<string | null>(null);

  // Stable identity: the observer reaches the layer's props, and a new object
  // per render would rebuild the layer and re-trigger its tile requests.
  const observer = useMemo(
    () => ({
      onTileError: () => {
        if (settledRef.current || failedRef.current) return;
        failedRef.current = true;
        setFailedTile("A tile of the selected area could not be loaded.");
      },
    }),
    [],
  );

  const frameDensity = useMemo(() => ({ span: overlayTileSpan }), [overlayTileSpan]);

  // The framed view never moves, so waiting for it to settle only delays the capture;
  // the overlay layers likewise fetch the whole frame in one query rather than per tile.
  const {
    layers: viewerLayers,
    effects,
    layerFilter,
  } = useViewerLayers(imagePanelId, false, excludeAnnotationId, observer, 0, frameDensity);
  const layers = useMemo(
    () =>
      pixelScale === 1
        ? viewerLayers
        : viewerLayers.map((layer) => scalePixelSizes(layer, pixelScale)),
    [viewerLayers, pixelScale],
  );
  const view = useView({ width, height });

  useEffect(() => {
    if (failedTile) onFailed(failedTile);
  }, [failedTile, onFailed]);

  // Layers mount one frame after the deck. deck applies the view state at
  // construction, but the canvas is sized from the DOM, so a layer created in
  // the same commit can select tiles against a not-yet-measured viewport. One
  // frame of separation makes the tile selection run against the framed
  // viewport by construction rather than by tolerance.
  const [layersMounted, setLayersMounted] = useState(false);
  useEffect(() => {
    const handle = requestAnimationFrame(() => setLayersMounted(true));
    return () => cancelAnimationFrame(handle);
  }, []);

  // deck calls this from inside its draw pass, after the layers were rendered
  // for this frame — so a canvas read here holds the tiles that just finished
  // loading. deck's `onViewportLoad` is no substitute: it fires before the draw,
  // and only on a load-state transition, so a warm cache never fires it.
  const handleAfterRender = useCallback(() => {
    if (settledRef.current || failedRef.current) return;

    const deck = (deckRef.current?.deck ?? null) as DeckLike | null;
    const layers = deck?.layerManager?.getLayers?.() ?? [];
    const { ready, empty } = allTilesetsRendered(layers);

    // No tileset selected anything for the framed extent — the region lies
    // off the scanned data. That is a machinery fact. It is distinct from a
    // partially-empty composition (channels done, an overlay grid selecting
    // nothing of its own), which settles and renders what the channels drew.
    if (empty) {
      failedRef.current = true;
      onFailed("The selected area lies outside the scanned region, so there is nothing to export.");
      return;
    }
    // Otherwise some layer's tiles are still loading: keep the frames coming.
    if (!ready) return;

    const canvas = deck?.getCanvas?.();
    if (!canvas) {
      failedRef.current = true;
      onFailed("The capture surface did not produce a canvas.");
      return;
    }
    settledRef.current = true;
    onSettled(canvas);
  }, [onFailed, onSettled]);

  return (
    <div style={HIDDEN_STYLE} aria-hidden>
      <DeckGL
        ref={deckRef}
        // Distinct canvas id: without it the capture deck duplicates the
        // live canvas's default "deckgl-overlay" id, making that id ambiguous
        // in the DOM and in e2e selectors (same pitfall as ImagePreview).
        id="capture-deck-canvas"
        width={width}
        height={height}
        views={[view]}
        layers={layersMounted ? layers : []}
        effects={effects}
        layerFilter={layerFilter}
        viewState={{ detail: viewState }}
        useDevicePixels={1}
        controller={false}
        onAfterRender={handleAfterRender}
        getCursor={() => "default"}
      />
    </div>
  );
};
