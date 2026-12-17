import { fromCustomClient, type GeoTIFF, type GeoTIFFImage } from "geotiff";

import {
  SignalRoutedTiffSource,
  TIFF_SOURCE_OPTIONS,
  type TiffClient,
  type TiffSource,
} from "./SignalRoutedTiffSource";

/**
 * geotiff 3 defers the offset arrays to first access and reads them one element
 * at a time, so a raster read would issue one range request per strip. Loading
 * the arrays up front keeps the read in a single tick, which the block merge
 * needs. Absent tags resolve without a request.
 */
async function preloadOffsetArrays(image: GeoTIFFImage): Promise<GeoTIFFImage> {
  const { fileDirectory } = image;
  await Promise.all([
    fileDirectory.loadValue("TileOffsets"),
    fileDirectory.loadValue("TileByteCounts"),
    fileDirectory.loadValue("StripOffsets"),
    fileDirectory.loadValue("StripByteCounts"),
  ]);
  return image;
}

/**
 * Opens a GeoTIFF over the host's byte-range client: geotiff's block cache
 * for metadata reads, a signal-routed source for pixel reads so aborting a
 * tile cancels only its own request.
 */
export async function openTiff(client: TiffClient): Promise<GeoTIFF> {
  const tiff = await fromCustomClient(client as never, TIFF_SOURCE_OPTIONS);
  // geotiff builds every GeoTIFFImage over `tiff.source`, so swapping it here
  // routes all later reads; fromCustomClient offers no way to pass it in.
  const source = new SignalRoutedTiffSource(tiff.source as unknown as TiffSource, client);
  tiff.source = source as never;

  const getImage = tiff.getImage.bind(tiff);
  tiff.getImage = async (index = 0) => preloadOffsetArrays(await getImage(index));
  return tiff;
}
