import { isTransientStatus, withRetry } from "./retry";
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

async function adminRequest(
  method: string,
  path: string,
  init: { body?: BodyInit; contentType?: string } = {},
): Promise<Response> {
  const send = async () => {
    const accessToken = await getAdminToken();
    const response = await fetch(`${adminApiBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init.contentType ? { "Content-Type": init.contentType } : {}),
      },
      body: init.body,
    });

    if (!response.ok && isTransientStatus(response.status)) {
      // Thrown so withRetry can decide whether this attempt deserves another.
      throw new KeycloakAdminError(
        response.status,
        `Keycloak Admin API ${method} ${path} failed: ${response.status} ${response.statusText}`,
      );
    }
    return response;
  };

  // Only idempotent GETs are retried automatically — a mutating call may
  // have taken effect before the failure, so its retry belongs to the caller.
  const response = method === "GET" ? await withRetry(send) : await send();

  if (!response.ok) {
    throw new KeycloakAdminError(
      response.status,
      `Keycloak Admin API ${method} ${path} failed: ${response.status} ${response.statusText}`,
    );
  }

  return response;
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
