/** A slice of the e2e fixture schema: numeric, struct (unsortable), text and
 *  a hyphenated boolean marker column. */
export const sampleColumns = [
  { name: "object", type: "BIGINT" },
  { name: "x", type: "DOUBLE" },
  { name: "bbox", type: "STRUCT(xmin DOUBLE, ymin DOUBLE)" },
  { name: "marker_positive_cd3", type: "BOOLEAN" },
];

export const sampleRows: Record<string, unknown>[] = [
  { object: 83581n, x: 2527.5214767456055, bbox: null, marker_positive_cd3: true },
  { object: 83588n, x: 2600.5, bbox: null, marker_positive_cd3: false },
];
