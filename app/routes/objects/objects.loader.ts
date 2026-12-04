import { Credentials } from "@aws-sdk/client-sts";
import { type LoaderFunctionArgs } from "react-router";

import { ConnectionConfig } from "~/.generated/client";
import { authContext } from "~/.server/auth/authMiddleware";
import type { ClientConnectionProvider } from "~/.server/auth/getSessionCredentials";
import { lockedConnectionRedirect } from "~/.server/auth/lockedConnectionRedirect";
import { sessionContext } from "~/.server/auth/sessionMiddleware";
import { TreeNode } from "~/components/DirectoryView/buildDirectoryTree";
import { getConnection } from "~/routes/connections/connections.server";
import { isLeafDirectoryPath } from "~/utils/leafDirectory";
import { type NotificationInput } from "~/utils/notifications";
import {
  ConnectionPrefixError,
  getName,
  prefixSchema,
  resolveConnectionPrefix,
} from "~/utils/pathUtils";

export interface BucketRouteServerLoaderResponse {
  connectionId: string;
  connectionName: string;
  bucketName: string;
  urlPath: string;
  pathName: string;
  name: string;
  credentials: Credentials | null;
  /** The connection's provider projection, so the first listing does not
   * depend on client-store seeding timing. */
  provider: ClientConnectionProvider | null;
  connectionConfig: ConnectionConfig;
  serverDeterminedSingleFile: boolean;
  pendingClientLoad: boolean;
  connectionError: string | undefined;
}

export interface BucketRouteLoaderResponse extends BucketRouteServerLoaderResponse {
  nodes: TreeNode[];
  isSingleFile?: boolean;
  /** Set when the client loader recognized an extensionless zarr store
   *  directory by its root markers — the route then dispatches to the image
   *  viewer path regardless of the extension-less name's file category. */
  isStoreDirectory?: boolean;
  notification?: NotificationInput;
}

export const loader = async ({ params, context }: LoaderFunctionArgs) => {
  const {
    user,
    requestOrganization,
    credentials: connectionsCredentials,
    credentialErrors,
    connectionProviders,
    lockedConnections,
  } = context.get(authContext);
  const { id: connectionId } = params;

  if (!connectionId) throw new Error("Connection id is required");

  // The gate already refused this request upstream; the guard keeps a
  // credential out of the payload even if that ordering ever changes. A lock
  // discovered mid-session (the listing probe, a revalidation) lands here —
  // a 402 would render the error boundary, so send the reader back to the
  // listing with the notice instead, as the gate's own redirect does. A .data
  // read follows the same redirect: React Router honors it client-side too.
  const locked = lockedConnections.find((candidate) => candidate.id === connectionId);
  if (locked) {
    throw await lockedConnectionRedirect(context.get(sessionContext), requestOrganization, locked);
  }

  const connectionConfig = await getConnection(user, requestOrganization, connectionId);
  if (!connectionConfig) {
    throw new Error("Connection configuration not found");
  }

  const { bucketName, name: connectionName } = connectionConfig;

  const credentials = connectionsCredentials[connectionId] ?? null;
  // A credential-less connection with no recorded mint error is public —
  // credential-less by design, not broken.
  const connectionError = credentials ? undefined : credentialErrors[connectionId];

  const rawUrlPath = params["*"] ?? "";

  const parsed = prefixSchema.safeParse(rawUrlPath);
  if (!parsed.success) {
    throw new Response(parsed.error.issues[0]?.message ?? "Invalid path", { status: 400 });
  }

  let urlPath: string;
  let pathName: string;
  try {
    ({ urlPath, pathName } = resolveConnectionPrefix(connectionConfig.prefix, parsed.data));
  } catch (error) {
    if (error instanceof ConnectionPrefixError) {
      throw new Response(error.message, { status: 400 });
    }
    throw error;
  }
  const name = getName(pathName, bucketName);

  const serverDeterminedSingleFile = isLeafDirectoryPath(pathName);

  const payload: BucketRouteLoaderResponse = {
    connectionId,
    connectionName,
    bucketName,
    urlPath,
    pathName,
    name,
    credentials,
    provider: connectionProviders[connectionId] ?? null,
    connectionConfig,
    serverDeterminedSingleFile,
    pendingClientLoad: connectionError ? false : true,
    nodes: [],
    isSingleFile: serverDeterminedSingleFile,
    connectionError,
  };

  return payload;
};
