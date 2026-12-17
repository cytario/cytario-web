import { loadOmeTiff } from "@cytario/viv";
import { globals } from "geotiff";

import { ensureDecoderPool } from "../decoders/genericDecoder";
import type { Image, Loader } from "../store/core/ome.tif.types";
import { BlobTiffClient } from "../transport/BlobTiffClient";
import { openTiff } from "../transport/openTiff";
import { SigV4TiffClient } from "../transport/SigV4TiffClient";
import { normalizePixelType } from "@cytario/plugin-api";
import type { LoadOptions } from "@cytario/plugin-api";

// `.ome.tif(f)` → `.offsets.json` (returns null for non-OME-TIFF URLs).
function getOffsetsUrl(tiffUrl: string): string | null {
  const match = tiffUrl.match(/\.ome\.tiff?$/i);
  if (!match) return null;
  return tiffUrl.replace(/\.ome\.tiff?$/i, ".offsets.json");
}

interface OmeImageBlock {
  block: string;
  sizeZ: number;
  sizeC: number;
  sizeT: number;
  interleaved: boolean;
  channelSamples: number[];
  tiffData: { ifd?: number; planeCount?: number }[];
}

function attrNum(attrs: string, name: string): number | undefined {
  const match = new RegExp(`${name}="(\\d+)"`).exec(attrs);
  return match ? Number(match[1]) : undefined;
}

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * NominalMagnification of the first Image's Objective. Objective elements live
 * under <Instrument>, a sibling of <Image>, so the first Image is resolved via
 * its InstrumentRef / ObjectiveSettings ID; viv's OME-XML parse drops
 * Instrument entirely. Non-positive values are treated as absent.
 */
export function parseNominalMagnification(omexml: string): number | undefined {
  const readFirst = (scope: string): number | undefined => {
    for (const objective of scope.matchAll(/<Objective\b[^>]*>/g)) {
      const match = /NominalMagnification="([\d.]+)"/.exec(objective[0]);
      if (!match) continue;
      const value = Number(match[1]);
      if (value > 0) return value;
    }
    return undefined;
  };

  const firstImage = /<Image\b[^>]*>[\s\S]*?<\/Image>/.exec(omexml);
  if (!firstImage) return undefined;

  const instrumentRef = /<InstrumentRef\b[^>]*\bID="([^"]+)"/.exec(firstImage[0]);
  if (instrumentRef) {
    const instrument = new RegExp(
      `<Instrument\\b[^>]*\\bID="${escapeForRegExp(instrumentRef[1])}"[\\s\\S]*?</Instrument>`,
    ).exec(omexml);
    if (instrument) {
      const objectiveSettingsId = /<ObjectiveSettings\b[^>]*\bID="([^"]+)"/.exec(firstImage[0]);
      if (objectiveSettingsId) {
        const objective = new RegExp(
          `<Objective\\b[^>]*\\bID="${escapeForRegExp(objectiveSettingsId[1])}"[^>]*>`,
        ).exec(instrument[0]);
        const fromSettings = objective ? readFirst(objective[0]) : undefined;
        if (fromSettings !== undefined) return fromSettings;
      }
      const fromInstrument = readFirst(instrument[0]);
      if (fromInstrument !== undefined) return fromInstrument;
    }
  }

  return readFirst(omexml);
}

/**
 * viv's OME-XML schema yields the raw lower-case enum ("uint16", "float");
 * PixelType is canonical casing and "float"/"double" are not in it, so map
 * the OME float aliases before normalising.
 */
export function normalizeOmePixelsType<T extends { Pixels: { Type: string } }>(metadata: T): T {
  const rawType = metadata?.Pixels?.Type;
  if (rawType) {
    const omeFloatAlias: Record<string, string> = { float: "float32", double: "float64" };
    metadata.Pixels.Type = normalizePixelType(omeFloatAlias[rawType] ?? rawType);
  }
  return metadata;
}

function parseOmeImageBlock(block: string, body: string): OmeImageBlock | null {
  const pixels = /<Pixels\b([^>]*)>/.exec(body);
  if (!pixels) return null;
  const pxAttrs = pixels[1];
  const sizeZ = attrNum(pxAttrs, "SizeZ");
  const sizeC = attrNum(pxAttrs, "SizeC");
  const sizeT = attrNum(pxAttrs, "SizeT");
  if (!sizeZ || !sizeC || !sizeT) return null;

  const channelSamples = [...body.matchAll(/<Channel\b([^>]*)>/g)].map(
    (cm) => attrNum(cm[1], "SamplesPerPixel") ?? 1,
  );
  const tiffData = [...body.matchAll(/<TiffData\b([^>]*)>/g)].map((tm) => ({
    ifd: attrNum(tm[1], "IFD"),
    planeCount: attrNum(tm[1], "PlaneCount"),
  }));

  return {
    block,
    sizeZ,
    sizeC,
    sizeT,
    interleaved: /Interleaved="(true|1)"/.test(pxAttrs),
    channelSamples,
    tiffData,
  };
}

/**
 * Whether the image's declared storage breaks viv's IFD accounting, which
 * assumes every OME Image occupies exactly SizeZ*SizeT*SizeC IFDs. An image
 * is provably incompatible when its OME-XML declares interleaved storage
 * (one IFD per z-t plane, not one per channel) via Channel SamplesPerPixel
 * or Pixels Interleaved, or when its TiffData plane coverage — PlaneCount,
 * else 1 when IFD is given (OME-XML defaults) — doesn't cover every plane.
 * A bare TiffData means "the whole file" per the schema and proves nothing.
 */
function breaksVivIfdMath(img: OmeImageBlock): boolean {
  const { sizeZ, sizeT, sizeC, interleaved, channelSamples, tiffData } = img;
  const expected = sizeZ * sizeT * sizeC;
  if (interleaved || channelSamples.some((spp) => spp > 1)) {
    return sizeZ * sizeT !== expected;
  }
  let declared = 0;
  for (const td of tiffData) {
    if (td.planeCount !== undefined) {
      declared += td.planeCount;
    } else if (td.ifd !== undefined) {
      declared += 1;
    } else {
      return false;
    }
  }
  return declared !== expected;
}

/**
 * Strips OME Images viv cannot index. viv's single-file loader walks IFDs as
 * SizeZ*SizeT*SizeC blocks per Image and — without SubIFDs — uses the Image
 * count as the resolution-level count, so an interleaved RGB sub-image
 * (thumbnail/overview/label: SizeC=3 stored in one IFD) overruns the IFD
 * chain with GeoTIFFImageIndexError and inflates the level count. The first
 * Image is always kept; stripping runs from the first incompatible Image to
 * the end so the kept Images' IFD accounting stays contiguous.
 */
export function stripUnsupportedSubImages(omexml: string): string {
  const images: OmeImageBlock[] = [];
  for (const m of omexml.matchAll(/<Image\b[^>]*>([\s\S]*?)<\/Image>/g)) {
    const parsed = parseOmeImageBlock(m[0], m[1]);
    if (parsed) images.push(parsed);
  }

  if (images.length <= 1) return omexml;

  const firstBad = images.findIndex((img, i) => i > 0 && breaksVivIfdMath(img));
  if (firstBad === -1) return omexml;

  let result = omexml;
  for (const img of images.slice(firstBad)) {
    result = result.replace(img.block, "");
  }
  return result;
}

// A stripped (non-tiled) TIFF with far more strips than a single tile can
// aggregate makes every tile render issue thousands of single-row range
// requests + decodes, saturating the main thread. Refuse such files instead
// of freezing the tab; small stripped files stay well under this.
const MAX_RENDERABLE_STRIPS = 512;

export class NonTiledOmeTiffError extends Error {
  constructor(stripCount: number) {
    super(
      `OME-TIFF is not tile-based: ${stripCount} strips (single-strip rows) — ` +
        "re-encode it as a tiled pyramidal OME-TIFF (e.g. 512×512 tiles) to view it here.",
    );
    this.name = "NonTiledOmeTiffError";
  }
}

/** Whether the IFD is stripped with more strips than tile rendering can bear. */
export function isStrippedBeyondRenderBudget(ifd: {
  hasTileOffsets: boolean;
  stripCount: number;
}): boolean {
  return !ifd.hasTileOffsets && ifd.stripCount > MAX_RENDERABLE_STRIPS;
}

/**
 * Whether Interleaved=true metadata is a planar lie: every channel is planar
 * (SamplesPerPixel defaults to 1 when absent). Viv then appends a phantom _c=3
 * dim and routes tiles to the 8-bit RGB BitmapLayer instead of XRLayer.
 */
export function isPhantomInterleavedDim(pixels: {
  Interleaved?: unknown;
  Channels?: Array<{ SamplesPerPixel?: number }> | undefined;
}): boolean {
  const channels = pixels.Channels ?? [];
  return (
    pixels.Interleaved === true &&
    channels.length > 0 &&
    channels.every((channel) => (channel.SamplesPerPixel ?? 1) === 1)
  );
}
/** Load an OME-TIFF via SigV4-signed S3 requests or a local file source; delegates to viv. */
export async function loadOmeTiffWithCredentials(
  s3Url: string,
  opts: LoadOptions,
): Promise<{ data: Loader; metadata: Image }> {
  const { signal, headers } = opts;

  // Start the decode pool before the first tile request: a cold open's
  // request storm can abort worker script loads, which would otherwise hang
  // every decode on a worker that never starts.
  if (!opts.source) ensureDecoderPool();

  let offsets: number[] | undefined = opts.offsets;

  let client: SigV4TiffClient | BlobTiffClient;
  if (opts.source) {
    // Local open: the name is the dispatch key, the File is the byte source;
    // no sidecar fetch and no signed fetch happen.
    client = new BlobTiffClient(s3Url, opts.source);
  } else {
    // Sidecar is optional — fetch only if caller did not pre-supply offsets.
    // Caller-supplied headers must reach EVERY network request the handler issues,
    // including the sidecar fetch.
    const offsetsUrl = getOffsetsUrl(s3Url);
    if (offsetsUrl) {
      try {
        const res = await opts.signedFetch(offsetsUrl, { signal, headers });
        if (res.ok) {
          const json: unknown = await res.json();
          if (Array.isArray(json) && json.every((v) => typeof v === "number")) {
            offsets = json;
          }
        }
      } catch {
        // Sidecar is optional.
      }
    }
    client = new SigV4TiffClient(s3Url, opts.signedFetch, headers);
  }

  // cacheSize must match viv's internal Infinity to avoid block eviction during IFD
  // parsing of large pyramidal TIFFs. Caller-supplied headers flow into the transport
  // so geotiff's per-tile fetches inherit them.
  const source = await openTiff(client);

  // INTERIM WORKAROUND (root-cause-over-workaround rule): relies on geotiff.js caching
  // the parsed IFD (ifdRequests[0]) and viv reading the same fileDirectory object
  // reference — neither is guaranteed API. The upstream fix is for viv's singlefile
  // loader to honor TiffData IFD/PlaneCount; remove this block and
  // stripUnsupportedSubImages once the upstream loader indexes such files natively.
  // Pre-read IFD 0 and strip sub-images viv cannot index (see stripUnsupportedSubImages).
  let nominalMagnification: number | undefined;
  try {
    const firstImage = await source.getImage(0);
    const fileDirectory = firstImage.fileDirectory;
    const hasTileOffsets = fileDirectory.hasTag("TileOffsets");
    const stripOffsets = hasTileOffsets
      ? undefined
      : ((await fileDirectory.loadValue("StripOffsets")) as ArrayLike<unknown> | undefined);
    const stripCount = stripOffsets?.length ?? 0;
    if (isStrippedBeyondRenderBudget({ hasTileOffsets, stripCount })) {
      throw new NonTiledOmeTiffError(stripCount);
    }
    const omexml = await fileDirectory.loadValue("ImageDescription");
    if (typeof omexml === "string") {
      nominalMagnification = parseNominalMagnification(omexml);
      const stripped = stripUnsupportedSubImages(omexml);
      if (stripped !== omexml) {
        console.warn(
          "[loadOmeTiffWithCredentials] Stripping sub-images viv cannot " +
            "index (RGB thumbnail/overview/label) from OME-XML to prevent " +
            "IFD chain overrun.",
        );
        // geotiff 3 IFDs are tag maps read via loadValue(); the mutation lands
        // in their actualized map, which every loadValue() answers from.
        fileDirectory.actualizedFields.set(globals.tags.ImageDescription, stripped);
      }
    }
  } catch (error) {
    // A deliberate refusal must reach the viewer's error state; anything else
    // falls through so viv's loadOmeTiff surfaces the real error.
    if (error instanceof NonTiledOmeTiffError) throw error;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await (loadOmeTiff as any)("", { source, offsets });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pixels = (result.metadata as any)?.Pixels;

  if (isPhantomInterleavedDim(pixels)) {
    console.warn(
      "[loadOmeTiffWithCredentials] OME-XML claims Interleaved=true but " +
        "all channels have SamplesPerPixel=1 — stripping phantom _c=3 dim.",
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const level of result.data as any[]) {
      if (
        level?.shape?.[level.shape.length - 1] === 3 &&
        level?.labels?.[level.labels.length - 1] === "_c"
      ) {
        level.shape = level.shape.slice(0, -1);
        level.labels = level.labels.slice(0, -1);
      }
    }
    pixels.Interleaved = false;
  }

  if (nominalMagnification !== undefined) {
    (result.metadata as Image).NominalMagnification = nominalMagnification;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  normalizeOmePixelsType(result.metadata as any);

  // Pixel reads bypass the block cache (SignalRoutedTiffSource), so a tile's
  // abort cancels only its own request.
  for (const level of result.data as Loader) {
    level.supportsAbortableTileReads = true;
  }

  return {
    data: result.data as unknown as Loader,
    metadata: result.metadata as unknown as Image,
  };
}
