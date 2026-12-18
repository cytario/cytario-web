import { describe, expect, test } from "vitest";

import { frameBoundsOf } from "../SingleFrameTileset";

describe("frameBoundsOf", () => {
  test("reads the level-0 rectangle out of a non-geospatial tile bbox", () => {
    expect(frameBoundsOf({ left: 10, top: 20, right: 30, bottom: 40 })).toEqual([10, 20, 30, 40]);
  });

  test("returns null for a geospatial bbox, which has no level-0 rectangle", () => {
    expect(frameBoundsOf({ west: 10, north: 20, east: 30, south: 40 })).toBeNull();
  });

  test("returns null when the bbox is missing", () => {
    expect(frameBoundsOf(undefined)).toBeNull();
  });
});
