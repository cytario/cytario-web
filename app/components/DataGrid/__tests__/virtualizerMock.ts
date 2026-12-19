import { vi } from "vitest";

/** Rows the fake virtualizer reports as visible: the real one measures the
 *  scroll container, which happy-dom lays out as zero height. */
export const VIRTUALIZED_ROWS = 20;

interface FakeVirtualizerOptions {
  count: number;
  estimateSize: () => number;
}

/**
 * happy-dom reports a zero-height scroll container, so the real virtualizer
 * (correctly) renders nothing there. The fake reports a fixed window of rows so
 * component tests can assert on rendered cells; the browser still gets the real
 * virtualizer. The mock keeps its call args so tests can assert the wiring.
 */
export const useVirtualizerMock = vi.fn(({ count, estimateSize }: FakeVirtualizerOptions) => {
  const size = estimateSize();
  const visibleCount = Math.min(count, VIRTUALIZED_ROWS);
  const items = Array.from({ length: visibleCount }, (_unused, index) => ({
    index,
    key: index,
    start: index * size,
    end: (index + 1) * size,
    size,
    lane: 0,
  }));

  return {
    getVirtualItems: () => items,
    getTotalSize: () => count * size,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
  };
});
