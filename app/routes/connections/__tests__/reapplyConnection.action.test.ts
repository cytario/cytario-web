import { describe, expect, test, vi } from "vitest";

import { authContext } from "~/.server/auth/authMiddleware";
import { orgEntitlements } from "~/.server/auth/getUserInfo";
import { sessionContext } from "~/.server/auth/sessionMiddleware";
import { prisma } from "~/.server/db/prisma";
import { getProviderCatalog } from "~/.server/providers/providerCatalog.server";
import { applyGrantsAndRecordStatus } from "~/routes/connections/connectionGrant.server";
import { reapplyAction } from "~/routes/connections/reapplyConnection.action";
import mock from "~/utils/__tests__/__mocks__";

vi.mock("~/.server/auth/orgTokenExchange", async () =>
  (await import("~/utils/__tests__/orgTokenExchangeMock")).orgTokenExchangeMocks(),
);
vi.mock("~/.server/db/prisma", () => ({
  prisma: {
    connectionConfig: {
      findFirst: vi.fn(),
      findMany: vi.fn(async () => []),
      update: vi.fn(),
    },
  },
}));
vi.mock("~/.server/db/redis", () => ({ redis: {} }));
vi.mock("~/.server/auth/sessionStorage", () => ({
  sessionStorage: { commitSession: vi.fn(async () => "cookie") },
}));
vi.mock("~/.server/providers/providerCatalog.server", async () => {
  const actual = await vi.importActual<typeof import("~/.server/providers/providerCatalog.server")>(
    "~/.server/providers/providerCatalog.server",
  );
  return { ...actual, getProviderCatalog: vi.fn() };
});

vi.mock("~/routes/connections/connectionGrant.server", async () => {
  const actual = await vi.importActual<
    typeof import("~/routes/connections/connectionGrant.server")
  >("~/routes/connections/connectionGrant.server");
  return {
    ...actual,
    applyGrantsAndRecordStatus: vi.fn(async () => ({ status: "applied", result: {} })),
  };
});

function buildArgs(user: ReturnType<typeof mock.user>, form: Record<string, string>) {
  const ctx = new Map<unknown, unknown>();
  ctx.set(authContext, {
    user,
    entitlements: orgEntitlements(user, "org1"),
    sessionId: "session-1",
    requestOrganization: "org1",
    authTokens: { accessToken: "access-token" },
  });
  ctx.set(sessionContext, mock.session({ authTokens: { idToken: "tok" } as never }));
  const request = new Request("http://localhost/connections", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  return {
    request,
    params: {},
    context: { get: (k: unknown) => ctx.get(k), set: (k: unknown, v: unknown) => ctx.set(k, v) },
  } as unknown as Parameters<typeof reapplyAction>[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProviderCatalog).mockResolvedValue(mock.providerCatalog());
});

describe("reapplyAction", () => {
  test("re-applies a group-scoped connection the user administers", async () => {
    const config = mock.connectionConfig({
      grants: [mock.connectionGrant({ scope: "org1/lab", accessLevel: "read-write" })],
    });
    vi.mocked(prisma.connectionConfig.findFirst).mockResolvedValue(config);

    const user = mock.user({
      organizations: { org1: { groups: ["org1/lab", "org1/lab/admins"], attributes: {} } },
    });
    const result = await reapplyAction(buildArgs(user, { connectionId: String(config.id) }));

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(applyGrantsAndRecordStatus).toHaveBeenCalledWith(config, {
      user,
      idToken: "narrow-id:org1",
      accessToken: "narrow-access:org1",
    });
  });

  test("403s when the user cannot modify the connection", async () => {
    const config = mock.connectionConfig({
      grants: [mock.connectionGrant({ scope: "org1/ops", accessLevel: "read-write" })],
    });
    vi.mocked(prisma.connectionConfig.findFirst).mockResolvedValue(config);

    const user = mock.user({ organizations: { org1: { groups: ["org1/ops"], attributes: {} } } });
    const response = await reapplyAction(
      buildArgs(user, { connectionId: String(config.id) }),
    ).catch((e: unknown) => e);

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(403);
    expect(applyGrantsAndRecordStatus).not.toHaveBeenCalled();
  });

  test("403s on a group-scoped connection whose scope the admin does not cover", async () => {
    const config = mock.connectionConfig({
      grants: [mock.connectionGrant({ scope: "org1/ops", accessLevel: "read-write" })],
    });
    vi.mocked(prisma.connectionConfig.findFirst).mockResolvedValue(config);

    const user = mock.user({
      organizations: { org1: { groups: ["org1/lab", "org1/lab/admins"], attributes: {} } },
    });
    const response = await reapplyAction(
      buildArgs(user, { connectionId: String(config.id) }),
    ).catch((e: unknown) => e);

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(403);
  });

  test("requires a connection id", async () => {
    const result = await reapplyAction(buildArgs(mock.user(), {}));
    expect(result).toEqual({ error: "Connection id is required" });
  });
});
