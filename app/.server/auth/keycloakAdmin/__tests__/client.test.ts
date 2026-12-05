import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("~/config", () => ({
  cytarioConfig: {
    auth: { baseUrl: "https://auth.example.com/realms/cytario" },
  },
}));

vi.mock("../serviceAccountToken", () => ({
  getAdminToken: vi.fn().mockResolvedValue("test-admin-token"),
}));

const { getAdminToken } = await import("../serviceAccountToken");
const { adminFetch, KeycloakAdminError } = await import("../client");

const adminUrl = "https://auth.example.com/admin/realms/cytario";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(getAdminToken).mockResolvedValue("test-admin-token");
});

describe("adminFetch", () => {
  test("retries a transient 429 and succeeds on the second attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, statusText: "Too Many Requests" }))
      .mockResolvedValueOnce(jsonResponse([{ id: "group-1" }]));
    vi.stubGlobal("fetch", fetchMock);

    const groups = await adminFetch("/organizations/org-1/groups");
    expect(groups).toEqual([{ id: "group-1" }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `${adminUrl}/organizations/org-1/groups`,
      expect.objectContaining({ method: "GET" }),
    );
  });

  test("retries transient 5xx statuses with backoff, then throws the last error", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 503, statusText: "Service Unavailable" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(adminFetch("/organizations/org-1/groups")).rejects.toThrow(KeycloakAdminError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("does not retry a non-transient 404", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 404, statusText: "Not Found" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(adminFetch("/organizations/org-1/groups")).rejects.toThrow(KeycloakAdminError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("retries network-level fetch rejections", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);

    const groups = await adminFetch("/organizations/org-1/groups");
    expect(groups).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("re-fetches the admin token on every retry attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 500, statusText: "Server Error" }))
      .mockResolvedValueOnce(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(getAdminToken).mockClear();

    await adminFetch("/organizations/org-1/groups");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAdminToken).toHaveBeenCalledTimes(2);
  });

  test("sends the admin token bearer on every attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, statusText: "Too Many Requests" }))
      .mockResolvedValueOnce(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);

    await adminFetch("/organizations/org-1/groups");

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `${adminUrl}/organizations/org-1/groups`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer test-admin-token" }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `${adminUrl}/organizations/org-1/groups`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer test-admin-token" }),
      }),
    );
  });
});
