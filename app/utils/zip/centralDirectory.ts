import type { SignedFetch } from "~/utils/signedFetch";

/**
 * Reads a ZIP archive's central directory over ranged signed fetches.
 *
 * ZIP is tail-indexed: the end-of-central-directory record (EOCD) sits at
 * the end of the file and names the central directory's offset and size, so
 * the full member listing costs two ranged requests regardless of archive
 * size — a tail probe for the EOCD, then the central directory itself.
 * ZIP64 archives locate an extended EOCD through a locator record 20 bytes
 * before the classic one; every field the classic record clamps at
 * 0xFFFF/0xFFFFFFFF is then taken from the ZIP64 record or the entry's
 * ZIP64 extra field instead.
 *
 * Every field the parser reads is attacker-controlled object metadata, so
 * all sizes and offsets are validated against the known archive size before
 * any fetch, ranged reads must be answered 206 with the requested span, and
 * inflated members are checked against both the declared size and the CRC
 * recorded for them.
 */

const readUint16 = (view: DataView, offset: number) => view.getUint16(offset, true);
const readUint32 = (view: DataView, offset: number) => view.getUint32(offset, true);
const readUint64 = (view: DataView, offset: number) => {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  // ZIP64 fields are only meaningful below 2^53 for this reader; anything
  // beyond is a corrupt or hostile archive, not a size to act on.
  const value = high * 0x1_0000_0000 + low;
  return value > Number.MAX_SAFE_INTEGER ? Number.NaN : value;
};

/** Tail window guaranteeing an EOCD (with its locator and max comment) fits. */
const EOCD_PROBE_SIZE = 66 + 65_535;
export const CENTRAL_DIRECTORY_CAP_BYTES = 16 * 1024 * 1024;

const CLAMP16_MAX = 0xffff;
const CLAMP32_MAX = 0xffff_ffff;

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIRECTORY_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

/** General-purpose bit flags. */
export const ENTRY_FLAG_ENCRYPTED = 0b1;
export const ENTRY_FLAG_DATA_DESCRIPTOR = 0b1000;

export interface ZipMember {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  compressionMethod: number;
  crc32: number;
  encrypted: boolean;
  dataDescriptor: boolean;
  directory: boolean;
}

export type ZipIndex =
  | { status: "ok"; members: ZipMember[]; truncated: boolean }
  | { status: "unbrowsable"; reason: "encrypted" }
  | { status: "error"; message: string };

export interface ZipFetchOptions {
  signal?: AbortSignal;
}

async function fetchRange(
  signedFetch: SignedFetch,
  url: string,
  start: number,
  end: number,
  options: ZipFetchOptions,
): Promise<ArrayBuffer> {
  const response = await signedFetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    signal: options.signal,
  });
  // A 200 here means the endpoint ignored the Range header and would hand
  // back the whole object — never parse an unrequested body.
  if (response.status !== 206) {
    throw new Error(`Storage endpoint did not honor the ranged request (HTTP ${response.status})`);
  }
  return response.arrayBuffer();
}

/** Locate the EOCD in the tail slice, scanning backwards over the comment. */
function findEocd(view: DataView): number | null {
  const minimumSize = 22;
  if (view.byteLength < minimumSize) return null;
  const searchStart = Math.max(0, view.byteLength - minimumSize - 65_535);
  for (let offset = view.byteLength - minimumSize; offset >= searchStart; offset -= 1) {
    if (readUint32(view, offset) === EOCD_SIGNATURE) return offset;
  }
  return null;
}

interface EocdRecord {
  entryCount: number;
  directoryOffset: number;
  directorySize: number;
  zip64EocdOffset: number | null;
}

function parseEocd(view: DataView, eocdOffset: number, fileSize: number): EocdRecord {
  const entryCount = readUint16(view, eocdOffset + 10);
  const directorySize = readUint32(view, eocdOffset + 12);
  const directoryOffset = readUint32(view, eocdOffset + 16);

  const hasSentinels =
    entryCount === CLAMP16_MAX || directorySize === CLAMP32_MAX || directoryOffset === CLAMP32_MAX;

  const locatorOffset = eocdOffset - 20;
  const hasLocator =
    locatorOffset >= 0 && readUint32(view, locatorOffset) === ZIP64_EOCD_LOCATOR_SIGNATURE;

  if (hasSentinels && !hasLocator) {
    throw new Error("ZIP64 sentinels without a ZIP64 EOCD locator");
  }

  if (!hasLocator) {
    // A plain EOCD, or an empty EOCD-only archive: classic fields stand.
    return { entryCount, directoryOffset, directorySize, zip64EocdOffset: null };
  }

  const zip64EocdOffset = readUint64(view, locatorOffset + 8);
  if (Number.isNaN(zip64EocdOffset) || zip64EocdOffset + 56 > fileSize) {
    throw new Error("ZIP64 EOCD offset beyond end of file");
  }
  return { entryCount, directoryOffset, directorySize, zip64EocdOffset };
}

/** Lift the clamped EOCD fields out of the ZIP64 EOCD record. */
async function readZip64Eocd(
  signedFetch: SignedFetch,
  url: string,
  zip64Offset: number,
  classic: EocdRecord,
  options: ZipFetchOptions,
): Promise<EocdRecord> {
  const bytes = await fetchRange(signedFetch, url, zip64Offset, zip64Offset + 55, options);
  const view = new DataView(bytes);
  if (view.byteLength < 56 || readUint32(view, 0) !== ZIP64_EOCD_SIGNATURE) {
    throw new Error("Invalid ZIP64 end-of-central-directory record");
  }
  const readOrNaN = (offset: number) => {
    const value = readUint64(view, offset);
    if (Number.isNaN(value)) throw new Error("Corrupt archive (ZIP64 size beyond 2^53)");
    return value;
  };
  return {
    entryCount: classic.entryCount === CLAMP16_MAX ? readOrNaN(32) : classic.entryCount,
    directorySize: classic.directorySize === CLAMP32_MAX ? readOrNaN(40) : classic.directorySize,
    directoryOffset:
      classic.directoryOffset === CLAMP32_MAX ? readOrNaN(48) : classic.directoryOffset,
    zip64EocdOffset: classic.zip64EocdOffset,
  };
}

/**
 * Parse the central-directory slice into the member index. Encrypted archives
 * are closed as a whole: a partial listing that omits entries would mislead
 * more than it reveals.
 *
 * Data-descriptor (bit 3) entries are ordinary members here: the local header
 * may leave CRC and sizes zero, but the central directory always carries the
 * real values, and this reader takes sizes/CRC from the directory.
 *
 * A stop caused by the 16 MB cap is a truncation; a stop caused by a bad
 * signature, a short read on an uncapped directory, or a NaN size is a corrupt
 * archive and surfaces as an error, never as a partial tree.
 */
function parseCentralDirectory(
  bytes: ArrayBuffer,
  entryCount: number,
  truncated: boolean,
): ZipIndex {
  const view = new DataView(bytes);
  const members: ZipMember[] = [];
  let offset = 0;
  let sawEncrypted = false;
  let corrupt = false;

  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > view.byteLength) {
      corrupt = !truncated;
      break;
    }
    if (readUint32(view, offset) !== CENTRAL_DIRECTORY_ENTRY_SIGNATURE) {
      corrupt = true;
      break;
    }

    const flags = readUint16(view, offset + 8);
    const compressionMethod = readUint16(view, offset + 10);
    const rawCompressedSize = readUint32(view, offset + 20);
    const rawUncompressedSize = readUint32(view, offset + 24);
    const nameLength = readUint16(view, offset + 28);
    const extraLength = readUint16(view, offset + 30);
    const commentLength = readUint16(view, offset + 32);
    const rawLocalHeaderOffset = readUint32(view, offset + 42);

    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > view.byteLength) {
      corrupt = !truncated;
      break;
    }

    const entryCrc32 = readUint32(view, offset + 16);
    const name = new TextDecoder().decode(new Uint8Array(bytes, offset + 46, nameLength));

    let compressedSize = rawCompressedSize;
    let uncompressedSize = rawUncompressedSize;
    let localHeaderOffset = rawLocalHeaderOffset;

    // ZIP64 extra field 0x0001 lifts per-entry clamped sizes/offsets; the
    // fields appear in order and only when the fixed entry clamped them.
    let extraOffset = offset + 46 + nameLength;
    while (extraOffset + 4 <= entryEnd - commentLength) {
      const extraId = readUint16(view, extraOffset);
      const extraSize = readUint16(view, extraOffset + 2);
      if (extraId === 0x0001) {
        let fieldOffset = extraOffset + 4;
        const fieldEnd = extraOffset + 4 + extraSize;
        if (uncompressedSize === CLAMP32_MAX && fieldOffset + 8 <= fieldEnd) {
          uncompressedSize = readUint64(view, fieldOffset);
          fieldOffset += 8;
        }
        if (compressedSize === CLAMP32_MAX && fieldOffset + 8 <= fieldEnd) {
          compressedSize = readUint64(view, fieldOffset);
          fieldOffset += 8;
        }
        if (localHeaderOffset === CLAMP32_MAX && fieldOffset + 8 <= fieldEnd) {
          localHeaderOffset = readUint64(view, fieldOffset);
        }
        break;
      }
      extraOffset += 4 + extraSize;
    }

    offset = entryEnd;

    // A ZIP64 value beyond 2^53 reads as NaN; it is corrupt metadata, not a
    // size to act on (and NaN would silently defeat the range comparisons).
    if (
      Number.isNaN(compressedSize) ||
      Number.isNaN(uncompressedSize) ||
      Number.isNaN(localHeaderOffset)
    ) {
      corrupt = true;
      break;
    }

    const encrypted = (flags & ENTRY_FLAG_ENCRYPTED) !== 0;
    const dataDescriptor = (flags & ENTRY_FLAG_DATA_DESCRIPTOR) !== 0;
    sawEncrypted ||= encrypted;

    members.push({
      name,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      compressionMethod,
      crc32: entryCrc32,
      encrypted,
      dataDescriptor,
      directory: name.endsWith("/"),
    });
  }

  if (corrupt)
    return { status: "error", message: "Corrupt archive (unparseable central directory)" };
  if (sawEncrypted) return { status: "unbrowsable", reason: "encrypted" };

  const indexTruncated = truncated || members.length < entryCount;
  return { status: "ok", members, truncated: indexTruncated };
}

export async function readZipIndex(
  signedFetch: SignedFetch,
  url: string,
  fileSize: number,
  options: ZipFetchOptions = {},
): Promise<ZipIndex> {
  if (fileSize < 22) return { status: "error", message: "File is too small to be a ZIP archive" };

  const probeStart = Math.max(0, fileSize - EOCD_PROBE_SIZE);
  const tailBytes = await fetchRange(
    signedFetch,
    url,
    probeStart,
    probeStart + Math.min(EOCD_PROBE_SIZE, fileSize) - 1,
    options,
  );
  const view = new DataView(tailBytes);

  const eocdOffset = findEocd(view);
  if (eocdOffset === null) {
    return { status: "error", message: "Not a ZIP archive (no end-of-central-directory record)" };
  }

  let record = parseEocd(view, eocdOffset, fileSize);
  if (record.zip64EocdOffset !== null) {
    record = await readZip64Eocd(signedFetch, url, record.zip64EocdOffset, record, options);
  }

  if (
    Number.isNaN(record.directoryOffset) ||
    Number.isNaN(record.directorySize) ||
    Number.isNaN(record.entryCount)
  ) {
    return { status: "error", message: "Corrupt archive (ZIP64 sizes beyond 2^53)" };
  }
  if (record.directoryOffset >= fileSize) {
    return { status: "error", message: "Corrupt archive (central directory offset out of bounds)" };
  }

  if (record.directorySize === 0) {
    return record.entryCount > 0
      ? { status: "error", message: "Corrupt archive (central directory has zero size)" }
      : { status: "ok", members: [], truncated: false };
  }
  if (record.directoryOffset + record.directorySize > fileSize) {
    return {
      status: "error",
      message: "Corrupt archive (central directory runs past end of file)",
    };
  }

  const truncated = record.directorySize > CENTRAL_DIRECTORY_CAP_BYTES;
  const cappedSize = truncated ? CENTRAL_DIRECTORY_CAP_BYTES : record.directorySize;
  const directoryBytes = await fetchRange(
    signedFetch,
    url,
    record.directoryOffset,
    record.directoryOffset + cappedSize - 1,
    options,
  );

  return parseCentralDirectory(directoryBytes, record.entryCount, truncated);
}

export interface ZipExtractOptions extends ZipFetchOptions {
  /** Object size; every range is clamped against it before a fetch is issued. */
  fileSize: number;
  /** The inflated member must not exceed this many bytes. */
  maxUncompressed?: number;
}

/** Extract one member: header check, one bounded body fetch, inflate, verify. */
export async function extractZipMember(
  signedFetch: SignedFetch,
  url: string,
  member: ZipMember,
  options: ZipExtractOptions,
): Promise<Blob> {
  if (member.encrypted) throw new Error("Encrypted members cannot be extracted");

  const maxUncompressed = options.maxUncompressed ?? Number.MAX_SAFE_INTEGER;
  if (member.uncompressedSize > maxUncompressed) {
    throw new MemberTooLargeError(member.uncompressedSize, maxUncompressed);
  }
  if (member.compressionMethod !== 0 && member.compressionMethod !== 8) {
    throw new Error(`Unsupported compression method ${member.compressionMethod}`);
  }

  if (member.compressedSize === 0) {
    // A member with no compressed bytes can only hold content it stores
    // verbatim; anything else claims data it cannot have.
    if (member.uncompressedSize > 0) {
      throw new CorruptArchiveError("Corrupt archive (member declares content with no data)");
    }
    return new Blob([]);
  }

  const fileSize = options.fileSize;
  // All sizes and offsets come from attacker-controlled metadata; bound every
  // one against the object before issuing a fetch.
  if (
    Number.isNaN(member.localHeaderOffset) ||
    Number.isNaN(member.compressedSize) ||
    member.localHeaderOffset + 30 >= fileSize ||
    member.localHeaderOffset + 30 + member.compressedSize > fileSize
  ) {
    throw new CorruptArchiveError("Corrupt archive (member data runs past end of file)");
  }

  const headerEnd = member.localHeaderOffset + 29;
  const headerBytes = await fetchRange(
    signedFetch,
    url,
    member.localHeaderOffset,
    headerEnd,
    options,
  );
  const headerView = new DataView(headerBytes);
  if (headerView.byteLength < 30 || readUint32(headerView, 0) !== LOCAL_HEADER_SIGNATURE) {
    throw new CorruptArchiveError("Corrupt archive (invalid local file header)");
  }
  const nameLength = readUint16(headerView, 26);
  const extraLength = readUint16(headerView, 28);
  const dataOffset = member.localHeaderOffset + 30 + nameLength + extraLength;
  if (dataOffset + member.compressedSize > fileSize) {
    throw new CorruptArchiveError("Corrupt archive (member data runs past end of file)");
  }

  const compressed = await fetchRange(
    signedFetch,
    url,
    dataOffset,
    dataOffset + member.compressedSize - 1,
    options,
  );

  if (member.compressionMethod === 0) {
    return verifyStoredMember(compressed, member);
  }

  const data = await inflateMember(compressed, maxUncompressed);
  if (data.length !== member.uncompressedSize) {
    throw new CorruptArchiveError(
      "Corrupt archive (member size does not match the central directory)",
    );
  }
  if (computeCrc32(data) !== member.crc32 >>> 0) {
    throw new CorruptArchiveError("Corrupt archive (member failed its CRC check)");
  }
  return new Blob([data]);
}

/** A stored member's bytes are the archive bytes — verify then hand over. */
function verifyStoredMember(compressed: ArrayBuffer, member: ZipMember): Blob {
  const bytes = new Uint8Array(compressed);
  if (bytes.length !== member.uncompressedSize) {
    throw new CorruptArchiveError(
      "Corrupt archive (member size does not match the central directory)",
    );
  }
  if (computeCrc32(bytes) !== member.crc32 >>> 0) {
    throw new CorruptArchiveError("Corrupt archive (member failed its CRC check)");
  }
  return new Blob([compressed]);
}

/**
 * Inflate a deflate payload, enforcing the preview cap as the stream expands.
 *
 * `inflate`/`inflateSync` return only after the whole payload is expanded, so
 * a lying central directory (a tiny compressed member claiming a tiny size
 * while expanding to gigabytes) would allocate unbounded before any post-hoc
 * check. Driving fflate's streaming `Inflate` lets the cap abort mid-stream.
 */
async function inflateMember(
  compressed: ArrayBuffer,
  maxUncompressed: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const { Inflate } = await import("fflate");
  const bytes = new Uint8Array(compressed);

  return new Promise((resolve, reject) => {
    // DEFLATE cannot expand beyond ~1032:1, so a chunk whose worst case would
    // already break the cap cannot contribute to a valid member.
    const MAX_DEFLATE_RATIO = 1032;
    const FEED_CHUNK_BYTES = 64 * 1024;

    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;

    const finish = () => {
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }
      return combined as Uint8Array<ArrayBuffer>;
    };

    const stream = new Inflate((chunk, final) => {
      if (settled) return;
      if (total + chunk.length > maxUncompressed) {
        settled = true;
        reject(new MemberTooLargeError(total + chunk.length, maxUncompressed));
        return;
      }
      total += chunk.length;
      chunks.push(chunk);
      if (final) {
        settled = true;
        resolve(finish());
      }
    });

    let offset = 0;
    while (offset < bytes.length && !settled) {
      const remaining = Math.max(0, maxUncompressed - total);
      const budget = Math.max(1, Math.floor(remaining / MAX_DEFLATE_RATIO));
      const step = Math.min(FEED_CHUNK_BYTES, budget);
      const end = Math.min(offset + step, bytes.length);
      try {
        stream.push(bytes.subarray(offset, end), end >= bytes.length);
      } catch {
        settled = true;
        reject(new CorruptArchiveError("Corrupt archive (member failed to inflate)"));
        return;
      }
      offset = end;
    }

    if (!settled) {
      settled = true;
      // The compressed bytes ran out before fflate saw the end-of-stream
      // marker — a truncated or lying member.
      reject(new CorruptArchiveError("Corrupt archive (member failed to inflate)"));
    }
  });
}

export class CorruptArchiveError extends Error {}

export class MemberTooLargeError extends Error {
  constructor(size: number, cap: number) {
    super(`Member is ${formatBytes(size)} and exceeds the ${formatBytes(cap)} preview limit`);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb8_8320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** Standard CRC-32 (IEEE 802.3), as ZIP records it for every member. */
function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffff_ffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}
