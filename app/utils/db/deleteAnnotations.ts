import { SidecarRepository } from "./sidecarRepository";

/** Deletes one annotation set's sidecar from S3 (idempotent, so a retry after a
 *  partially-completed flush is safe). */
export async function deleteAnnotations(resourceId: string, setId: string): Promise<void> {
  await new SidecarRepository(resourceId, setId).delete("annotations");
}
