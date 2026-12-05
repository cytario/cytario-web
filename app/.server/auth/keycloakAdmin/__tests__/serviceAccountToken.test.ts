import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("~/config", () => ({
  cytarioConfig: {
    auth: {
      baseUrl: "https://auth.example.com/realms/cytario",
      adminClientId: "cytario-web-admin",
      adminClientSecret: "test-secret",
      jobBrokerClientId: undefined,
      jobBrokerClientSecret: undefined,
    },
  },
}));

// The module keeps a process-level token cache and a pending-refresh map; a
// fresh module instance per test keeps them from leaking across tests.
async function freshAdminToken() {
  vi.resetModules();
  const { getAdminToken } = await import("../serviceAccountToken");
  return getAdminToken;
}

function tokenResponse() {
  return new Response(JSON.stringify({ access_token: "fresh-admin-token", expires_in: 300 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("getAdminToken", () => {
  test("fetches and caches the token", async () => {
    const getAdminToken = await freshAdminToken();
    const fetchMock = vi.fn().mockResolvedValue(tokenResponse());
    vi.stubGlobal("fetch", fetchMock);

    const first = await getAdminToken();
    const second = await getAdminToken();

    expect(first).toBe("fresh-admin-token");
    expect(second).toBe("fresh-admin-token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("retries a transient 429 from the token endpoint before failing", async () => {
    const getAdminToken = await freshAdminToken();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, statusText: "Too Many Requests" }))
      .mockResolvedValueOnce(tokenResponse());
    vi.stubGlobal("fetch", fetchMock);

    await expect(getAdminToken()).resolves.toBe("fresh-admin-token");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("gives up on repeated transient token failures", async () => {
    const getAdminToken = await freshAdminToken();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 503, statusText: "Service Unavailable" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getAdminToken()).rejects.toThrow("admin service account token");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("does not retry a permanent token failure (e.g. invalid secret)", async () => {
    const getAdminToken = await freshAdminToken();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 401, statusText: "Unauthorized" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getAdminToken()).rejects.toThrow("admin service account token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
