import { describe, expect, test } from "vitest";

import { collectFiles, isJunkPath, normalizeObjectPath } from "../directoryPicker";

const file = (name: string, relativePath = "") => {
  const picked = new File([new ArrayBuffer(1)], name, { type: "text/plain" });
  if (relativePath) {
    Object.defineProperty(picked, "webkitRelativePath", { value: relativePath });
  }
  return picked;
};

describe("isJunkPath", () => {
  test("filters exact junk names case-insensitively", () => {
    expect(isJunkPath(".DS_Store")).toBe(true);
    expect(isJunkPath("folder/.ds_store")).toBe(true);
    expect(isJunkPath("Desktop.ini")).toBe(true);
    expect(isJunkPath("sub/THUMBS.DB")).toBe(true);
  });

  test("filters resource-fork and office lock prefixes", () => {
    expect(isJunkPath("._slide.svs")).toBe(true);
    expect(isJunkPath("folder/._nested.png")).toBe(true);
    expect(isJunkPath("~$report.docx")).toBe(true);
  });

  test("filters __MACOSX segments anywhere in the path", () => {
    expect(isJunkPath("__MACOSX/slide.svs")).toBe(true);
    expect(isJunkPath("folder/__MACOSX/._a")).toBe(true);
  });

  test("filters .tmp suffixes", () => {
    expect(isJunkPath("build.tmp")).toBe(true);
    expect(isJunkPath("folder/scratch.TMP")).toBe(true);
  });

  test("filters paths through leaf-directory bundle names", () => {
    expect(isJunkPath("scan.vsi/slide.dat")).toBe(true);
    expect(isJunkPath("folder/scan.mrxs/tile.bin")).toBe(true);
    expect(isJunkPath("folder/scan.zarr/inner.dat")).toBe(true);
  });

  test("keeps a bare leaf-named file pick (the last segment is the filename)", () => {
    expect(isJunkPath("archive.zarr")).toBe(false);
    expect(isJunkPath("lab/slide.vsi")).toBe(false);
  });

  test("keeps real payloads", () => {
    expect(isJunkPath("slide.svs")).toBe(false);
    expect(isJunkPath("folder/slide.ome.tiff")).toBe(false);
    expect(isJunkPath("report.pdf")).toBe(false);
    expect(isJunkPath("tmp-notes.txt")).toBe(false);
  });
});

describe("normalizeObjectPath", () => {
  test("uses webkitRelativePath for directory picks", () => {
    const picked = file("a.png", "myfolder/sub/a.png");
    expect(normalizeObjectPath(picked, true)).toBe("myfolder/sub/a.png");
  });

  test("uses the bare name for file picks", () => {
    const picked = file("a.png", "ignored/png");
    expect(normalizeObjectPath(picked, false)).toBe("a.png");
  });

  test("falls back to the name when the relative path is empty", () => {
    const picked = file("a.png");
    expect(normalizeObjectPath(picked, true)).toBe("a.png");
  });
});

describe("collectFiles", () => {
  test("returns normalized entries for a file pick", () => {
    const files = [file("a.png"), file("b.txt")];
    const picked = collectFiles(files, { directory: false });
    expect(picked.map((entry) => entry.objectPath)).toEqual(["a.png", "b.txt"]);
  });

  test("filters junk from a directory pick", () => {
    const files = [
      file("slide.svs", "batch/slide.svs"),
      file(".DS_Store", "batch/.DS_Store"),
      file("._slide.svs", "batch/._slide.svs"),
      file("meta.json", "batch/__MACOSX/meta.json"),
      file("notes.txt", "batch/notes.txt"),
    ];
    const picked = collectFiles(files, { directory: true });
    expect(picked.map((entry) => entry.objectPath)).toEqual(["batch/slide.svs", "batch/notes.txt"]);
  });
});
