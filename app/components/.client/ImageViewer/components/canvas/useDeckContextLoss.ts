import { useToast, type ToastData } from "@cytario/design";
import { useCallback, useEffect, useRef } from "react";

const LOSS_MESSAGE =
  "The 3D graphics context for the {surface} was lost or could not be created. Reload the page if it stays unresponsive.";

/** The e2e forensics contract: every recorded loss lands here, keyed by
 *  surface, so a wedged run's artifacts say which surface lost its context
 *  and when. */
const recordLoss = (surface: string, detail: string): void => {
  const w = window as unknown as { __ctxLost?: Record<string, string[]> };
  const losses = { ...(w.__ctxLost ?? {}) };
  losses[surface] = [...(losses[surface] ?? []), `${new Date().toISOString()} ${detail}`];
  w.__ctxLost = losses;
};

export interface DeckContextLossResult {
  /** Spread onto `<DeckGL>`: deck and luma route initialization and async
   *  device-creation errors here — the only error callback deck offers. */
  handleDeckError: (error: Error) => void;
  /** Ref callback for the element that contains the deck's canvas: context
   *  loss arrives as a `webglcontextlost` DOM event that luma's redraw loop
   *  otherwise swallows silently. Attached in the capture phase so it fires
   *  before any listener that could preventDefault. */
  containerRef: (element: HTMLElement | null) => void;
}

/** Surfaces WebGL context loss and device-creation failure on a deck surface:
 * a console error, one toast naming the surface, and the e2e loss record.
 * `onLoss` additionally receives the detail for surface-specific handling —
 * the capture deck routes it to its failure path. A lost context can re-fire
 * the DOM event continuously, so each wiring reports at most once: a
 * surface that already reported stays quiet until it is remounted. */
export const useDeckContextLoss = (
  surface: string,
  onLoss?: (detail: string) => void,
): DeckContextLossResult => {
  const { toast } = useToast();
  const reportedRef = useRef(false);
  // Latest-ref pattern: `report` must keep one stable identity (the DOM
  // listener and the deck prop capture it), while toast and onLoss follow
  // the render's values.
  const toastRef = useRef<((toast: Omit<ToastData, "id">) => void) | null>(null);
  const onLossRef = useRef<((detail: string) => void) | null>(null);
  useEffect(() => {
    toastRef.current = toast;
    onLossRef.current = onLoss ?? null;
  });

  const report = useCallback(
    (detail: string) => {
      if (reportedRef.current) return;
      reportedRef.current = true;
      recordLoss(surface, detail);
      console.error(`WebGL context lost or creation failed on ${surface}: ${detail}`);
      toastRef.current?.({
        variant: "error",
        message: LOSS_MESSAGE.replace("{surface}", surface),
      });
      onLossRef.current?.(detail);
    },
    [surface],
  );

  const containerRef = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;
      const wired = element as HTMLElement & { __ctxLossWired?: boolean };
      if (wired.__ctxLossWired) return;
      wired.__ctxLossWired = true;
      element.addEventListener("webglcontextlost", () => report("webglcontextlost event"), true);
    },
    [report],
  );

  const handleDeckError = useCallback((error: Error) => report(error.message), [report]);

  return { handleDeckError, containerRef };
};
