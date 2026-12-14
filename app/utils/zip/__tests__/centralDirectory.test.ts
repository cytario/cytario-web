import { zipSync, strToU8 } from "fflate";
import { describe, expect, test, vi } from "vitest";

import {
  CENTRAL_DIRECTORY_CAP_BYTES,
  CorruptArchiveError,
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

  test("reports an unbrowsable archive for data-descriptor (streaming) entries", async () => {
    const entries = [{ name: "streamed.bin", flags: 0b1000 }];
    const archive = archiveFromEntries(entries);
    const { signedFetch } = makeBucket(archive);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", archive.length);
    expect(index).toMatchObject({ status: "unbrowsable", reason: "data-descriptor" });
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
      extractZipMember(vi.fn() as unknown as SignedFetch, "https://s3/Data.zip", member),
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

  test("refuses members over the extraction cap even when the metadata lies", async () => {
    // A real zip bomb: small compressed input, huge inflated output. The
    // cap must bind on the inflated result, not the declared size.
    const compressedPayload = strToU8("0".repeat(64));
    const bomb = zipSync(
      { "uncompressed.bin": [compressedPayload, { level: 9 }] },
      { mtime: new Date("2026-01-01T00:00:00Z") },
    );
    const { signedFetch } = makeBucket(bomb);
    const index = await readZipIndex(signedFetch, "https://s3/Data.zip", bomb.length);
    const member = locate(index, "uncompressed.bin");

    const honestCap = member.uncompressedSize; // declare a cap below the real size
    await expect(
      extractZipMember(signedFetch, "https://s3/Data.zip", member, {
        maxUncompressed: Math.floor(honestCap / 2),
        fileSize: bomb.length,
      }),
    ).rejects.toThrow(/preview limit/);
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
