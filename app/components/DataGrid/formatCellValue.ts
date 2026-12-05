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

const formatBytes = (bytes: Uint8Array): string => {
  const hex = Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `0x${hex}`;
};

const formatList = (value: unknown[]): string => `[${value.map(formatCellValue).join(", ")}]`;

const formatStruct = (value: Record<string, unknown>): string =>
  `{${Object.entries(value)
    .map(([key, entry]) => `${key}: ${formatCellValue(entry)}`)
    .join(", ")}}`;

/**
 * Fidelity-critical string form of a cell: `bigint` never round-trips through
 * `Number`, byte arrays render as hex, and nested LIST/STRUCT values recurse so
 * a query result is never `[object Object]`. DuckDB's own wrapper objects
 * (DECIMAL, TIMESTAMP, LIST) keep their scale through `toString()`.
 */
export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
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
  if (typeof value !== "string") return false;
  const head = value.trimStart().slice(0, 11).toUpperCase();
  return head.startsWith("POLYGON") || head.startsWith("MULTIPOLYGON");
}
