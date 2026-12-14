import DeckGL, { type DeckGLRef } from "@deck.gl/react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { scalePixelSizes } from "./scalePixelSizes";
import type { ViewState } from "../../state/store/types";
import { useDeckContextLoss } from "../canvas/useDeckContextLoss";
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
  /** Called once the framed extent has rendered with no failed tiles. */
  onSettled: (canvas: HTMLCanvasElement) => void;
  /** Called when the framed extent cannot render — nothing was selected, a
   *  tile failed, or the graphics context was lost. A capture that renders
   *  nothing must not be delivered. */
  onFailed: (message: string) => void;
  /** One annotation feature id to leave out — the region being exported must
   *  not draw its own boundary onto the capture. */
  excludeAnnotationId?: string | null;
}

const CONTEXT_LOSS_MESSAGE =
  "The 3D graphics context for the capture was lost, so the capture could not be rendered.";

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
 *  will ever be built from it — the request is over, not pending. */
const tileIsTerminalNull = (tile: { content?: unknown }): boolean => tile.content === null;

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
 *  stays reserved for a composition where NO finished tileset selected anything,
 *  and the unrenderable failure for one where nothing can ever be built. */
const allTilesetsRendered = (
  layers: DeckLayer[],
): { ready: boolean; empty: boolean; dead: boolean } => {
  const tilesets = layers
    .map((layer) => layer.state?.tileset)
    .filter((tileset): tileset is TileTileset => tileset !== undefined);
  if (tilesets.length === 0) return { ready: false, empty: false, dead: false };
  const allFinished = tilesets.every((tileset) => tileset.isLoaded === true);
  const anyTileSelected = tilesets.some((tileset) => (tileset.selectedTiles?.length ?? 0) > 0);
  const anyTileBuilt = tilesets.some((tileset) =>
    (tileset.selectedTiles ?? []).some(tileHasSublayers),
  );
  // Any selected tile anywhere holds read content: sublayers can still be
  // built from it, at deck's own pace — content present with no sublayers
  // yet is the ordinary mid-build moment, not a verdict.
  const anyTileHasContent = tilesets.some((tileset) =>
    (tileset.selectedTiles ?? []).some((tile) => !tileIsTerminalNull(tile)),
  );
  // Settled for its own account: every selected tile either drew or resolved
  // null — nothing more can come from this tileset. A tileset that selected
  // nothing is settled by definition.
  const settled = (tileset: TileTileset): boolean =>
    (tileset.selectedTiles ?? []).every(
      (tile) => tileHasSublayers(tile) || tileIsTerminalNull(tile),
    );
  return {
    // Settle only when every tile-bearing layer has nothing left to build and
    // something somewhere drew — a composite nobody drew into cannot be
    // delivered, whatever the individual tilesets' states.
    ready: allFinished && anyTileBuilt && tilesets.every(settled),
    // The off-slide verdict needs the whole composition settled on emptiness:
    // every tileset finished, and none of them selected a single tile.
    empty: allFinished && tilesets.length > 0 && !anyTileSelected,
    // Terminal unrenderable: every tileset finished, some tile was selected,
    // nothing was built, and no selected tile holds content — every read
    // resolved null, so no pixel of the framed extent can ever arrive.
    // Parking here is the silent hang; the capture must fail within frames.
    dead: allFinished && anyTileSelected && !anyTileBuilt && !anyTileHasContent,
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
 * empty selection fails the capture instead, as does a selection whose every
 * tile resolved nothing, and a graphics-context loss — every terminal state
 * reaches `onFailed`; nothing waits forever.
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
  onSettled,
  onFailed,
  excludeAnnotationId = null,
}: CaptureDeckProps) => {
  const deckRef = useRef<DeckGLRef | null>(null);
  const settledRef = useRef(false);
  const failedRef = useRef(false);
  const [failedTile, setFailedTile] = useState<string | null>(null);

  const fail = useCallback(
    (message: string) => {
      if (settledRef.current || failedRef.current) return;
      failedRef.current = true;
      onFailed(message);
    },
    [onFailed],
  );

  // A lost or uncreatable graphics context fails the capture too — luma's
  // redraw loop early-returns on a lost device without drawing another tile,
  // so without this the run parks `!ready` forever.
  const { handleDeckError, containerRef: contextLossContainerRef } = useDeckContextLoss(
    "capture deck",
    useCallback(() => fail(CONTEXT_LOSS_MESSAGE), [fail]),
  );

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

  // The framed view never moves, so waiting for it to settle only delays the capture.
  const {
    layers: viewerLayers,
    effects,
    layerFilter,
  } = useViewerLayers(imagePanelId, false, excludeAnnotationId, observer, 0);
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
    const { ready, empty, dead } = allTilesetsRendered(layers);

    // No tileset selected anything for the framed extent — the region lies
    // off the scanned data. That is a machinery fact. It is distinct from a
    // partially-empty composition (channels done, an overlay grid selecting
    // nothing of its own), which settles and renders what the channels drew.
    if (empty) {
      failedRef.current = true;
      onFailed("The selected area lies outside the scanned region, so there is nothing to export.");
      return;
    }
    // Every tileset finished, some selected tiles, but no sublayer was ever
    // built: every read aborted or came back empty. Terminal — nothing more
    // can arrive, so waiting would park the capture forever.
    if (dead) {
      fail(
        "The image data for the selected area could not be rendered, so the capture was aborted.",
      );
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
  }, [fail, onFailed, onSettled]);

  return (
    <div ref={contextLossContainerRef} style={HIDDEN_STYLE} aria-hidden>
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
        onError={handleDeckError}
        onAfterRender={handleAfterRender}
        getCursor={() => "default"}
      />
    </div>
  );
};
