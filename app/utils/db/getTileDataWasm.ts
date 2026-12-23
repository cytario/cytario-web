import { type Table } from "apache-arrow";

import { createDatabase, releaseDatabase } from "./createDatabase";
import { ensureSpatialLoaded } from "./ensureSpatialLoaded";
import { getGeomQuery, type FrameDensity, type QueryBounds } from "./getGeomQuery";
import { type OverlayConfig } from "./overlayConfig";
import { resolveResourceId } from "../connectionsStore/selectors";

interface TileIndex {
  z: number;
  x: number;
  y: number;
}
export interface PointRow extends Record<string, unknown> {
  id: string | number;
  x: number;
  y: number;
}

export async function getTileDataWasm(
  resourceId: string,
  tileIndex: TileIndex,
  markerColumns: string[] = [],
  config?: OverlayConfig | null,
  bounds?: QueryBounds | null,
  density?: FrameDensity | null,
): Promise<Table | null> {
  try {
    const { credentials, region, endpoint, s3Uri } = resolveResourceId(resourceId);
    const connection = await createDatabase(resourceId, credentials, { region, endpoint });
    try {
      await ensureSpatialLoaded(connection);
      const tileQuery = getGeomQuery(
        s3Uri,
        tileIndex,
        markerColumns,
        config,
        bounds ?? undefined,
        density ?? undefined,
      );
      const arrowTable = await connection.query(tileQuery);

      if (arrowTable.numRows === 0) {
        return null;
      }

      // DuckDB-WASM bundles its own apache-arrow; runtime-compatible but
      // structurally different to TypeScript.
      return arrowTable as unknown as Table;
    } finally {
      releaseDatabase(resourceId);
    }
  } catch (error) {
    console.error(`[getTileDataWasm] Error fetching tile data:`, error);
    throw error;
  }
}
