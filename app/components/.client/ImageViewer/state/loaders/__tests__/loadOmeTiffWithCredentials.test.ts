import {
  stripUnsupportedSubImages,
  isStrippedBeyondRenderBudget,
  isPhantomInterleavedDim,
  parseNominalMagnification,
  normalizeOmePixelsType,
} from "../loadOmeTiffWithCredentials";

function omeImage(
  id: string,
  opts: {
    sizeC: number;
    sizeZ?: number;
    sizeT?: number;
    tiffData?: string[];
    interleaved?: boolean;
    channelSpp?: number[];
    /** Emits an ObjectiveSettings ID inside Image, pointing at this Objective ID. */
    objectiveId?: string;
    instrumentRef?: boolean;
  },
): string {
  const sizeZ = opts.sizeZ ?? 1;
  const sizeT = opts.sizeT ?? 1;
  const spp = opts.channelSpp ?? Array.from({ length: opts.sizeC }, () => 1);
  const channels = spp
    .map((s, i) => `<Channel ID="Channel:${id}:${i}" SamplesPerPixel="${s}"/>`)
    .join("");
  const tiffData = (opts.tiffData ?? [`<TiffData IFD="0"/>`]).join("");
  const interleaved = opts.interleaved ? ` Interleaved="true"` : "";
  const instrumentRef =
    opts.instrumentRef === false ? "" : `<InstrumentRef ID="Instrument:${id}"/>`;
  const objectiveSettings = opts.objectiveId ? `<ObjectiveSettings ID="${opts.objectiveId}"/>` : "";
  return (
    `<Image ID="Image:${id}" Name="${id}">` +
    `${instrumentRef}${objectiveSettings}` +
    `<Pixels DimensionOrder="XYCZT" Type="uint8" SizeX="64" SizeY="64"` +
    ` SizeZ="${sizeZ}" SizeC="${opts.sizeC}" SizeT="${sizeT}"${interleaved}>` +
    `${channels}${tiffData}</Pixels></Image>`
  );
}

/** Sibling Instrument block — Objective lives here per the OME schema, not inside Image. */
function omeInstrument(id: string, objectives: string[]): string {
  return `<Instrument ID="Instrument:${id}">${objectives.join("")}</Instrument>`;
}

function omeObjective(id: string, nominalMagnification?: string): string {
  return (
    `<Objective ID="${id}" LensNA="0.4"` +
    (nominalMagnification === undefined ? "" : ` NominalMagnification="${nominalMagnification}"`) +
    "/>"
  );
}

function wrap(...parts: string[]): string {
  const ns = `xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"`;
  return `<OME ${ns}>${parts.join("")}</OME>`;
}

describe("stripUnsupportedSubImages", () => {
  test("strips RGB sub-images whose TiffData declares fewer planes than SizeZ*SizeT*SizeC", () => {
    const data = omeImage("0", {
      sizeC: 4,
      tiffData: [
        `<TiffData IFD="0"/>`,
        `<TiffData IFD="1"/>`,
        `<TiffData IFD="2"/>`,
        `<TiffData IFD="3"/>`,
      ],
    });
    const thumbnail = omeImage("1", { sizeC: 3, tiffData: [`<TiffData IFD="4"/>`] });
    const overview = omeImage("2", { sizeC: 3, tiffData: [`<TiffData IFD="5"/>`] });
    const result = stripUnsupportedSubImages(wrap(data, thumbnail, overview));

    expect(result).toContain('ID="Image:0"');
    expect(result).not.toContain('ID="Image:1"');
    expect(result).not.toContain('ID="Image:2"');
  });

  test("leaves legacy pyramid files with bare TiffData untouched", () => {
    // Bare <TiffData/> means "the whole file" per the OME schema — one per
    // resolution Image is the common legacy-pyramid convention and must not
    // be treated as a SizeC mismatch.
    const omexml = wrap(
      omeImage("0", { sizeC: 3, tiffData: [`<TiffData/>`] }),
      omeImage("1", { sizeC: 3, tiffData: [`<TiffData/>`] }),
      omeImage("2", { sizeC: 3, tiffData: [`<TiffData/>`] }),
    );
    expect(stripUnsupportedSubImages(omexml)).toBe(omexml);
  });

  test("leaves images untouched when TiffData PlaneCount covers all planes", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 4, tiffData: [`<TiffData IFD="0" PlaneCount="4"/>`] }),
      omeImage("1", { sizeC: 3, sizeZ: 3, tiffData: [`<TiffData IFD="4" PlaneCount="9"/>`] }),
    );
    expect(stripUnsupportedSubImages(omexml)).toBe(omexml);
  });

  test("strips sub-images declared via Channel SamplesPerPixel > 1", () => {
    const data = omeImage("0", { sizeC: 4, tiffData: [`<TiffData IFD="0" PlaneCount="4"/>`] });
    // One logical channel carrying three components — one IFD total.
    const label = omeImage("1", {
      sizeC: 3,
      channelSpp: [3],
      tiffData: [`<TiffData/>`],
    });
    const result = stripUnsupportedSubImages(wrap(data, label));

    expect(result).toContain('ID="Image:0"');
    expect(result).not.toContain('ID="Image:1"');
  });

  test("strips sub-images declared via Pixels Interleaved=true", () => {
    const data = omeImage("0", { sizeC: 4, tiffData: [`<TiffData IFD="0" PlaneCount="4"/>`] });
    const overview = omeImage("1", {
      sizeC: 3,
      interleaved: true,
      tiffData: [`<TiffData/>`],
    });
    const result = stripUnsupportedSubImages(wrap(data, overview));

    expect(result).toContain('ID="Image:0"');
    expect(result).not.toContain('ID="Image:1"');
  });

  test("strips from the first incompatible image to the end", () => {
    // A well-formed image after a mis-declared one cannot be indexed
    // correctly either — viv's IFD accounting is already polluted — so it is
    // stripped along with the rest to keep the kept images contiguous.
    const data = omeImage("0", { sizeC: 4, tiffData: [`<TiffData IFD="0" PlaneCount="4"/>`] });
    const thumbnail = omeImage("1", { sizeC: 3, tiffData: [`<TiffData IFD="4"/>`] });
    const second = omeImage("2", { sizeC: 2, tiffData: [`<TiffData IFD="5" PlaneCount="2"/>`] });
    const result = stripUnsupportedSubImages(wrap(data, thumbnail, second));

    expect(result).toContain('ID="Image:0"');
    expect(result).not.toContain('ID="Image:1"');
    expect(result).not.toContain('ID="Image:2"');
  });

  test("returns single-image OME-XML unchanged, even when mis-declared", () => {
    const omexml = wrap(omeImage("0", { sizeC: 3, tiffData: [`<TiffData IFD="0"/>`] }));
    expect(stripUnsupportedSubImages(omexml)).toBe(omexml);
  });
});

describe("isStrippedBeyondRenderBudget", () => {
  test("flags a non-tiled IFD with thousands of single-row strips", () => {
    expect(isStrippedBeyondRenderBudget({ hasTileOffsets: false, stripCount: 14004 })).toBe(true);
  });

  test("allows tiled IFDs regardless of strip layout", () => {
    expect(isStrippedBeyondRenderBudget({ hasTileOffsets: true, stripCount: 14004 })).toBe(false);
  });

  test("allows small stripped IFDs", () => {
    expect(isStrippedBeyondRenderBudget({ hasTileOffsets: false, stripCount: 64 })).toBe(false);
    expect(isStrippedBeyondRenderBudget({ hasTileOffsets: false, stripCount: 0 })).toBe(false);
  });
});

describe("parseNominalMagnification", () => {
  test("resolves the first Image's Objective via InstrumentRef and ObjectiveSettings", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 1, objectiveId: "Objective:0:0" }),
      omeInstrument("0", [omeObjective("Objective:0:0", "40")]),
      omeImage("1", { sizeC: 1, objectiveId: "Objective:1:0" }),
      omeInstrument("1", [omeObjective("Objective:1:0", "20")]),
    );
    expect(parseNominalMagnification(omexml)).toBe(40);
  });

  test("prefers the ObjectiveSettings-selected objective over the instrument's first", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 1, objectiveId: "Objective:0:1" }),
      omeInstrument("0", [omeObjective("Objective:0:0", "4"), omeObjective("Objective:0:1", "63")]),
    );
    expect(parseNominalMagnification(omexml)).toBe(63);
  });

  test("resolves objective IDs containing regex metacharacters", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 1, objectiveId: "Objective:(63x)" }),
      omeInstrument("0", [omeObjective("Objective:(63x)", "63")]),
    );
    expect(parseNominalMagnification(omexml)).toBe(63);
  });

  test("resolves instrument IDs containing regex metacharacters", () => {
    const omexml = wrap(
      omeImage("0(", { sizeC: 1, objectiveId: "Objective:0(:0" }),
      omeInstrument("0(", [omeObjective("Objective:0(:0", "40")]),
    );
    expect(parseNominalMagnification(omexml)).toBe(40);
  });

  test("falls back to the referenced Instrument's first Objective without ObjectiveSettings", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 1 }),
      omeInstrument("0", [omeObjective("Objective:0:0"), omeObjective("Objective:0:1", "63")]),
    );
    expect(parseNominalMagnification(omexml)).toBe(63);
  });

  test("falls back to any document Objective when the Image has no InstrumentRef", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 1, instrumentRef: false }),
      omeInstrument("0", [omeObjective("Objective:0:0", "20")]),
    );
    expect(parseNominalMagnification(omexml)).toBe(20);
  });

  test("parses float magnification values", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 1, objectiveId: "Objective:0:0" }),
      omeInstrument("0", [omeObjective("Objective:0:0", "63.0")]),
    );
    expect(parseNominalMagnification(omexml)).toBe(63);
  });

  test("rejects non-positive NominalMagnification values", () => {
    const omexml = wrap(
      omeImage("0", { sizeC: 1, objectiveId: "Objective:0:0" }),
      omeInstrument("0", [omeObjective("Objective:0:0", "0")]),
    );
    expect(parseNominalMagnification(omexml)).toBeUndefined();
  });

  test("returns undefined when no Objective is declared", () => {
    const omexml = wrap(omeImage("0", { sizeC: 1 }));
    expect(parseNominalMagnification(omexml)).toBeUndefined();
    expect(parseNominalMagnification("not xml at all")).toBeUndefined();
  });
});

describe("normalizeOmePixelsType", () => {
  const metadata = (type: string) => ({ Pixels: { Type: type } });

  test.each([
    ["uint8", "Uint8"],
    ["uint16", "Uint16"],
    ["uint32", "Uint32"],
    ["int8", "Int8"],
    ["int16", "Int16"],
    ["int32", "Int32"],
    ["float", "Float32"],
    ["double", "Float64"],
  ])("normalises OME-XML %s to %s", (raw, expected) => {
    expect(normalizeOmePixelsType(metadata(raw)).Pixels.Type).toBe(expected);
  });

  test("leaves already-canonical types unchanged", () => {
    expect(normalizeOmePixelsType(metadata("Uint16")).Pixels.Type).toBe("Uint16");
  });

  test("returns the metadata object itself", () => {
    const m = metadata("uint16");
    expect(normalizeOmePixelsType(m)).toBe(m);
  });

  test("throws on an unknown pixel type instead of yielding a silent empty label", () => {
    expect(() => normalizeOmePixelsType(metadata("bit"))).toThrow(/Unknown pixel type/);
  });
});

describe("isPhantomInterleavedDim", () => {
  test("treats absent SamplesPerPixel as planar (OME default 1)", () => {
    expect(
      isPhantomInterleavedDim({ Interleaved: true, Channels: [{}, { SamplesPerPixel: 1 }] }),
    ).toBe(true);
  });

  test("keeps genuine interleaved RGB (SamplesPerPixel > 1)", () => {
    expect(isPhantomInterleavedDim({ Interleaved: true, Channels: [{ SamplesPerPixel: 3 }] })).toBe(
      false,
    );
  });

  test("requires interleaved metadata and at least one channel", () => {
    expect(isPhantomInterleavedDim({ Interleaved: false, Channels: [{}] })).toBe(false);
    expect(isPhantomInterleavedDim({ Interleaved: true, Channels: [] })).toBe(false);
    expect(isPhantomInterleavedDim({})).toBe(false);
  });
});
