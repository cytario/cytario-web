import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { hostRequestStorage } from "~/.server/hostRequestContext";
import { serverEndpointRegistry } from "~/.server/serverEndpointRegistry";
import { userMgmtGateRegistry } from "~/.server/userManagementGateRegistry";
import { action, loader } from "~/routes/api/plugin.$";

// `authContext` is a real `createContext` token; the dispatch reads the
// resolved user off it after `authMiddleware` populates it. Keep the real
// token, mock only `authMiddleware` so we can assert it runs for session
// auth and is skipped for carve-outs.
const authContext = vi
  .importActual<typeof import("~/.server/auth/authMiddleware")>("~/.server/auth/authMiddleware")
  .then((m) => m.authContext);

vi.mock("~/.server/auth/authMiddleware", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/.server/auth/authMiddleware")>();
  return {
    ...actual,
    authMiddleware: vi.fn(async (_args: unknown, next: () => Promise<unknown>) => next()),
  };
});

vi.mock("~/.server/auth/getUserInfo", () => ({
  toIdentity: vi.fn((user: { sub: string }, organization?: string) => ({
    sub: user.sub,
    organization,
    organizationAttributes: {},
    groups: [],
    adminScopes: [],
  })),
}));

vi.mock("~/.server/auth/sessionMiddleware", () => ({
  sessionMiddleware: vi.fn(),
}));

// `resolveJobBinding` is mocked so the dispatch test never touches the ledger.
// Each test sets it to a resolved binding or null.
const resolveJobBindingMock = vi.hoisted(() => vi.fn());
vi.mock("~/.server/auth/resolveJobBinding", () => ({
  resolveJobBinding: resolveJobBindingMock,
}));

const VALID_JOB_BINDING = {
  jobId: "job-1",
  batchId: "batch-1",
  offlineSessionId: "sess-1",
  organization: "testcorp",
  owner: "submitting-user-42",
};

beforeEach(() => {
  serverEndpointRegistry.__reset();
  userMgmtGateRegistry.__reset();
  vi.clearAllMocks();
  resolveJobBindingMock.mockReset();
  process.env.RECONCILE_SECRET = "test-reconcile-secret";
  process.env.PLUGIN_WEBHOOK_SECRET = "test-webhook-secret";
});

afterEach(() => {
  userMgmtGateRegistry.__reset();
  delete process.env.RECONCILE_SECRET;
  delete process.env.PLUGIN_WEBHOOK_SECRET;
});

function buildArgs(method: string, pathname: string, init?: { headers?: Record<string, string> }) {
  const ctx = new Map<unknown, unknown>();
  return {
    request: new Request(`http://localhost${pathname}`, {
      method,
      headers: init?.headers,
    }),
    params: {},
    context: {
      get: (k: unknown) => ctx.get(k),
      set: (k: unknown, v: unknown) => ctx.set(k, v),
    },
  } as unknown as Parameters<typeof loader>[0];
}

async function seedAuthUser(args: Parameters<typeof loader>[0], organization?: string) {
  const token = await authContext;
  (args.context as unknown as { set: (k: unknown, v: unknown) => void }).set(token, {
    user: { sub: "test-user" },
    requestOrganization: organization,
  });
}

describe("/api/plugin/* dispatch (SDS-CY-010094/010095)", () => {
  test("returns 404 JSON for an unmatched /api/plugin path", async () => {
    const response = (await loader(buildArgs("GET", "/api/plugin/nope"))) as Response;
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not Found" });
    expect(response.headers.get("Content-Type")).toBe("application/json");
  });

  test("session-auth: runs authMiddleware and passes the resolved identity to the loader", async () => {
    const { authMiddleware } = await import("~/.server/auth/authMiddleware");
    const { toIdentity } = await import("~/.server/auth/getUserInfo");
    const loaderFn = vi.fn(async () => Response.json({ ok: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/catalog",
      auth: "session",
      loader: loaderFn,
    });

    const args = buildArgs("GET", "/api/v1/testcorp/plugin/catalog");
    await seedAuthUser(args, "testcorp");

    const response = (await loader(args)) as Response;

    expect(authMiddleware).toHaveBeenCalledOnce();
    expect(toIdentity).toHaveBeenCalledOnce();
    expect(loaderFn).toHaveBeenCalledWith({
      request: args.request,
      params: { __pluginPath: "/catalog" },
      identity: {
        sub: "test-user",
        organization: "testcorp",
        organizationAttributes: {},
        groups: [],
        adminScopes: [],
      },
    });
    expect(await response.json()).toEqual({ ok: true });
  });

  test("session-auth mutation: dispatches to the action, not the loader", async () => {
    const { authMiddleware } = await import("~/.server/auth/authMiddleware");
    const actionFn = vi.fn(async () => Response.json({ created: true }));
    const loaderFn = vi.fn(async () => Response.json({ unused: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/run",
      auth: "session",
      loader: loaderFn,
      action: actionFn,
    });

    const args = buildArgs("POST", "/api/v1/testcorp/plugin/run");
    await seedAuthUser(args, "testcorp");

    await action(args);

    expect(authMiddleware).toHaveBeenCalledOnce();
    expect(actionFn).toHaveBeenCalledOnce();
    expect(loaderFn).not.toHaveBeenCalled();
  });

  test("job-token carve-out: resolves the bearer token to its ledger row and derives identity from that row (no session) (SRS-CY-416102(b))", async () => {
    const { authMiddleware } = await import("~/.server/auth/authMiddleware");
    const actionFn = vi.fn(async () => Response.json({ brokered: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/credential-broker",
      scope: "org-agnostic",
      auth: "job-token",
      action: actionFn,
    });

    resolveJobBindingMock.mockResolvedValueOnce(VALID_JOB_BINDING);

    const args = buildArgs("POST", "/api/plugin/credential-broker", {
      headers: { Authorization: "Bearer job-token-value" },
    });
    const response = (await action(args)) as Response;

    expect(authMiddleware).not.toHaveBeenCalled();
    expect(resolveJobBindingMock).toHaveBeenCalledWith("job-token-value");
    expect(actionFn).toHaveBeenCalledOnce();
    expect(actionFn).toHaveBeenCalledWith({
      request: args.request,
      params: { __pluginPath: "/credential-broker" },
      identity: {
        sub: "submitting-user-42",
        organization: "testcorp",
        organizationAttributes: {},
        groups: [],
        adminScopes: [],
      },
    });
    expect(await response.json()).toEqual({ brokered: true });
  });

  test("job-token carve-out: populates hostRequestStorage so a host capability call succeeds with no session (C-384 criterion 5)", async () => {
    let observedOrg: string | undefined;
    let observedSub: string | undefined;
    const actionFn = vi.fn(async () => {
      const data = hostRequestStorage.getStore();
      observedOrg = data?.organization;
      observedSub = data?.user.sub;
      return Response.json({ ok: true });
    });

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/credential-broker",
      scope: "org-agnostic",
      auth: "job-token",
      action: actionFn,
    });

    resolveJobBindingMock.mockResolvedValueOnce(VALID_JOB_BINDING);

    const args = buildArgs("POST", "/api/plugin/credential-broker", {
      headers: { Authorization: "Bearer job-token-value" },
    });
    await action(args);

    expect(actionFn).toHaveBeenCalledOnce();
    expect(observedOrg).toBe("testcorp");
    expect(observedSub).toBe("submitting-user-42");
  });

  test("job-token carve-out: returns 401 when no bearer token is present", async () => {
    const actionFn = vi.fn(async () => Response.json({ brokered: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/credential-broker",
      scope: "org-agnostic",
      auth: "job-token",
      action: actionFn,
    });

    const response = (await action(buildArgs("POST", "/api/plugin/credential-broker"))) as Response;

    expect(response.status).toBe(401);
    expect(actionFn).not.toHaveBeenCalled();
  });

  test("job-token carve-out: returns 401 when the token resolves to no ledger row (unknown, cancelled, or swept job)", async () => {
    const actionFn = vi.fn(async () => Response.json({ brokered: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/credential-broker",
      scope: "org-agnostic",
      auth: "job-token",
      action: actionFn,
    });

    resolveJobBindingMock.mockResolvedValueOnce(null);

    const response = (await action(
      buildArgs("POST", "/api/plugin/credential-broker", {
        headers: { Authorization: "Bearer bad-token" },
      }),
    )) as Response;

    expect(response.status).toBe(401);
    expect(actionFn).not.toHaveBeenCalled();
  });

  test("webhook-secret carve-out: loader runs outside the session gate with an org-agnostic context", async () => {
    const { authMiddleware } = await import("~/.server/auth/authMiddleware");
    const loaderFn = vi.fn(async () => Response.json({ cached: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/catalog-cache-webhook",
      scope: "org-agnostic",
      auth: "webhook-secret",
      loader: loaderFn,
    });

    await loader(
      buildArgs("GET", "/api/plugin/catalog-cache-webhook", {
        headers: { Authorization: "Bearer test-webhook-secret" },
      }),
    );

    expect(authMiddleware).not.toHaveBeenCalled();
    expect(loaderFn).toHaveBeenCalledWith(expect.objectContaining({ identity: undefined }));
  });

  test("deployment-secret carve-out: action runs with an org-agnostic context so listAll succeeds (SRS-CY-416106)", async () => {
    const { authMiddleware } = await import("~/.server/auth/authMiddleware");
    let observedOrg: string | undefined;
    const actionFn = vi.fn(async () => {
      const data = hostRequestStorage.getStore();
      observedOrg = data?.organization;
      return Response.json({ reconciled: true });
    });

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/job-reconciliation",
      scope: "org-agnostic",
      auth: "deployment-secret",
      action: actionFn,
    });

    await action(
      buildArgs("POST", "/api/plugin/job-reconciliation", {
        headers: { Authorization: "Bearer test-reconcile-secret" },
      }),
    );

    expect(authMiddleware).not.toHaveBeenCalled();
    expect(actionFn).toHaveBeenCalledOnce();
    // Org-agnostic context — no organization pre-filter for the cross-org scan.
    expect(observedOrg).toBeUndefined();
  });

  test("GET on an endpoint with only an action returns 404 (no loader)", async () => {
    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/action-only",
      scope: "org-agnostic",
      auth: "job-token",
      action: async () => Response.json({ ok: true }),
    });

    const response = (await loader(buildArgs("GET", "/api/plugin/action-only"))) as Response;
    expect(response.status).toBe(404);
  });
});

describe("/api/plugin/* session dispatch: the endpoint's declared user-management action", () => {
  const registerRun = (extra: Record<string, unknown>) => {
    const actionFn = vi.fn(async () => Response.json({ status: "needs_grant" }));
    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/run",
      auth: "session",
      action: actionFn,
      ...extra,
    });
    return actionFn;
  };

  test("a denying gate answers the run request with its 402 and call to action, and the action never runs", async () => {
    userMgmtGateRegistry.register(({ action: gateAction }) =>
      gateAction.kind === "runAnalysis"
        ? {
            kind: "deny" as const,
            status: 402,
            message: "Upgrade to run analyses — image analysis needs a paid plan.",
            resolveUrl: "https://portal.example.com/billing?org=testcorp",
            resolveLabel: "Upgrade plan",
          }
        : ({ kind: "continue" } as const),
    );
    const actionFn = registerRun({ userMgmtAction: { kind: "runAnalysis" } });

    const args = buildArgs("POST", "/api/v1/testcorp/plugin/run");
    await seedAuthUser(args, "testcorp");

    // The deny throws; the route's middleware pipeline turns it into the
    // response.
    const thrown = await action(args).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Response);
    const response = thrown as Response;

    expect(response.status).toBe(402);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.json()).toEqual({
      error: "Upgrade to run analyses — image analysis needs a paid plan.",
      resolveUrl: "https://portal.example.com/billing?org=testcorp",
      resolveLabel: "Upgrade plan",
    });
    expect(actionFn).not.toHaveBeenCalled();
  });

  test("an entitled org reaches the endpoint's action", async () => {
    const gate = vi.fn(() => ({ kind: "continue" }) as const);
    userMgmtGateRegistry.register(gate);
    const actionFn = registerRun({ userMgmtAction: { kind: "runAnalysis" } });

    const args = buildArgs("POST", "/api/v1/testcorp/plugin/run");
    await seedAuthUser(args, "testcorp");

    const response = (await action(args)) as Response;

    expect(gate).toHaveBeenCalledWith(expect.objectContaining({ action: { kind: "runAnalysis" } }));
    expect(actionFn).toHaveBeenCalledOnce();
    expect(await response.json()).toEqual({ status: "needs_grant" });
  });

  test("an endpoint declaring no action is dispatched unchanged even when a gate would deny", async () => {
    const gate = vi.fn(() => ({ kind: "deny", status: 402 }) as const);
    userMgmtGateRegistry.register(gate);
    const actionFn = registerRun({});

    const args = buildArgs("POST", "/api/v1/testcorp/plugin/run");
    await seedAuthUser(args, "testcorp");

    const response = (await action(args)) as Response;

    expect(gate).not.toHaveBeenCalled();
    expect(actionFn).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
  });

  test("no registered gate leaves a declared action's endpoint unaffected", async () => {
    const actionFn = registerRun({ userMgmtAction: { kind: "runAnalysis" } });

    const args = buildArgs("POST", "/api/v1/testcorp/plugin/run");
    await seedAuthUser(args, "testcorp");

    const response = (await action(args)) as Response;

    expect(actionFn).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
  });

  test("a GET on a userMgmtAction endpoint is dispatched without consulting the gate", async () => {
    const gate = vi.fn(() => ({ kind: "deny", status: 402 }) as const);
    userMgmtGateRegistry.register(gate);
    const loaderFn = vi.fn(async () => Response.json({ status: "ok" }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/run",
      auth: "session",
      loader: loaderFn,
      action: vi.fn(),
      userMgmtAction: { kind: "runAnalysis" },
    });

    const args = buildArgs("GET", "/api/v1/testcorp/plugin/run");
    await seedAuthUser(args, "testcorp");

    const response = (await loader(args)) as Response;

    expect(gate).not.toHaveBeenCalled();
    expect(loaderFn).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
  });
});

describe("/api/plugin/* carve-out secret verification (SDS-CY-010095)", () => {
  test("correct secret dispatches to the handler", async () => {
    const actionFn = vi.fn(async () => Response.json({ reconciled: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/job-reconciliation",
      scope: "org-agnostic",
      auth: "deployment-secret",
      action: actionFn,
    });

    const response = (await action(
      buildArgs("POST", "/api/plugin/job-reconciliation", {
        headers: { Authorization: "Bearer test-reconcile-secret" },
      }),
    )) as Response;

    expect(actionFn).toHaveBeenCalledOnce();
    expect(await response.json()).toEqual({ reconciled: true });
  });

  test("wrong secret returns 401 with zero side effects (handler never invoked)", async () => {
    const actionFn = vi.fn(async () => Response.json({ reconciled: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/job-reconciliation",
      scope: "org-agnostic",
      auth: "deployment-secret",
      action: actionFn,
    });

    const response = (await action(
      buildArgs("POST", "/api/plugin/job-reconciliation", {
        headers: { Authorization: "Bearer wrong-secret" },
      }),
    )) as Response;

    expect(response.status).toBe(401);
    expect((await response.json()) as { error: string }).toMatchObject({
      error: /shared secret failed verification/i,
    });
    expect(actionFn).not.toHaveBeenCalled();
  });

  test("missing Authorization header returns 401 and never invokes the handler", async () => {
    const actionFn = vi.fn(async () => Response.json({ reconciled: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/job-reconciliation",
      scope: "org-agnostic",
      auth: "deployment-secret",
      action: actionFn,
    });

    const response = (await action(
      buildArgs("POST", "/api/plugin/job-reconciliation"),
    )) as Response;

    expect(response.status).toBe(401);
    expect(actionFn).not.toHaveBeenCalled();
  });

  test("absent env var fails closed: 401 and the handler never runs", async () => {
    const actionFn = vi.fn(async () => Response.json({ reconciled: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/job-reconciliation",
      scope: "org-agnostic",
      auth: "deployment-secret",
      action: actionFn,
    });

    delete process.env.RECONCILE_SECRET;
    const response = (await action(
      buildArgs("POST", "/api/plugin/job-reconciliation", {
        headers: { Authorization: "Bearer anything" },
      }),
    )) as Response;

    expect(response.status).toBe(401);
    expect(actionFn).not.toHaveBeenCalled();
  });

  test("webhook-secret carve-out verifies against its own env secret", async () => {
    const loaderFn = vi.fn(async () => Response.json({ cached: true }));

    serverEndpointRegistry.scopedFor("compute-plugin").register({
      path: "/catalog-cache-webhook",
      scope: "org-agnostic",
      auth: "webhook-secret",
      loader: loaderFn,
    });

    const wrongSecret = (await loader(
      buildArgs("GET", "/api/plugin/catalog-cache-webhook", {
        headers: { Authorization: "Bearer test-reconcile-secret" },
      }),
    )) as Response;
    expect(wrongSecret.status).toBe(401);
    expect(loaderFn).not.toHaveBeenCalled();

    const rightSecret = (await loader(
      buildArgs("GET", "/api/plugin/catalog-cache-webhook", {
        headers: { Authorization: "Bearer test-webhook-secret" },
      }),
    )) as Response;
    expect(rightSecret.status).toBe(200);
    expect(loaderFn).toHaveBeenCalledOnce();
  });
});
