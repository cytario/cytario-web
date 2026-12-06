import { describe, expect, test } from "vitest";

import { formatCellValue, isWktPolygon } from "../formatCellValue";

/** DuckDB's own value wrapper: mutable-looking object with a precision-keeping
 *  `toString` and no `toJSON`. */
class DecimalLike {
  constructor(private readonly text: string) {}
  toString() {
    return this.text;
  }
}

describe("formatCellValue", () => {
  test("renders null and undefined as empty, never the string 'null'", () => {
    expect(formatCellValue(null)).toBe("");
    expect(formatCellValue(undefined)).toBe("");
  });

  test("keeps a BigInt exact (no Number coercion)", () => {
    expect(formatCellValue(9007199254740993n)).toBe("9007199254740993");
    expect(formatCellValue(593004n)).toBe("593004");
  });

  test("renders primitives", () => {
    expect(formatCellValue("alpha")).toBe("alpha");
    expect(formatCellValue(1.5)).toBe("1.5");
    expect(formatCellValue(0)).toBe("0");
    expect(formatCellValue(true)).toBe("true");
    expect(formatCellValue(false)).toBe("false");
  });

  test("keeps a DECIMAL's scale through its own toString", () => {
    expect(formatCellValue(new DecimalLike("1234567.891"))).toBe("1234567.891");
    expect(formatCellValue(new DecimalLike("2527.5214767456055"))).toBe("2527.5214767456055");
  });

  test("a DOUBLE column always shows a decimal representation", () => {
    // `String(4099.0)` is "4099", which reads as an integer and hides that the
    // column carries fractions.
    expect(formatCellValue(4099.0, "DOUBLE")).toBe("4099.0");
    expect(formatCellValue(0, "DOUBLE")).toBe("0.0");
    expect(formatCellValue(-3, "FLOAT")).toBe("-3.0");
  });

  test("a DOUBLE column keeps full fractional precision", () => {
    expect(formatCellValue(2527.5214767456055, "DOUBLE")).toBe("2527.5214767456055");
    expect(formatCellValue(0.5, "DOUBLE")).toBe("0.5");
    expect(formatCellValue(-0.1, "REAL")).toBe("-0.1");
  });

  test("an integer-family column is not given a decimal suffix", () => {
    expect(formatCellValue(4099, "BIGINT")).toBe("4099");
    expect(formatCellValue(4099, "INTEGER")).toBe("4099");
    expect(formatCellValue(4099)).toBe("4099");
  });

  test("renders a byte array as hex", () => {
    expect(formatCellValue(new Uint8Array([1, 15, 255]))).toBe("0x010fff");
    expect(formatCellValue(new Uint8Array([]))).toBe("0x");
  });

  test("renders a nested LIST and STRUCT without [object Object]", () => {
    expect(formatCellValue([1, 2, 3])).toBe("[1, 2, 3]");
    expect(formatCellValue({ a: 5, b: "x" })).toBe("{a: 5, b: x}");
    expect(formatCellValue({ inner: [1n, null] })).toBe("{inner: [1, ]}");
  });

  test("renders a Date as ISO", () => {
    expect(formatCellValue(new Date("2024-01-02T03:04:05Z"))).toBe("2024-01-02T03:04:05.000Z");
  });
});

describe("isWktPolygon", () => {
  test("recognizes POLYGON and MULTIPOLYGON with leading space", () => {
    expect(isWktPolygon("POLYGON ((0 0, 1 1, 1 0, 0 0))")).toBe(true);
    expect(isWktPolygon("  multipolygon ((0 0))")).toBe(true);
  });

  test("rejects non-WKT strings and non-strings", () => {
    expect(isWktPolygon("POINT (0 0)")).toBe(false);
    expect(isWktPolygon(42)).toBe(false);
    expect(isWktPolygon(null)).toBe(false);
  });
});
