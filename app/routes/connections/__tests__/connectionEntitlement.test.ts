import { describe, expect, test, vi } from "vitest";

import { authContext } from "~/.server/auth/authMiddleware";
import { orgEntitlements } from "~/.server/auth/getUserInfo";
import { sessionContext } from "~/.server/auth/sessionMiddleware";
import { prisma } from "~/.server/db/prisma";
import { getProviderCatalog } from "~/.server/providers/providerCatalog.server";
import { applyGrantsAndRecordStatus } from "~/routes/connections/connectionGrant.server";
import { action } from "~/routes/connections/connections.route";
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
      create: vi.fn(),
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
vi.mock("~/.server/providers/bucketCatalog.server", async () => {
  const actual = await vi.importActual<typeof import("~/.server/providers/bucketCatalog.server")>(
    "~/.server/providers/bucketCatalog.server",
  );
  return { ...actual, getBucketCatalog: vi.fn() };
});
vi.mock("~/.server/storage/bucketPolicyApply.server", () => ({
  applyBucketPolicy: vi.fn(async () => ({ status: "applied" })),
}));
vi.mock("~/routes/connections/connectionGrant.server", async () => {
  const actual = await vi.importActual<
    typeof import("~/routes/connections/connectionGrant.server")
  >("~/routes/connections/connectionGrant.server");
  return {
    ...actual,
    applyGrantsAndRecordStatus: vi.fn(async () => ({ status: "applied", result: {} })),
    applyBucketGrantSet: vi.fn(async () => ({ status: "applied", result: {} })),
  };
});
vi.mock("~/config", async (importOriginal) => ({
  cytarioConfig: {
    ...(await importOriginal<typeof import("~/config")>()).cytarioConfig,
    endpoints: { webapp: "https://app.cytar.io", portal: "https://admin.cytar.io" },
    providers: { source: "oss" },
  },
}));

/** The org's catalog: one private provider the plan covers, one it does not. */
const catalog = mock.providerCatalog({
  providerConnections: [
    mock.providerConnection({ id: "pc-paid", entitled: true }),
    mock.providerConnection({ id: "pc-free", entitled: false }),
  ],
  providerRoles: [
    mock.providerRole({
      providerConnectionId: "pc-paid",
      allowedScopes: ["*"],
      accessLevel: "admin",
    }),
    mock.providerRole({
      providerConnectionId: "pc-free",
      allowedScopes: ["*"],
      accessLevel: "admin",
    }),
  ],
});

const freeProviderForm = {
  name: "free-conn",
  bucketName: "free-bucket",
  providerConnectionId: "pc-free",
  prefix: "",
  "grants[0].scope": "org1/lab",
  "grants[0].accessLevel": "admin",
};

const buildArgs = (method: string, form: Record<string, string>) => {
  const user = mock.user({
    organizations: { org1: { groups: ["org1/lab", "org1/lab/admins"], attributes: {} } },
  });
  const session = mock.session({ authTokens: { idToken: "tok" } as never });
  const ctx = new Map<unknown, unknown>();
  ctx.set(authContext, {
    user,
    entitlements: orgEntitlements(user, "org1"),
    sessionId: "session-1",
    requestOrganization: "org1",
    authTokens: { accessToken: "access-token" },
  });
  ctx.set(sessionContext, session);
  const request = new Request("http://localhost/org1", {
    method,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  return {
    request,
    params: {},
    context: { get: (k: unknown) => ctx.get(k), set: (k: unknown, v: unknown) => ctx.set(k, v) },
  } as unknown as Parameters<typeof action>[0];
};

const refusalOf = async (response: unknown) => {
  expect(response).toBeInstanceOf(Response);
  const body = await (response as Response).json();
  return { status: (response as Response).status, body };
};

/** The actions refuse with a thrown Response, as the existing 403 guards do. */
const outcomeOf = (result: unknown) => Promise.resolve(result).catch((error: unknown) => error);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProviderCatalog).mockResolvedValue(catalog);
});

describe("org-root intent routing", () => {
  test("an unknown _intent answers 400 instead of being treated as a create", async () => {
    const result = await action(buildArgs("POST", { ...freeProviderForm, _intent: "bogus" }));

    expect((result as Response).status).toBe(400);
    expect(prisma.connectionConfig.create).not.toHaveBeenCalled();
  });
});

describe("domain-level provider entitlement (B10)", () => {
  test("a create on a non-entitled private provider answers 402 with the upgrade CTA", async () => {
    const result = await outcomeOf(action(buildArgs("POST", freeProviderForm)));

    const { status, body } = await refusalOf(result);
    expect(status).toBe(402);
    expect(body).toEqual({
      error: expect.stringContaining("free plan"),
      resolveUrl: "https://admin.cytar.io/billing?org=org1",
      resolveLabel: "Upgrade plan",
    });
    expect(prisma.connectionConfig.create).not.toHaveBeenCalled();
  });

  test("a share on a non-entitled private provider answers 402 before creating the share", async () => {
    const result = await outcomeOf(
      action(buildArgs("POST", { ...freeProviderForm, _intent: "share" })),
    );

    const { status, body } = await refusalOf(result);
    expect(status).toBe(402);
    expect(body).toMatchObject({ resolveLabel: "Upgrade plan" });
    expect(prisma.connectionConfig.create).not.toHaveBeenCalled();
    expect(applyGrantsAndRecordStatus).not.toHaveBeenCalled();
  });

  test("a PATCH onto a non-entitled provider answers 402", async () => {
    vi.mocked(prisma.connectionConfig.findFirst).mockResolvedValue(
      mock.connectionConfig({
        id: "conn-uuid-7",
        providerConnectionId: "pc-paid",
        bucketName: "free-bucket",
        grants: [mock.connectionGrant({ scope: "org1/lab", accessLevel: "admin" })],
      }),
    );

    const result = await outcomeOf(
      action(buildArgs("PATCH", { ...freeProviderForm, connectionId: "conn-uuid-7" })),
    );

    const { status } = await refusalOf(result);
    expect(status).toBe(402);
    expect(prisma.connectionConfig.update).not.toHaveBeenCalled();
  });

  test("a reapply of a connection on a non-entitled provider answers 402 — it would mint a write session", async () => {
    vi.mocked(prisma.connectionConfig.findFirst).mockResolvedValue(
      mock.connectionConfig({
        id: "conn-uuid-8",
        providerConnectionId: "pc-free",
        grants: [mock.connectionGrant({ scope: "org1/lab", accessLevel: "admin" })],
      }),
    );

    const result = await outcomeOf(
      action(buildArgs("POST", { _intent: "reapply", connectionId: "conn-uuid-8" })),
    );

    const { status } = await refusalOf(result);
    expect(status).toBe(402);
    expect(applyGrantsAndRecordStatus).not.toHaveBeenCalled();
  });

  test("a create on an entitled private provider proceeds", async () => {
    vi.mocked(prisma.connectionConfig.create).mockResolvedValue(
      mock.connectionConfig({ id: "conn-paid", providerConnectionId: "pc-paid" }),
    );

    const result = await action(
      buildArgs("POST", { ...freeProviderForm, providerConnectionId: "pc-paid" }),
    );

    expect(result).toBeInstanceOf(Response);
    expect(prisma.connectionConfig.create).toHaveBeenCalled();
  });

  test("a public provider needs no entitlement and proceeds", async () => {
    const publicCatalog = mock.providerCatalog({
      providerConnections: [
        mock.providerConnection({ id: "pc-public", isPublic: true, entitled: false }),
      ],
      providerRoles: [],
    });
    vi.mocked(getProviderCatalog).mockResolvedValue(publicCatalog);
    const fetchMock = vi.fn(
      async () =>
        new Response("<?xml version='1.0'?><ListBucketResult/>", {
          status: 200,
          headers: { "access-control-allow-origin": "*" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(prisma.connectionConfig.create).mockResolvedValue(
      mock.connectionConfig({ id: "conn-public", providerConnectionId: "pc-public" }),
    );

    const result = await action(
      buildArgs("POST", {
        ...freeProviderForm,
        providerConnectionId: "pc-public",
        "grants[0].accessLevel": "read-only",
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect(prisma.connectionConfig.create).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
