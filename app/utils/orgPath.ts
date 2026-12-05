// Every org-scoped route lives directly under the alias; a first segment that is not a reserved route is therefore an organization.

/** Top-level paths that can never be an organization alias — they are the platform's own routes. */
export const RESERVED_PATH_ROOTS = [
  "/.well-known",
  "/login",
  "/logout",
  "/auth",
  "/onboarding",
  "/api",
  "/recent",
  "/favorites",
  "/config",
  "/connections",
  "/admin",
  "/plugin",
  "/agent",
  "/local",
] as const;

const RESERVED_ROOT_SET = new Set<string>(RESERVED_PATH_ROOTS);

const ORG_PATH_PATTERN = /^\/([^/]+)(\/.*)?$/;

const isReservedRoot = (pathname: string): boolean => {
  const firstSegment = `/${pathname.split("/").filter(Boolean)[0] ?? ""}`;
  return RESERVED_ROOT_SET.has(firstSegment);
};

/** Prefix `path` with the org's route root; without an org the path is returned untouched (never a half-built `/undefined/…`), and an absolute URL is left alone. */
export function orgPath(organization: string | undefined, path: string): string {
  if (!organization) return path;
  if (/^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith("//")) return path;
  const tail = path.replace(/^\/+/, "");
  const base = `/${encodeURIComponent(organization)}`;
  return tail ? `${base}/${tail}` : base;
}

/** The organization alias carried by `pathname`; reserved top-level routes are never organizations. */
export function organizationFromPath(pathname: string): string | undefined {
  // Strip the single-fetch suffix first so the reserved-root check and the
  // alias read see the same pathname: `/recent.data` must resolve to the
  // reserved `/recent`, not to an org alias "recent.data"-adjacent shape.
  const documentPathname = stripSingleFetchSuffix(pathname);
  const match = ORG_PATH_PATTERN.exec(documentPathname);
  const alias = match?.[1];
  if (!alias || isReservedRoot(documentPathname)) return undefined;
  try {
    return decodeURIComponent(alias);
  } catch {
    return alias;
  }
}

/** Drops the organization prefix: `/acme/recent` → `/recent`. */
export function stripOrgPath(pathname: string): string {
  if (!organizationFromPath(pathname)) return pathname;
  const match = ORG_PATH_PATTERN.exec(stripSingleFetchSuffix(pathname));
  return match?.[2] ?? "/";
}

/** Org-scoped sub-paths that are routes of their own — their second segment is never a connection id. */
const STATIC_ORG_SUBPATH_ROOTS = new Set([
  "/recent",
  "/favorites",
  "/config",
  "/plugin",
  "/local",
  "/agent",
  "/admin",
]);

/** The connection id an `/:org/:id/*` pathname names; undefined for the org root and org-scoped routes that are not connections. */
export function connectionIdFromOrgPath(pathname: string): string | undefined {
  // A reserved root (or an org-less API path) names no organization.
  if (organizationFromPath(pathname) === undefined) return undefined;
  const firstSegment = stripOrgPath(pathname).split("/").filter(Boolean)[0];
  if (!firstSegment || STATIC_ORG_SUBPATH_ROOTS.has(`/${firstSegment}`)) return undefined;
  try {
    return decodeURIComponent(firstSegment);
  } catch {
    return firstSegment;
  }
}

/** The connection id an `/api/v1/{org}/cyberduck-profile/{id}` pathname names; undefined for any other API path. */
export function connectionIdFromCyberduckProfilePath(pathname: string): string | undefined {
  const match = /^\/api\/v1\/[^/]+\/cyberduck-profile\/([^/]+)\/?$/.exec(pathname);
  const segment = match?.[1];
  if (!segment) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const ORG_AGNOSTIC_ROOT_SET = new Set<string>([
  "/recent",
  "/favorites",
  "/config",
  "/plugin",
  "/agent",
  "/admin",
]);

/** Whether `subPath` names a view that exists under every /:org; a connection id, object path, or non-agnostic reserved name must not be carried into another org's URL (it would 404/500 on the catch-all). */
export function isOrgAgnosticPath(subPath: string): boolean {
  return ORG_AGNOSTIC_ROOT_SET.has(`/${subPath.split("/").filter(Boolean)[0] ?? ""}`);
}

/** The org-switch target: the chosen organization's root — the current sub-path is kept never, it belongs to its own tenant. */
export function switchOrgPath(organization: string): string {
  return orgPath(organization, "/");
}

/** Strip RR's single-fetch `.data` suffix before any org extraction — the alias would otherwise read as e.g. `second.data`. */
export function stripSingleFetchSuffix(pathname: string): string {
  return pathname.replace(/(\/?)_?\.data$/, "");
}

/** The org carried by an org-scoped API path (`/api/v1/{org}/...`); `api`/`v1` are structural, never organizations. */
export function organizationFromApiPath(pathname: string): string | undefined {
  const match = /^\/api\/v1\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
