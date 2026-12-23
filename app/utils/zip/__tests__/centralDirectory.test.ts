import { zipSync, strToU8 } from "fflate";
import { describe, expect, test, vi } from "vitest";

import {
  CENTRAL_DIRECTORY_CAP_BYTES,
  CorruptArchiveError,
  MemberTooLargeError,
  extractZipMember,
  readZipIndex,
  type ZipMember,
} from "../centralDirectory";
import type { SignedFetch } from "~/utils/signedFetch";

/**
 * In-memory S3: serves one object as ranged GETs (206 with the exact slice)
 * plus a HEAD, and records every issued range so the request-cost assertions
 * can pin the ≤3-request contract.
 */
function makeBucket(bytes: Uint8Array, responseStatus = 206) {
  const ranges: Array<[number, number]> = [];
  const signedFetch: SignedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>)?.Range ?? "";
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      return new Response(null, {
        status: 200,
        headers: { "Content-Length": String(bytes.length) },
      });
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    ranges.push([start, end]);
    const clampedEnd = Math.min(end, bytes.length - 1);
    return new Response(bytes.slice(start, clampedEnd + 1), {
      status: responseStatus,
      headers: {
        "Content-Range": `bytes ${start}-${clampedEnd}/${bytes.length}`,
      },
    });
  });
  return { signedFetch, ranges };
}

/** A plain (non-ZIP64) archive with deflated members. */
function plainArchive(): Uint8Array {
  return zipSync(
    {
      "README.md": strToU8("# Results bundle\n"),
      "reports/summary.csv": strToU8("slide,cells\n"),
    },
    { level: 6, mtime: new Date("2026-01-01T00:00:00Z") },
  );
}

interface RawEntry {
  name: string;
  flags: number;
  compressedSize?: number;
  uncompressedSize?: number;
  localHeaderOffset?: number;
  extra?: Uint8Array;
}

function uint16Bytes(value: number) {
  return new Uint8Array([value & 0xff, (value >> 8) & 0xff]);
}

function uint32Bytes(value: number) {
  return new Uint8Array([
    value & 0xff,
    (value >> 8) & 0xff,
    (value >> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function uint64Bytes(value: number) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
}

function centralDirectoryEntry(entry: RawEntry) {
  const name = new TextEncoder().encode(entry.name);
  const extra = entry.extra ?? new Uint8Array(0);
  const out = new Uint8Array(46 + name.length + extra.length);
  out.set([0x50, 0x4b, 0x01, 0x02], 0); // central directory signature
  out.set(uint16Bytes(20), 4); // version made by
  out.set(uint16Bytes(20), 6); // version needed
  out.set(uint16Bytes(entry.flags), 8);
  out.set(uint16Bytes(8), 10); // method: deflate
  out.set(uint16Bytes(0), 12); // mtime
  out.set(uint16Bytes(0x21), 14); // mdate (valid, non-zero)
  out.set(uint32Bytes(0), 16); // crc32
  out.set(uint32Bytes(entry.compressedSize ?? 10), 20);
  out.set(uint32Bytes(entry.uncompressedSize ?? 10), 24);
  out.set(uint16Bytes(name.length), 28);
  out.set(uint16Bytes(extra.length), 30);
  out.set(uint16Bytes(0), 32); // comment length
  out.set(uint16Bytes(0), 34); // disk number
  out.set(uint16Bytes(0), 36); // internal attrs
  out.set(uint32Bytes(0), 38); // external attrs
  out.set(uint32Bytes(entry.localHeaderOffset ?? 0), 42);
  out.set(name, 46);
  out.set(extra, 46 + name.length);
  return out;
}

function joinBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

interface AssemblyOptions {
  zip64?: boolean;
  clampEntryCount?: boolean;
}

/** Assemble a full archive from raw central-directory entries + a fake body. */
function archiveFromEntries(entries: RawEntry[], options: AssemblyOptions = {}) {
  const body = strToU8("x".repeat(64));
  const directory = joinBytes(entries.map(centralDirectoryEntry));
  const directoryOffset = body.length;

  const eocd = new Uint8Array(22);
  eocd.set([0x50, 0x4b, 0x05, 0x06], 0);
  eocd.set(uint16Bytes(options.clampEntryCount ? 0xffff : entries.length), 10);
  eocd.set(uint32Bytes(directory.length), 12);
  eocd.set(uint32Bytes(directoryOffset), 16);

  if (!options.zip64) return joinBytes([body, directory, eocd]);

  const zip64Eocd = new Uint8Array(56);
  zip64Eocd.set([0x50, 0x4b, 0x06, 0x06], 0);
  new DataView(zip64Eocd.buffer).setBigUint64(4, BigInt(44), true); // record size
  new DataView(zip64Eocd.buffer).setBigUint64(24, BigInt(entries.length), true); // entries this disk
  new DataView(zip64Eocd.buffer).setBigUint64(32, BigInt(entries.length), true); // total entries
  new DataView(zip64Eocd.buffer).setBigUint64(40, BigInt(directory.length), true); // directory size
  new DataView(zip64Eocd.buffer).setBigUint64(48, BigInt(directoryOffset), true); // directory offset

  const locator = new Uint8Array(20);
  locator.set([0x50, 0x4b, 0x06, 0x07], 0);
  new DataView(locator.buffer).setBigUint64(8, BigInt(directoryOffset + directory.length), true);

  return joinBytes([body, directory, zip64Eocd, locator, eocd]);
}

/** ZIP64 entry: sentinels in the fixed fields, truth in the 0x0001 extra. */
function asZip64(entries: RawEntry[], sizeBeyond32Bits: number) {
  return entries.map((entry) => ({
    ...entry,
    compressedSize: 0xffffffff,
    uncompressedSize: 0xffffffff,
    localHeaderOffset: 0xffffffff,
    extra: joinBytes([
      uint16Bytes(0x0001),
      uint16Bytes(24),
      uint64Bytes(sizeBeyond32Bits),
      uint64Bytes(entry.compressedSize ?? 10),
      uint64Bytes(100),
    ]),
  }));
}

/**
 * A real, valid deflate member whose central-directory entry lies about its
 * uncompressed size. The compressed bytes genuinely expand to
 * `realUncompressed`; the directory row claims `declaredUncompressed` — the
 * shape of a zip bomb that slips past a declared-size pre-check.
 */
function buildLyingArchive(
  name: string,
  realUncompressed: number,
  declaredUncompressed: number,
): Uint8Array {
  const payload = new Uint8Array(realUncompressed);
  for (let index = 0; index < payload.length; index += 4096) payload[index] = index & 0xff;

  const real = zipSync({ [name]: payload }, { level: 9, mtime: new Date("2026-01-01T00:00:00Z") });
  const archive = new Uint8Array(real);

  // Patch the central-directory entry's uncompressed-size field (offset 24).
  const view = new DataView(archive.buffer);
  for (let offset = 0; offset + 46 <= archive.length; offset += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) continue;
    view.setUint32(offset + 24, declaredUncompressed, true);
    // The local header carries the same field (offset 22); patch it too so no
    // reader could disagree with the directory row.
    const localOffset = view.getUint32(offset + 42, true);
    if (localOffset + 30 <= archive.length && view.getUint32(localOffset, true) === 0x04034b50) {
      view.setUint32(localOffset + 22, declaredUncompressed, true);
    }
    return archive;
  }
  throw new Error("buildLyingArchive: no central-directory entry found");
}

/**
 * A real archive in the streaming (bit 3) shape: the local header's CRC and
 * sizes are zero, a data descriptor follows the member's bytes, and only the
 * central directory carries the real values. This is what `zip` emits when it
 * writes to a non-seekable sink (stdout, a pipe).
 */
function buildStreamingArchive(name: string, content: string): Uint8Array {
  const written = zipSync(
    { [name]: strToU8(content) },
    { level: 6, mtime: new Date("2026-01-01T00:00:00Z") },
  );
  const archive = new Uint8Array(written);
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const eocdOffset = archive.length - 22;
  if (view.getUint32(eocdOffset, true) !== 0x06054b50) throw new Error("expected EOCD at the tail");
  const directoryOffset = view.getUint32(eocdOffset + 16, true);

  // Local header: bit 3 set, CRC and sizes zeroed; the directory keeps the truth.
  view.setUint16(6, view.getUint16(6, true) | 0b1000, true);
  view.setUint32(14, 0, true);
  view.setUint32(18, 0, true);
  view.setUint32(22, 0, true);
  view.setUint16(directoryOffset + 8, view.getUint16(directoryOffset + 8, true) | 0b1000, true);

  const descriptor = new Uint8Array(16);
  new DataView(descriptor.buffer).setUint32(0, 0x08074b50, true);
  descriptor.set(archive.subarray(directoryOffset + 16, directoryOffset + 28), 4);

  const out = new Uint8Array(archive.length + descriptor.length);
  out.set(archive.subarray(0, directoryOffset), 0);
  out.set(descriptor, directoryOffset);
  out.set(archive.subarray(directoryOffset), directoryOffset + descriptor.length);
  new DataView(out.buffer).setUint32(
    out.length - 22 + 16,
    directoryOffset + descriptor.length,
    true,
  );
  return out;
}

describe("readZipIndex", () => {
  test("lists a plain archive's members in 2 ranged requests", async () => {
    const archive = plainArchive();
    const { signedFetch, ranges } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/data.zip", archive.length);

    expect(index).toMatchObject({ status: "ok", truncated: false });
    if (index.status !== "ok") return;
    const names = index.members.map((member) => member.name).sort();
    expect(names).toEqual(["README.md", "reports/summary.csv"]);
    // One tail probe (EOCD) + one central-directory read.
    expect(ranges.length).toBe(2);
  });

  test("parses a ZIP64 archive with clamped classic fields (locator + extended EOCD + entry extra)", async () => {
    const entries = asZip64([{ name: "big.bin", flags: 0 }], 5_000_000_000);
    const archive = archiveFromEntries(entries, {
      zip64: true,
      clampEntryCount: true,
    });
    const { signedFetch, ranges } = makeBucket(archive);

    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({ status: "ok", truncated: false });
    if (index.status !== "ok") return;
    expect(index.members).toHaveLength(1);
    expect(index.members[0]?.uncompressedSize).toBe(5_000_000_000);
    expect(index.members[0]?.localHeaderOffset).toBe(100);
    // Probe + ZIP64 EOCD + directory = the ≤3-request contract for ZIP64.
    expect(ranges.length).toBe(3);
  });

  test("reads the entry count from the ZIP64 EOCD when the classic count is clamped", async () => {
    const entries = [
      { name: "a.txt", flags: 0 },
      { name: "b.txt", flags: 0 },
    ];
    const archive = archiveFromEntries(entries, {
      zip64: true,
      clampEntryCount: true,
    });
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);

    expect(index).toMatchObject({ status: "ok" });
    if (index.status !== "ok") return;
    expect(index.members).toHaveLength(2);
  });

  test("a 22-byte EOCD-only (empty) archive lists as empty, not as a ZIP64 error", async () => {
    const eocd = new Uint8Array(22);
    eocd.set([0x50, 0x4b, 0x05, 0x06], 0);
    const { signedFetch } = makeBucket(eocd);
    const index = await readZipIndex(signedFetch, "https://s3/empty.zip", eocd.length);
    expect(index).toEqual({ status: "ok", members: [], truncated: false });
  });

  test("rejects a non-ZIP payload with an explicit error", async () => {
    const { signedFetch } = makeBucket(new TextEncoder().encode("not a zip at all, really"));
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", 23);
    expect(index).toMatchObject({
      status: "error",
      message: expect.stringContaining("Not a ZIP archive"),
    });
  });

  test("rejects a corrupt central-directory offset", async () => {
    const entries = [{ name: "a.txt", flags: 0 }];
    const archive = archiveFromEntries(entries);
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    view.setUint32(archive.length - 22 + 16, 0xffff_fff0, true); // EOCD directory offset
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({
      status: "error",
      message: expect.stringContaining("out of bounds"),
    });
  });

  test("lists a data-descriptor (bit 3) archive and extracts its member", async () => {
    const archive = buildStreamingArchive("streamed.txt", "streamed body\n");
    const { signedFetch } = makeBucket(archive);
    // The local header really is zeroed: only the directory knows the sizes.
    expect(new DataView(archive.buffer, archive.byteOffset).getUint32(18, true)).toBe(0);

    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({ status: "ok", truncated: false });
    if (index.status !== "ok") return;
    const member = index.members[0]!;
    expect(member.name).toBe("streamed.txt");
    expect(member.dataDescriptor).toBe(true);

    const blob = await extractZipMember(signedFetch, "https://s3/Data.zip", member, {
      fileSize: archive.length,
    });
    expect(await blob.text()).toBe("streamed body\n");
  });

  test("reports a corrupt archive when the directory ends before its declared entry count", async () => {
    // The EOCD claims three entries; the directory slice holds one, uncapped.
    const entries = [{ name: "a.txt", flags: 0 }];
    const archive = archiveFromEntries(entries);
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    view.setUint16(archive.length - 22 + 10, 3, true); // EOCD entry count
    const { signedFetch } = makeBucket(archive);

    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({
      status: "error",
      message: expect.stringContaining("Corrupt archive"),
    });
  });

  test("reports a corrupt archive when a directory row has a bad signature", async () => {
    const entries = [
      { name: "a.txt", flags: 0 },
      { name: "b.txt", flags: 0 },
    ];
    const archive = archiveFromEntries(entries);
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    // Clobber the second row's signature, then declare a slice that covers both.
    const firstSize = 46 + "a.txt".length;
    view.setUint32(64 + firstSize, 0, true);
    const { signedFetch } = makeBucket(archive);

    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({
      status: "error",
      message: expect.stringContaining("Corrupt archive"),
    });
  });

  test("reports a corrupt archive for a ZIP64 entry field beyond 2^53", async () => {
    const entries = asZip64([{ name: "huge.bin", flags: 0 }], 2 ** 53);
    const archive = archiveFromEntries(entries, { zip64: true });
    const { signedFetch } = makeBucket(archive);

    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({
      status: "error",
      message: expect.stringContaining("Corrupt archive"),
    });
  });

  test("rejects a ZIP64 locator pointing past the end of the file", async () => {
    const entries = [{ name: "a.txt", flags: 0 }];
    const archive = archiveFromEntries(entries, { zip64: true });
    const locatorOffset = archive.length - 22 - 20;
    new DataView(archive.buffer, archive.byteOffset).setBigUint64(
      locatorOffset + 8,
      BigInt(archive.length - 10),
      true,
    );
    const { signedFetch, ranges } = makeBucket(archive);

    await expect(readZipIndex(signedFetch, "https://s3/Data.zip", archive.length)).rejects.toThrow(
      /beyond end of file/,
    );
    // The tail probe is the only read: no fetch is issued for the bad offset.
    expect(ranges).toHaveLength(1);
  });

  test("reports an unbrowsable archive for encrypted entries", async () => {
    const entries = [{ name: "secret.txt", flags: 0b1 }];
    const archive = archiveFromEntries(entries);
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({ status: "unbrowsable", reason: "encrypted" });
  });

  test("truncates an oversized central directory and reports it", async () => {
    // A real directory spanning the cap: entries of exactly 92 bytes each
    // (fixed 46 + 46-byte name) need ~183k members. The file is large
    // enough that the directory genuinely fits inside it — only the cap
    // truncates the read.
    const name = "member/".padEnd(39, "n") + "m00000000.bin";
    const bytesPerEntry = 46 + name.length;
    const entryCount = Math.ceil((CENTRAL_DIRECTORY_CAP_BYTES + 65_536) / bytesPerEntry);
    const archive = archiveFromEntries(
      Array.from({ length: entryCount }, (_, index) => ({
        name: `member/${`${index}`.padStart(39, "n")}${index}.bin`,
        flags: 0,
        compressedSize: 1,
        uncompressedSize: 1,
      })),
    );
    const { signedFetch, ranges } = makeBucket(archive);

    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({ status: "ok", truncated: true });
    if (index.status !== "ok") return;
    expect(index.members.length).toBeLessThan(entryCount);
    const directoryFetch = ranges[ranges.length - 1]!;
    expect(directoryFetch[1] - directoryFetch[0] + 1).toBe(CENTRAL_DIRECTORY_CAP_BYTES);
  }, 30_000);

  test("refuses responses that ignored the Range header (200 instead of 206)", async () => {
    const archive = plainArchive();
    const { signedFetch } = makeBucket(archive, 200);
    await expect(readZipIndex(signedFetch, "https://s3/Data.zip", archive.length)).rejects.toThrow(
      /ranged request/,
    );
  });

  test("rejects a central directory that runs past the end of the file", async () => {
    const entries = [{ name: "a.txt", flags: 0 }];
    const archive = archiveFromEntries(entries);
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    view.setUint32(archive.length - 22 + 12, 0x7fff_ffff, true); // directory size beyond file
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({
      status: "error",
      message: expect.stringContaining("past end of file"),
    });
  });
});

describe("extractZipMember", () => {
  const locate = (index: Awaited<ReturnType<typeof readZipIndex>>, name: string) => {
    if (index.status !== "ok") throw new Error("expected ok index");
    const found = index.members.find((entry) => entry.name === name);
    if (!found) throw new Error(`missing member ${name}`);
    return found;
  };

  test("round-trips a deflated member", async () => {
    const archive = zipSync(
      { "notes.md": strToU8("# Notes\n") },
      { level: 6, mtime: new Date("2026-01-01T00:00:00Z") },
    );
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    const member = locate(index, "notes.md");

    const blob = await extractZipMember(signedFetch, "https://s3/Data.zip", member, {
      fileSize: archive.length,
    });
    expect(await blob.text()).toBe("# Notes\n");
  });

  test("round-trips a stored (method 0) member", async () => {
    const archive = zipSync(
      { "stored.txt": strToU8("plain") },
      { level: 0, mtime: new Date("2026-01-01T00:00:00Z") },
    );
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    const member = locate(index, "stored.txt");

    expect(member.compressionMethod).toBe(0);
    const blob = await extractZipMember(signedFetch, "https://s3/Data.zip", member, {
      fileSize: archive.length,
    });
    expect(await blob.text()).toBe("plain");
  });

  test("throws on an unsupported compression method", async () => {
    const member: ZipMember = {
      name: "a.txt",
      compressedSize: 4,
      uncompressedSize: 4,
      localHeaderOffset: 0,
      compressionMethod: 12,
      crc32: 0,
      encrypted: false,
      dataDescriptor: false,
      directory: false,
    };
    await expect(
      extractZipMember(vi.fn() as unknown as SignedFetch, "https://s3/Data.zip", member, {
        fileSize: 1024,
      }),
    ).rejects.toThrow(/Unsupported compression method/);
  });

  test("throws a named error on a corrupt local header", async () => {
    const entries = [{ name: "a.txt", flags: 0 }];
    const archive = archiveFromEntries(entries);
    archive.set([0, 0, 0, 0], 0); // clobber the local header at offset 0
    const { signedFetch } = makeBucket(archive);
    const member: ZipMember = {
      name: "a.txt",
      compressedSize: 10,
      uncompressedSize: 10,
      localHeaderOffset: 0,
      compressionMethod: 8,
      crc32: 0,
      encrypted: false,
      dataDescriptor: false,
      directory: false,
    };
    await expect(
      extractZipMember(signedFetch, "https://s3/Data.zip", member, {
        fileSize: archive.length,
      }),
    ).rejects.toThrow(CorruptArchiveError);
  });

  test("inflates a member whose declared size is honest", async () => {
    const payload = new Uint8Array(256 * 1024);
    payload.fill(7);
    const archive = zipSync(
      { "honest.bin": payload },
      { level: 9, mtime: new Date("2026-01-01T00:00:00Z") },
    );
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    const member = locate(index, "honest.bin");

    const blob = await extractZipMember(signedFetch, "https://s3/Data.zip", member, {
      maxUncompressed: 1024 * 1024,
      fileSize: archive.length,
    });
    expect(blob.size).toBe(payload.length);
  });

  test("aborts a lying zip bomb on the inflated stream, not the declared size", async () => {
    // A real 1 MB member (compresses to ~1 KB) whose central directory lies:
    // it claims 100 uncompressed bytes, so the declared-size pre-check passes
    // and only the in-flight cap can stop the expansion.
    const declaredSize = 100;
    const archive = buildLyingArchive("bomb.bin", 1024 * 1024, declaredSize);
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    const member = locate(index, "bomb.bin");
    expect(member.uncompressedSize).toBe(declaredSize);

    const error = await extractZipMember(signedFetch, "https://s3/Data.zip", member, {
      maxUncompressed: 64 * 1024,
      fileSize: archive.length,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MemberTooLargeError);
    // The abort lands just past the 64 KB cap, not at the full 1 MB
    // expansion a post-hoc check would report.
    expect((error as Error).message).toContain("KB and exceeds the 64.0 KB");
  });

  test("rejects a lying member whose real expansion does not match the declared size", async () => {
    // With a cap far above the real expansion the member inflates fully and
    // then fails the declared-size check — the cap never lets garbage through.
    const archive = buildLyingArchive("mismatch.bin", 64 * 1024, 100);
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    const member = locate(index, "mismatch.bin");

    await expect(
      extractZipMember(signedFetch, "https://s3/Data.zip", member, {
        maxUncompressed: 1024 * 1024,
        fileSize: archive.length,
      }),
    ).rejects.toThrow(/does not match the central directory/);
  });

  test("a member that declares content with no compressed bytes is corrupt, not empty", async () => {
    const member: ZipMember = {
      name: "liar.txt",
      compressedSize: 0,
      uncompressedSize: 1024,
      localHeaderOffset: 0,
      compressionMethod: 8,
      crc32: 0,
      encrypted: false,
      dataDescriptor: false,
      directory: false,
    };
    await expect(
      extractZipMember(vi.fn() as unknown as SignedFetch, "https://s3/Data.zip", member, {
        fileSize: 1024,
      }),
    ).rejects.toThrow(/declares content with no data/);
  });

  test("a genuinely empty member extracts to an empty blob", async () => {
    const member: ZipMember = {
      name: "empty.txt",
      compressedSize: 0,
      uncompressedSize: 0,
      localHeaderOffset: 0,
      compressionMethod: 8,
      crc32: 0,
      encrypted: false,
      dataDescriptor: false,
      directory: false,
    };
    const blob = await extractZipMember(
      vi.fn() as unknown as SignedFetch,
      "https://s3/Data.zip",
      member,
      { fileSize: 1024 },
    );
    expect(blob.size).toBe(0);
  });

  test("refuses a member whose declared data runs past the archive end", async () => {
    const member: ZipMember = {
      name: "liar.bin",
      compressedSize: 4_000_000_000,
      uncompressedSize: 1024,
      localHeaderOffset: 0,
      compressionMethod: 0,
      crc32: 0,
      encrypted: false,
      dataDescriptor: false,
      directory: false,
    };
    const archive = archiveFromEntries([{ name: "x.txt", flags: 0 }]);
    const { signedFetch } = makeBucket(archive);
    await expect(
      extractZipMember(signedFetch, "https://s3/Data.zip", member, {
        fileSize: archive.length,
      }),
    ).rejects.toThrow(/Corrupt archive/);
  });

  test("rejects an inflated member whose CRC does not match", async () => {
    const archive = zipSync(
      { "notes.md": strToU8("# Notes\n") },
      {
        level: 6,
        mtime: new Date("2026-01-01T00:00:00Z"),
      },
    );
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    const member = { ...locate(index, "notes.md") };
    member.crc32 = (member.crc32 + 1) >>> 0; // a lying central directory

    await expect(
      extractZipMember(signedFetch, "https://s3/Data.zip", member, {
        fileSize: archive.length,
      }),
    ).rejects.toThrow(/CRC check/);
  });
});
