/**
 * Runs `callback` once the browser is idle, falling back to a macrotask where
 * `requestIdleCallback` is unavailable (Safari). Returns a cancel function that
 * makes the pending callback a no-op.
 */
export function whenIdle(callback: () => void): () => void {
  let cancelled = false;
  const run = () => {
    if (!cancelled) callback();
  };
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(run, { timeout: 2000 });
    return () => {
      cancelled = true;
      cancelIdleCallback(handle);
    };
  }
  const handle = setTimeout(run, 0);
  return () => {
    cancelled = true;
    clearTimeout(handle);
  };
}
