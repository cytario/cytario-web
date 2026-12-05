import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("~/config", () => ({
  cytarioConfig: {
    auth: { baseUrl: "https://auth.example.com/realms/cytario" },
  },
}));

vi.mock("../serviceAccountToken", () => ({
  getAdminToken: vi.fn().mockResolvedValue("test-admin-token"),
}));

const { adminFetch, KeycloakAdminError } = await import("../client");

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("adminFetch", () => {
  test("retries a transient 429 and succeeds on the second attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse([{ id: "group-1" }]));
    vi.stubGlobal("fetch", fetchMock);

    const groups = await adminFetch("/organizations/org-1/groups");
    expect(groups).toEqual([{ id: "group-1" }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("gives up after three transient attempts and throws the status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(adminFetch("/organizations/org-1/groups")).rejects.toThrow(KeycloakAdminError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("does not retry a non-transient 404", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(adminFetch("/organizations/org-1/groups")).rejects.toThrow(KeycloakAdminError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("retries a network-level fetch rejection", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);

    await expect(adminFetch("/organizations/org-1/groups")).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
