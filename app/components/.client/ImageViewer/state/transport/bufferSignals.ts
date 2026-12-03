/**
 * The AbortSignal of the tile read that fetched each buffer, for decode
 * overflow eviction: geotiff calls decode(fileDirectory, buffer) without the
 * signal, so the buffer itself is the only channel it can travel through.
 * Weak: the map never keeps a buffer alive.
 */
const bufferSignals = new WeakMap<ArrayBuffer, AbortSignal>();

export const markBufferSignal = (buffer: ArrayBuffer, signal: AbortSignal): void => {
  bufferSignals.set(buffer, signal);
};

export const signalOfBuffer = (buffer: ArrayBuffer): AbortSignal | undefined =>
  bufferSignals.get(buffer);
