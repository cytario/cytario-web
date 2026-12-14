import { strToU8 } from "fflate";

interface RawEntry {
  name: string;
  flags: number;
  compressedSize?: number;
  uncompressedSize?: number;
  localHeaderOffset?: number;
}

const uint16Bytes = (value: number) => new Uint8Array([value & 0xff, (value >> 8) & 0xff]);
const uint32Bytes = (value: number) =>
  new Uint8Array([value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24]);

const centralDirectoryEntry = (entry: RawEntry) => {
  const name = new TextEncoder().encode(entry.name);
  const out = new Uint8Array(46 + name.length);
  out.set([0x50, 0x4b, 0x01, 0x02], 0);
  out.set(uint16Bytes(20), 4);
  out.set(uint16Bytes(20), 6);
  out.set(uint16Bytes(entry.flags), 8);
  out.set(uint16Bytes(8), 10);
  out.set(uint16Bytes(0), 12);
  out.set(uint16Bytes(0x21), 14);
  out.set(uint32Bytes(0), 16);
  out.set(uint32Bytes(entry.compressedSize ?? 10), 20);
  out.set(uint32Bytes(entry.uncompressedSize ?? 10), 24);
  out.set(uint16Bytes(name.length), 28);
  out.set(uint16Bytes(0), 30);
  out.set(uint16Bytes(0), 32);
  out.set(uint16Bytes(0), 34);
  out.set(uint16Bytes(0), 36);
  out.set(uint32Bytes(0), 38);
  out.set(uint32Bytes(entry.localHeaderOffset ?? 0), 42);
  out.set(name, 46);
  return out;
};

/** Minimal archive body + central directory + EOCD for UI-state fixtures. */
export function archiveFromEntries(entries: RawEntry[]): Uint8Array {
  const body = strToU8("x".repeat(64));
  const directory = entries.map(centralDirectoryEntry);
  const directoryLength = directory.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(body.length + directoryLength + 22);

  let offset = 0;
  const append = (part: Uint8Array) => {
    out.set(part, offset);
    offset += part.length;
  };

  append(body);
  const directoryOffset = offset;
  for (const part of directory) append(part);

  out.set([0x50, 0x4b, 0x05, 0x06], offset);
  out.set(uint16Bytes(entries.length), offset + 10);
  out.set(uint32Bytes(directoryLength), offset + 12);
  out.set(uint32Bytes(directoryOffset), offset + 16);
  return out;
}
