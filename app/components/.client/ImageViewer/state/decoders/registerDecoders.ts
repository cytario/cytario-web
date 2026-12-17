import { addDecoder, type ImageFileDirectory } from "geotiff";

import type { DecoderParameters } from "./genericDecoder";
import { JP2KDecoder } from "./jp2k-decoder";
import { LZWDecoder } from "./lzwDecoder";

/**
 * geotiff's default parameter extraction (tile/strip block size, predictor,
 * sample layout) plus `samplesPerPixel`, which the generic decoder needs to
 * size an interleaved block: a tile holds one value per sample.
 */
export async function decoderParameters(
  fileDirectory: ImageFileDirectory,
): Promise<DecoderParameters> {
  const tiled = fileDirectory.hasTag("StripOffsets") === false;
  return {
    tileWidth: ((await fileDirectory.loadValue(tiled ? "TileWidth" : "ImageWidth")) as number) ?? 0,
    tileHeight:
      ((await fileDirectory.loadValue(tiled ? "TileLength" : "RowsPerStrip")) as number) ??
      ((await fileDirectory.loadValue("ImageLength")) as number) ??
      0,
    predictor: ((await fileDirectory.loadValue("Predictor")) as number) || 1,
    bitsPerSample: (await fileDirectory.loadValue("BitsPerSample")) ?? 8,
    planarConfiguration: ((await fileDirectory.loadValue("PlanarConfiguration")) as number) || 1,
    samplesPerPixel: ((await fileDirectory.loadValue("SamplesPerPixel")) as number) ?? 1,
  };
}

/**
 * Register geotiff decoders. Idempotent — safe to call from any code path
 * that decodes a TIFF (full viewer or dashboard thumbnails).
 */
let registered = false;
export function registerDecoders(): void {
  if (registered) return;
  addDecoder(5, () => Promise.resolve(LZWDecoder), decoderParameters);
  // All three are raw J2K codestreams: 33003/33005 (Aperio/slideio), 34712 (JPEG 2000 per ISO/IEC 15444-1 — tifffile, GDAL, Bio-Formats).
  addDecoder([33003, 33005, 34712], () => Promise.resolve(JP2KDecoder), decoderParameters);
  registered = true;
}
