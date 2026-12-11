#!/usr/bin/env node
// Generates the OME-TIFF offsets sidecar (`<image>.offsets.json`) for a
// pyramidal TIFF on S3: the array of IFD byte offsets the viewer's loader
// feeds to geotiff's `parseFileDirectoryAt`, so a warm open skips the slow
// range-request IFD walk (see the SDS's OME-TIFF loading section; the app
// derives the sidecar key via getOffsetKeyForOmeTiff).
//
//   node scripts/generate-ome-tiff-offsets.mjs --bucket cytario-e2e \
//     --key 'Ascent Pharma Group/USL-2024-58461-3.ome.tif' [--profile p] [--out file]
//
// Reads only — the upload is left to the operator (the bucket is shared
// infrastructure; mutating it is a reviewed action).
/* global process, console */
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";

const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

const bucket = arg("bucket");
const key = arg("key");
const profile = arg("profile");
const out = arg("out");
if (!bucket || !key) {
  console.error(
    "usage: generate-ome-tiff-offsets.mjs --bucket <b> --key <k> [--profile p] [--out file]",
  );
  process.exit(1);
}

const client = new S3Client(profile ? { profile } : {});

/** One ranged read: exactly the bytes [start, end] of the object. */
const read = async (start, length) => {
  const response = await client.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: `bytes=${start}-${start + length - 1}`,
    }),
  );
  const chunks = [];
  for await (const chunk of response.Body) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const header = await read(0, 16);
// TIFF header: byte order, magic, then the first IFD offset.
const byteOrder = header.toString("ascii", 0, 2);
const littleEndian = byteOrder === "II";
if (!littleEndian && byteOrder !== "MM") throw new Error(`not a TIFF (byte order ${byteOrder})`);
const rd = {
  16: littleEndian ? (b, o) => b.readUInt16LE(o) : (b, o) => b.readUInt16BE(o),
  32: littleEndian ? (b, o) => b.readUInt32LE(o) : (b, o) => b.readUInt32BE(o),
  64: littleEndian ? (b, o) => Number(b.readBigUInt64LE(o)) : (b, o) => Number(b.readBigInt64BE(o)),
};
const bigTiff = rd[16](header, 2) === 0x2b;
if (!bigTiff && rd[16](header, 2) !== 42) throw new Error("not a classic TIFF (magic mismatch)");
if (bigTiff && rd[16](header, 2) !== 43) throw new Error("not a BigTIFF (magic mismatch)");

const firstIfdOffset = bigTiff ? rd[64](header, 8) : rd[32](header, 4);

// Walk the IFD chain: each directory ends with the offset of the next one
// (0 terminates). An IFD of n entries needs 2 + 12n + 4 bytes (classic) or
// 8 + 20n + 8 (BigTIFF); request generously and re-read wider if truncated.
const offsets = [];
let offset = firstIfdOffset;
const seen = new Set();
while (offset !== 0 && !seen.has(offset)) {
  seen.add(offset);
  offsets.push(offset);

  let slice = await read(offset, 4096);
  const entrySize = bigTiff ? 20 : 12;
  const count = bigTiff ? rd[64](slice, 0) : rd[16](slice, 0);
  const byteSize = count * entrySize + (bigTiff ? 16 : 6);
  if (slice.length < byteSize) slice = await read(offset, byteSize);

  const nextAt = bigTiff ? 8 + count * 20 : 2 + count * 12;
  offset = bigTiff ? rd[64](slice, nextAt) : rd[32](slice, nextAt);
}

if (offset !== 0) throw new Error("IFD chain did not terminate cleanly (offset revisited)");

const json = JSON.stringify(offsets);
if (out) {
  writeFileSync(out, json);
  console.log(`wrote ${offsets.length} IFD offsets to ${out}`);
} else {
  console.log(json);
}
console.error(`${offsets.length} IFDs, first at ${firstIfdOffset}, last chain byte at ${offset}`);
