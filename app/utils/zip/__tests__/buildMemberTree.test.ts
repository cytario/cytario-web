import { describe, expect, test } from "vitest";

import { buildMemberTree } from "../buildMemberTree";
import type { ZipMember } from "../centralDirectory";

const member = (name: string, overrides: Partial<ZipMember> = {}): ZipMember => ({
  name,
  compressedSize: 10,
  uncompressedSize: 20,
  localHeaderOffset: 0,
  compressionMethod: 8,
  crc32: 0,
  encrypted: false,
  dataDescriptor: false,
  directory: name.endsWith("/"),
  ...overrides,
});

describe("buildMemberTree", () => {
  test("members are grouped into nested directories", () => {
    const tree = buildMemberTree([
      member("README.md"),
      member("reports/summary.csv"),
      member("reports/scan-report.pdf"),
      member("overlays/"),
    ]);

    expect(tree.map((node) => node.name)).toEqual(["overlays", "reports", "README.md"]);
    const reports = tree.find((node) => node.name === "reports");
    expect(reports?.type).toBe("directory");
    expect(reports?.children?.map((node) => node.name)).toEqual(["scan-report.pdf", "summary.csv"]);
  });

  test("a directory member entry and its implicit path fold into one node", () => {
    const tree = buildMemberTree([member("a/b.txt"), member("a/")]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.name).toBe("a");
    expect(tree[0]?.children?.map((node) => node.name)).toEqual(["b.txt"]);
  });

  test("directories sort before files, then alphabetically", () => {
    const tree = buildMemberTree([
      member("z-file.txt"),
      member("a-dir/inner.txt"),
      member("b.txt"),
    ]);
    expect(tree.map((node) => node.name)).toEqual(["a-dir", "b.txt", "z-file.txt"]);
  });

  test("file nodes carry their archive member", () => {
    const archive = member("notes.md");
    const tree = buildMemberTree([archive]);
    expect(tree[0]?.member).toBe(archive);
  });

  test("a file and a directory sharing one path render once (first entry wins)", () => {
    const tree = buildMemberTree([member("a"), member("a/")]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.type).toBe("file");

    const reversed = buildMemberTree([member("a/"), member("a")]);
    expect(reversed).toHaveLength(1);
    expect(reversed[0]?.type).toBe("directory");
  });

  test("duplicate file members render once (first entry wins)", () => {
    const first = member("dup.txt", { uncompressedSize: 1 });
    const second = member("dup.txt", { uncompressedSize: 2 });
    const tree = buildMemberTree([first, second]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.member).toBe(first);
  });

  test("a member under a path a file already claimed is dropped, never misplaced", () => {
    const tree = buildMemberTree([member("a"), member("a/b.txt")]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.type).toBe("file");
    expect(tree[0]?.children).toBeUndefined();
  });

  test("dot and dot-dot segments never create nodes", () => {
    const tree = buildMemberTree([member("./b.txt"), member("../c.txt"), member("a//d.txt")]);
    expect(tree.map((node) => node.name)).toEqual(["a", "b.txt", "c.txt"]);
    expect(tree.find((node) => node.name === "a")?.children?.map((node) => node.name)).toEqual([
      "d.txt",
    ]);
  });
});
