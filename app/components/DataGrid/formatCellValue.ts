/**
 * Cell rendering shared by the dataset grid and query results. Values come
 * straight out of Arrow, so every type that cannot survive `String()` is
 * handled explicitly: `BIGINT` arrives as a JS `BigInt` and `Number(bigint)`
 * silently loses precision past 2^53, which is reachable from user SQL.
 */

const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** IEEE-754 column types, as `DESCRIBE` spells them. */
const isFloatingPointColumn = (columnType: string | undefined): boolean =>
  columnType !== undefined && /^(FLOAT|FLOAT4|FLOAT8|DOUBLE|REAL)\b/i.test(columnType.trim());

const formatBytes = (bytes: Uint8Array): string => {
  const hex = Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `0x${hex}`;
};

const formatList = (value: unknown[]): string =>
  `[${value.map((entry) => formatCellValue(entry)).join(", ")}]`;

const formatStruct = (value: Record<string, unknown>): string =>
  `{${Object.entries(value)
    .map(([key, entry]) => `${key}: ${formatCellValue(entry)}`)
    .join(", ")}}`;

/**
 * A DOUBLE column must stay visibly a double: `String(4099.0)` is `"4099"`,
 * which reads as an integer and hides that the column carries fractions.
 * `String(number)` is already the shortest round-tripping representation, so
 * it keeps full precision — only exact integers need the `.0` appended.
 */
function formatFloatingPoint(value: number): string {
  const text = String(value);
  return Number.isInteger(value) && Number.isFinite(value) ? `${text}.0` : text;
}

/**
 * Fidelity-critical string form of a cell: `bigint` never round-trips through
 * `Number`, byte arrays render as hex, and nested LIST/STRUCT values recurse so
 * a query result is never `[object Object]`. DuckDB's own wrapper objects
 * (DECIMAL, TIMESTAMP, LIST) keep their scale through `toString()`.
 *
 * `columnType` is optional because nested values carry no per-element type; when
 * it is a floating-point type an integral number keeps a `.0` suffix.
 */
export function formatCellValue(value: unknown, columnType?: string): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    return isFloatingPointColumn(columnType) ? formatFloatingPoint(value) : String(value);
  }
  if (typeof value === "boolean") return String(value);
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return "";

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return formatBytes(value);
  if (ArrayBuffer.isView(value)) {
    return formatBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (Array.isArray(value)) return formatList(value);

  if (typeof value === "object") {
    if (isPlainObject(value)) {
      const asJson = (value as { toJSON?: () => unknown }).toJSON;
      if (typeof asJson === "function") return formatCellValue(asJson.call(value));
      return formatStruct(value as Record<string, unknown>);
    }
    return String(value);
  }

  return String(value);
}

/** True when a value looks like a WKT polygon, for the geometry cell renderer. */
export function isWktPolygon(value: unknown): value is string {
  return typeof value === "string" && /^\s*(MULTI)?POLYGON/i.test(value);
}
