import { getAdminToken } from "./serviceAccountToken";
import { cytarioConfig } from "~/config";

export interface KeycloakGroup {
  id: string;
  name: string;
  path: string;
  subGroups: KeycloakGroup[];
}

export interface KeycloakUser {
  id: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  enabled: boolean;
}

export class KeycloakAdminError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "KeycloakAdminError";
  }
}

const adminApiBaseUrl = cytarioConfig.auth.baseUrl.replace("/realms/", "/admin/realms/");

// Rate limiting and momentary Keycloak errors are the transient failure mode
// of the shared realm under concurrent load.
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

function toAdminError(method: string, path: string, response: Response): KeycloakAdminError {
  return new KeycloakAdminError(
    response.status,
    `Keycloak Admin API ${method} ${path} failed: ${response.status} ${response.statusText}`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function adminRequest(
  method: string,
  path: string,
  init: { body?: BodyInit; contentType?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await getAdminToken()}`,
  };
  if (init.contentType) headers["Content-Type"] = init.contentType;

  // Only idempotent GETs retry — a mutation may have taken effect before the
  // failure, so its retry belongs to the caller.
  const attempts = method === "GET" ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(`${adminApiBaseUrl}${path}`, { method, headers, body: init.body });
    } catch (error) {
      // fetch rejects with TypeError on network-level failures (DNS, reset, timeout)
      if (attempt === attempts || !(error instanceof TypeError)) throw error;
      await sleep(250 * 2 ** (attempt - 1));
      continue;
    }

    if (response.ok) return response;

    const adminError = toAdminError(method, path, response);
    if (attempt === attempts || !TRANSIENT_STATUSES.has(response.status)) throw adminError;
    await sleep(250 * 2 ** (attempt - 1));
  }
}

// For callers holding their own narrow-permission service-account token (e.g.
// the job-broker SA) rather than the broader cytario-web-admin token.
export async function adminRequestWithToken(
  accessToken: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
): Promise<Response> {
  const response = await fetch(`${adminApiBaseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!response.ok) {
    throw new KeycloakAdminError(
      response.status,
      `Keycloak Admin API ${method} ${path} failed: ${response.status} ${response.statusText}`,
    );
  }

  return response;
}

export async function adminFetch<T>(path: string): Promise<T> {
  const response = await adminRequest("GET", path);
  return response.json();
}

export async function adminMutate(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<Response> {
  if (body === undefined) {
    return adminRequest(method, path);
  }
  return adminRequest(method, path, {
    body: JSON.stringify(body),
    contentType: "application/json",
  });
}

/** Form-encoded request — required by Keycloak endpoints that consume URL-encoded bodies. */
export async function adminFormMutate(
  method: "POST" | "PUT",
  path: string,
  body: URLSearchParams,
): Promise<Response> {
  return adminRequest(method, path, {
    body: body.toString(),
    contentType: "application/x-www-form-urlencoded",
  });
}

// Keycloak list endpoints page with small defaults (often 10), so every page
// must be iterated; `buildPath` receives params with `first`/`max` set and may
// attach extras (e.g. `search`).
export async function adminFetchAll<T>(
  buildPath: (params: URLSearchParams) => string,
  options: { pageSize?: number } = {},
): Promise<T[]> {
  const pageSize = options.pageSize ?? 100;
  const out: T[] = [];
  let first = 0;
  while (true) {
    const params = new URLSearchParams({
      first: String(first),
      max: String(pageSize),
    });
    const page = await adminFetch<T[]>(buildPath(params));
    out.push(...page);
    if (page.length < pageSize) break;
    first += pageSize;
  }
  return out;
}
