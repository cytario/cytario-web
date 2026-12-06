import { beforeEach, describe, expect, test, vi } from "vitest";

import { authContext } from "~/.server/auth/authMiddleware";
import { action } from "~/routes/api/job-grant/initiate";

const consultGateMock = vi.hoisted(() => vi.fn());
vi.mock("~/.server/userManagementGate", () => ({
  consultUserMgmtGate: consultGateMock,
}));

const findOrgScopedMock = vi.hoisted(() => vi.fn());
vi.mock("~/.server/serverEndpointRegistry", () => ({
  serverEndpointRegistry: { findOrgScoped: findOrgScopedMock },
}));

const storePendingMock = vi.hoisted(() => vi.fn());
vi.mock("~/.server/auth/jobGrantStorage", () => ({
  storePendingSubmission: storePendingMock,
}));

const wellKnownMock = vi.hoisted(() => vi.fn());
vi.mock("~/.server/auth/wellKnownEndpoints", () => ({
  getWellKnownEndpoints: wellKnownMock,
}));

const toIdentityMock = vi.hoisted(() => vi.fn());
vi.mock("~/.server/auth/getUserInfo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/.server/auth/getUserInfo")>();
  return { ...actual, toIdentity: toIdentityMock };
});

vi.mock("~/config", async (importOriginal) => ({
  cytarioConfig: {
    ...(await importOriginal<typeof import("~/config")>()).cytarioConfig,
    auth: { jobBrokerClientId: "job-broker-client" },
  },
}));

function buildArgs(body = JSON.stringify({ applicationId: "demo-app" })) {
  const context = new Map();
  context.set(authContext, {
    user: { sub: "u1" },
    requestOrganization: "testcorp",
  });
  return {
    request: new Request("http://localhost/api/job-grant/initiate", {
      method: "POST",
      body,
    }),
    context,
    params: {},
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  consultGateMock.mockResolvedValue(undefined);
  toIdentityMock.mockReturnValue({
    sub: "u1",
    organization: "testcorp",
    groups: [],
    adminScopes: [],
    organizationAttributes: {},
  });
});

describe("POST /api/job-grant/initiate — seat-gate consult", () => {
  test("an endpoint without a user-management action stores and answers the redirect", async () => {
    findOrgScopedMock.mockReturnValue({ contribution: { action: vi.fn() } });
    storePendingMock.mockResolvedValue({ state: "state-1", batchId: "batch-1" });
    wellKnownMock.mockResolvedValue({
      authorization_endpoint: "https://kc.example.com/auth",
    });

    const response = (await action(buildArgs())) as Response;

    expect(consultGateMock).not.toHaveBeenCalled();
    expect(storePendingMock).toHaveBeenCalled();
    const body = (await response.json()) as { redirectUrl?: string; batchId?: string };
    expect(body.batchId).toBe("batch-1");
    expect(body.redirectUrl).toContain("https://kc.example.com/auth");
  });

  test("a gate refusal answers 402 with the refusal's message and upgrade CTA", async () => {
    findOrgScopedMock.mockReturnValue({
      contribution: {
        action: vi.fn(),
        userMgmtAction: { kind: "runAnalysis" },
      },
    });
    consultGateMock.mockRejectedValue(
      new Response(
        JSON.stringify({
          error: "The seat limit for your plan is reached.",
          resolveUrl: "https://admin.cytar.io/billing?org=testcorp",
          resolveLabel: "Upgrade plan",
        }),
        { status: 402, headers: { "Content-Type": "application/json" } },
      ),
    );

    const response = (await action(buildArgs())) as Response;

    // The refusal fires before anything is stored — no flow would ever start.
    expect(storePendingMock).not.toHaveBeenCalled();
    expect(response.status).toBe(402);
    const body = (await response.json()) as {
      error?: string;
      resolveUrl?: string;
      resolveLabel?: string;
    };
    expect(body.error).toBe("The seat limit for your plan is reached.");
    expect(body.resolveUrl).toBe("https://admin.cytar.io/billing?org=testcorp");
    expect(body.resolveLabel).toBe("Upgrade plan");
  });

  test("a non-Response gate refusal answers 402 with the error's message and no CTA", async () => {
    findOrgScopedMock.mockReturnValue({
      contribution: {
        action: vi.fn(),
        userMgmtAction: { kind: "runAnalysis" },
      },
    });
    consultGateMock.mockRejectedValue(new Error("gate backend unreachable"));

    const response = (await action(buildArgs())) as Response;

    expect(response.status).toBe(402);
    const body = (await response.json()) as {
      error?: string;
      resolveUrl?: string;
      resolveLabel?: string;
    };
    expect(body.error).toBe("gate backend unreachable");
    expect(body.resolveUrl).toBeUndefined();
    expect(body.resolveLabel).toBeUndefined();
  });
});
