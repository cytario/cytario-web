import { HttpStatusError, withRetry } from "./retry";
import { cytarioConfig } from "~/config";

interface CachedToken {
  token: string;
  expiresAt: number;
}

interface PendingRefresh {
  promise: Promise<string>;
}

const EXPIRY_BUFFER_MS = 30_000;

const cache = new Map<string, CachedToken>();
const pending = new Map<string, PendingRefresh>();

// Holds the broader realm-management role set (manage-users, view-users,
// query-groups, manage-organizations, manage-identity-providers).
export async function getAdminToken(): Promise<string> {
  return getServiceAccountToken({
    clientId: cytarioConfig.auth.adminClientId,
    clientSecret: cytarioConfig.auth.adminClientSecret,
    cacheKey: "admin",
  });
}

// Narrow: holds only `manage-users`, the narrowest standard role covering the
// offline-session revocation endpoint
// `DELETE /admin/realms/{realm}/sessions/{session}?isOffline=true`.
export async function getJobBrokerToken(): Promise<string> {
  const { jobBrokerClientId, jobBrokerClientSecret } = cytarioConfig.auth;
  if (!jobBrokerClientId || !jobBrokerClientSecret) {
    throw new Error(
      "Job broker client is not configured — set KC_JOB_BROKER_CLIENT_ID and KC_JOB_BROKER_CLIENT_SECRET",
    );
  }
  return getServiceAccountToken({
    clientId: jobBrokerClientId,
    clientSecret: jobBrokerClientSecret,
    cacheKey: "job-broker",
  });
}

interface ServiceAccountCreds {
  clientId: string;
  clientSecret: string;
  cacheKey: string;
}

async function getServiceAccountToken(creds: ServiceAccountCreds): Promise<string> {
  const cached = cache.get(creds.cacheKey);
  if (cached && Date.now() < cached.expiresAt - EXPIRY_BUFFER_MS) {
    return cached.token;
  }

  const existing = pending.get(creds.cacheKey);
  if (existing) {
    return existing.promise;
  }

  const promise = refreshToken(creds);
  pending.set(creds.cacheKey, { promise });
  try {
    return await promise;
  } finally {
    pending.delete(creds.cacheKey);
  }
}

async function refreshToken(creds: ServiceAccountCreds): Promise<string> {
  const tokenUrl = `${cytarioConfig.auth.baseUrl}/protocol/openid-connect/token`;

  const requestToken = async () => {
    const response = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      }),
    });

    if (!response.ok) {
      throw new HttpStatusError(
        response.status,
        `Failed to obtain ${creds.cacheKey} service account token: ${response.status} ${response.statusText}`,
      );
    }

    const data = (await response.json()) as { access_token: string; expires_in: number };
    cache.set(creds.cacheKey, {
      token: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    });

    return data.access_token;
  };

  // The client_credentials grant is idempotent, so a transient failure
  // (rate limit, 5xx) is retried before the callers see it.
  try {
    return await withRetry(requestToken);
  } catch (error) {
    cache.delete(creds.cacheKey);
    throw error;
  }
}
