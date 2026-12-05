import { AssumeRoleWithWebIdentityCommand, STSClient } from "@aws-sdk/client-sts";

import {
  getAllSessionCredentials,
  isValidCredentials,
  sanitizeRoleSessionName,
} from "../getSessionCredentials";
import { exchangeOrgIdToken, exchangePortalAccessToken } from "../orgTokenExchange";
import { buildSessionPolicy } from "../sessionPolicy";
import type { SessionData } from "../sessionStorage";
import { getBucketCatalog } from "~/.server/providers/bucketCatalog.server";
import { getProviderCatalog } from "~/.server/providers/providerCatalog.server";
import mock from "~/utils/__tests__/__mocks__";
import type { AccessLevel, ProviderConnection } from "~/utils/providerCatalog.schema";

vi.mock("../orgTokenExchange", () => ({
  exchangeOrgIdToken: vi.fn(),
  exchangePortalAccessToken: vi.fn(),
}));

vi.mock("@aws-sdk/client-sts", () => ({
  STSClient: vi.fn(),
  AssumeRoleWithWebIdentityCommand: vi.fn(),
}));

vi.mock("~/utils/s3Provider", () => ({
  getS3ProviderConfig: vi.fn(
    (endpoint?: string | null, _region?: string | null, providerType?: string | null) => {
      const isAwsS3 =
        providerType !== undefined
          ? providerType === "aws"
          : !endpoint || endpoint.includes("amazonaws.com");
      return {
        isAwsS3,
        usePathStyle: !isAwsS3,
        stsEndpoint: isAwsS3 ? "https://sts.us-east-1.amazonaws.com" : endpoint,
        s3Endpoint: isAwsS3 ? "https://s3.us-east-1.amazonaws.com" : endpoint,
        honorsInlineSessionPolicy: isAwsS3 || providerType === "rustfs",
        sendsRoleArn: providerType !== "rustfs",
      };
    },
  ),
}));

// Resolve provider attributes from a mocked catalog; keep the real resolver so the
// join logic (and its stale-reference guard) is exercised, not stubbed away.
vi.mock("~/.server/providers/providerCatalog.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/.server/providers/providerCatalog.server")>();
  return { ...actual, getProviderCatalog: vi.fn() };
});

vi.mock("~/.server/providers/bucketCatalog.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/.server/providers/bucketCatalog.server")>();
  return {
    ...actual,
    getBucketCatalog: vi.fn(),
    findBucketByName: actual.findBucketByName,
  };
});

vi.mock("~/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/config")>();
  return {
    cytarioConfig: {
      ...actual.cytarioConfig,
      providers: { ...actual.cytarioConfig.providers, source: "portal" },
    },
  };
});

describe("isValidCredentials", () => {
  test("returns false when credentials are undefined", () => {
    expect(isValidCredentials(undefined)).toBe(false);
  });

  test("returns false when Expiration is undefined", () => {
    expect(isValidCredentials({})).toBe(false);
  });

  test("returns false when credentials are expired", () => {
    const expired = { Expiration: new Date(Date.now() - 60 * 1000) };
    expect(isValidCredentials(expired)).toBe(false);
  });

  test("returns false when credentials expire within 5 minute buffer", () => {
    const nearExpiry = { Expiration: new Date(Date.now() + 3 * 60 * 1000) };
    expect(isValidCredentials(nearExpiry)).toBe(false);
  });

  test("returns true when credentials are valid (beyond 5 minute buffer)", () => {
    const valid = { Expiration: new Date(Date.now() + 10 * 60 * 1000) };
    expect(isValidCredentials(valid)).toBe(true);
  });
});

describe("sanitizeRoleSessionName", () => {
  test("replaces spaces with hyphens", () => {
    expect(sanitizeRoleSessionName("Test User")).toBe("Test-User");
  });

  test("handles Unicode characters like Müller", () => {
    expect(sanitizeRoleSessionName("Müller")).toBe("M-ller");
  });

  test("collapses consecutive hyphens", () => {
    expect(sanitizeRoleSessionName("a   b")).toBe("a-b");
  });

  test("preserves valid AWS chars (letters, digits, +=,.@-)", () => {
    expect(sanitizeRoleSessionName("user+=,.@-name")).toBe("user+=,.@-name");
  });

  test("truncates to 64 characters", () => {
    const longName = "a".repeat(100);
    expect(sanitizeRoleSessionName(longName)).toHaveLength(64);
  });

  test("falls back to cytario-session for empty string", () => {
    expect(sanitizeRoleSessionName("")).toBe("cytario-session");
  });

  test("falls back to cytario-session for single char result", () => {
    expect(sanitizeRoleSessionName("!")).toBe("cytario-session");
  });

  test("handles already valid names", () => {
    expect(sanitizeRoleSessionName("valid-name")).toBe("valid-name");
  });
});

describe("getAllSessionCredentials", () => {
  const SESSION_ID = "session-123";
  const NARROW_TOKEN = "narrow-org-token";
  const mockSend = vi.fn();
  const mockCredentials = mock.credentials();

  const mockSessionData: SessionData = {
    user: mock.user({ sub: "user-123", name: "Test User" }),
    authTokens: {
      accessToken: "access-token",
      idToken: "id-token-for-sts",
      refreshToken: "refresh-token",
    },
    credentials: {},
  };

  /** Build a catalog where a connection's refs resolve to the given AWS attributes. */
  const catalogFor = (
    overrides: {
      providerConnectionId?: string;
      endpoint?: string | null;
      region?: string;
      roleArn?: string;
      accessLevel?: AccessLevel;
      providerType?: ProviderConnection["providerType"];
    } = {},
  ) => {
    const pcId = overrides.providerConnectionId ?? "pc-mock";
    return mock.providerCatalog({
      providerConnections: [
        mock.providerConnection({
          id: pcId,
          endpoint: overrides.endpoint ?? null,
          region: overrides.region ?? "us-east-1",
          providerType: overrides.providerType ?? "aws",
        }),
      ],
      providerRoles: [
        mock.providerRole({
          providerConnectionId: pcId,
          roleArn: overrides.roleArn ?? "arn:aws:iam::123456789012:role/mock-role",
          accessLevel: overrides.accessLevel ?? "read-write",
          bucketIds: ["bucket-mock-id"],
        }),
      ],
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(STSClient).mockImplementation(function (this: STSClient) {
      this.send = mockSend;
    } as unknown as new () => STSClient);

    mockSend.mockResolvedValue({
      Credentials: mockCredentials,
    });

    vi.mocked(exchangeOrgIdToken).mockResolvedValue(NARROW_TOKEN);
    vi.mocked(exchangePortalAccessToken).mockResolvedValue("narrow-portal-token");

    vi.mocked(getProviderCatalog).mockResolvedValue(catalogFor());
  });

  test("returns existing credentials when all are valid", async () => {
    const validCredentials = {
      "conn-a": mock.credentials(),
    };
    const sessionData = {
      ...mockSessionData,
      credentials: { org1: validCredentials },
    };

    const result = await getAllSessionCredentials(
      sessionData,
      [mock.connectionConfig({ id: "conn-a", name: "conn-a" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials).toBe(validCredentials);
    expect(result.errors).toEqual({});
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("fetches credentials for connections with missing credentials", async () => {
    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "new-conn", name: "new-conn" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials).toEqual({ "new-conn": mockCredentials });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test("the ids the gate named this request are honored ahead of the probe's own answer", async () => {
    // The probe resolves each connection's facts best-effort, so it can report
    // nothing for a connection the gate already refused. The gate's ids reach
    // the resolver first and are never minted for.
    const sessionData = {
      ...mockSessionData,
      credentials: { org1: { "gate-named": mock.credentials({ AccessKeyId: "stale" }) } },
    };
    const probe = vi.fn(async () => []);

    const result = await getAllSessionCredentials(
      sessionData,
      [
        mock.connectionConfig({ id: "gate-named", name: "gate-named" }),
        mock.connectionConfig({ id: "browsable", name: "browsable" }),
      ],
      SESSION_ID,
      "org1",
      probe,
      ["gate-named"],
    );

    expect(probe).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(result.credentials["gate-named"]).toBeUndefined();
    expect(result.credentials["browsable"]).toEqual(mockCredentials);
  });

  test("a public connection never mints, records no error, and prunes a stale credential", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [
          mock.providerConnection({ id: "pc-mock", isPublic: true }),
          mock.providerConnection({ id: "pc-private" }),
        ],
        providerRoles: [
          mock.providerRole({ providerConnectionId: "pc-private", accessLevel: "read-write" }),
        ],
      }),
    );
    const sessionData = {
      ...mockSessionData,
      credentials: {
        org1: {
          "public-conn": mock.credentials(),
          // A sibling private connection with an expired credential re-mints.
          "private-conn": mock.credentials({
            Expiration: new Date(Date.now() - 60 * 1000),
          }),
        },
      },
    };

    const result = await getAllSessionCredentials(
      sessionData,
      [
        mock.connectionConfig({
          id: "public-conn",
          name: "public-conn",
          grants: [mock.connectionGrant({ accessLevel: "read-only" })],
        }),
        mock.connectionConfig({
          id: "private-conn",
          name: "private-conn",
          providerConnectionId: "pc-private",
        }),
      ],
      SESSION_ID,
      "org1",
    );

    // The private sibling re-minted once; the public connection did not.
    expect(Object.keys(result.errors)).toEqual([]);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(result.credentials["public-conn"]).toBeUndefined();
    expect(result.errors["public-conn"]).toBeUndefined();
    expect(result.providers["public-conn"]).toMatchObject({
      isPublic: true,
      accessLevel: "read-only",
      allowsSharing: false,
    });
  });

  test("a provider the plan does not entitle never mints and prunes its cached credential", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [
          mock.providerConnection({ id: "pc-mock", entitled: false }),
          mock.providerConnection({ id: "pc-paid" }),
        ],
        providerRoles: [
          mock.providerRole({ providerConnectionId: "pc-mock", accessLevel: "read-write" }),
          mock.providerRole({ providerConnectionId: "pc-paid", accessLevel: "read-write" }),
        ],
      }),
    );
    const sessionData = {
      ...mockSessionData,
      credentials: { org1: { "free-conn": mock.credentials({ AccessKeyId: "stale" }) } },
    };

    const result = await getAllSessionCredentials(
      sessionData,
      [
        mock.connectionConfig({ id: "free-conn", name: "free-conn" }),
        mock.connectionConfig({
          id: "paid-conn",
          name: "paid-conn",
          providerConnectionId: "pc-paid",
        }),
      ],
      SESSION_ID,
      "org1",
    );

    // Only the entitled sibling minted, and the stale credential the free
    // provider held is gone rather than left to outlive the downgrade.
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(result.credentials["free-conn"]).toBeUndefined();
    // Not a broken connection: no mint error, no error dot.
    expect(result.errors["free-conn"]).toBeUndefined();
    expect(result.credentials["paid-conn"]).toEqual(mockCredentials);
    expect(result.providers["free-conn"]).toMatchObject({ entitled: false });
  });

  test("a gate-locked connection never mints and prunes its cached credential", async () => {
    const sessionData = {
      ...mockSessionData,
      credentials: { org1: { "locked-conn": mock.credentials({ AccessKeyId: "stale" }) } },
    };

    const result = await getAllSessionCredentials(
      sessionData,
      [
        mock.connectionConfig({ id: "locked-conn", name: "locked-conn" }),
        mock.connectionConfig({ id: "private-conn", name: "private-conn" }),
      ],
      SESSION_ID,
      "org1",
      async () => [{ id: "locked-conn" }],
    );

    // Only the browsable sibling minted.
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(result.credentials["locked-conn"]).toBeUndefined();
    // A lock is not a broken connection: no mint error, no error dot.
    expect(result.errors["locked-conn"]).toBeUndefined();
    expect(result.credentials["private-conn"]).toEqual(mockCredentials);
    expect(result.lockedConnections).toEqual([{ id: "locked-conn" }]);
  });

  test("an all-locked org mints nothing at all", async () => {
    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "locked-conn", name: "locked-conn" })],
      SESSION_ID,
      "org1",
      async () => [{ id: "locked-conn" }],
    );

    expect(mockSend).not.toHaveBeenCalled();
    expect(result.credentials).toEqual({});
  });

  test("the lock probe is asked once, with this pass's own provider facts", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [
          mock.providerConnection({ id: "pc-private", isPublic: false }),
          mock.providerConnection({ id: "pc-public", isPublic: true }),
        ],
      }),
    );
    const probe = vi.fn(async () => []);

    await getAllSessionCredentials(
      mockSessionData,
      [
        mock.connectionConfig({
          id: "conn-private",
          name: "conn-private",
          providerConnectionId: "pc-private",
        }),
        mock.connectionConfig({
          id: "conn-public",
          name: "conn-public",
          providerConnectionId: "pc-public",
          grants: [mock.connectionGrant({ accessLevel: "read-only" })],
        }),
      ],
      SESSION_ID,
      "org1",
      probe,
    );

    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith([
      { connectionId: "conn-private", isPublic: false },
      { connectionId: "conn-public", isPublic: true },
    ]);
  });

  test("no probe means no locks — callers that do not gate are unchanged", async () => {
    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "new-conn", name: "new-conn" })],
      SESSION_ID,
      "org1",
    );

    expect(result.lockedConnections).toEqual([]);
    expect(result.credentials["new-conn"]).toEqual(mockCredentials);
  });

  test("a public connection's discovered region outranks the provider's default", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [
          mock.providerConnection({ id: "pc-mock", isPublic: true, region: "us-east-1" }),
        ],
        providerRoles: [],
      }),
    );

    const result = await getAllSessionCredentials(
      mockSessionData,
      [
        mock.connectionConfig({
          id: "public-conn",
          name: "public-conn",
          providerConnectionId: "pc-mock",
          publicRegion: "us-west-2",
          grants: [mock.connectionGrant({ accessLevel: "read-only" })],
        }),
      ],
      SESSION_ID,
      "org1",
    );

    expect(result.providers["public-conn"]).toMatchObject({
      isPublic: true,
      region: "us-west-2",
    });
  });

  test("fetches credentials for connections with expired credentials", async () => {
    const sessionData = {
      ...mockSessionData,
      credentials: {
        org1: {
          "expired-conn": mock.credentials({
            Expiration: new Date(Date.now() - 60 * 1000),
          }),
        },
      },
    };

    const result = await getAllSessionCredentials(
      sessionData,
      [mock.connectionConfig({ id: "expired-conn", name: "expired-conn" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials).toEqual({ "expired-conn": mockCredentials });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test("uses the bucket's registered region over the connection's", async () => {
    vi.mocked(getBucketCatalog).mockResolvedValue(
      mock.bucketCatalog({
        buckets: [
          mock.bucketLookupRow({
            providerConnectionId: "pc-mock",
            bucketName: "mock-bucket",
            region: "us-west-2",
          }),
        ],
      }),
    );

    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "region-conn", name: "region-conn" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials["region-conn"]).toEqual(mockCredentials);
    // The session policy (inline in the STS command) and the client both
    // receive the bucket's region; the provider projection ships it too.
    expect(result.providers["region-conn"]?.region).toBe("us-west-2");
    const policyArg = vi.mocked(AssumeRoleWithWebIdentityCommand).mock.calls.at(-1)?.[0];
    const policy = JSON.parse(String((policyArg as { Policy?: string }).Policy));
    const kms = policy.Statement.find((s: { Sid?: string }) => s.Sid?.includes("KmsDecrypt"));
    expect(kms.Condition.StringEquals["kms:ViaService"]).toBe("s3.us-west-2.amazonaws.com");
  });

  test("falls back to the connection region when the bucket catalog is unavailable", async () => {
    vi.mocked(getBucketCatalog).mockRejectedValue(new Error("lookup unavailable"));

    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "fallback-conn", name: "fallback-conn" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials["fallback-conn"]).toEqual(mockCredentials);
    expect(result.providers["fallback-conn"]?.region).toBe("us-east-1");
  });

  test("mints separately for connections resolving to different roles", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [mock.providerConnection({ id: "pc-mock" })],
        providerRoles: [
          mock.providerRole({
            roleArn: "arn:aws:iam::123:role/internal",
            accessLevel: "annotate",
          }),
          mock.providerRole({
            roleArn: "arn:aws:iam::123:role/external",
            accessLevel: "read-write",
          }),
        ],
      }),
    );

    const configs = [
      mock.connectionConfig({
        name: "internal",
        id: "internal",
        bucketName: "shared-bucket",
        grants: [mock.connectionGrant({ accessLevel: "annotate" })],
      }),
      mock.connectionConfig({
        name: "external",
        id: "external",
        bucketName: "shared-bucket",
        grants: [mock.connectionGrant({ accessLevel: "read-write" })],
      }),
    ];

    const result = await getAllSessionCredentials(mockSessionData, configs, SESSION_ID, "org1");

    // No bucket dedup — each connection gets its own STS mint.
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(result.credentials["internal"]).toEqual(mockCredentials);
    expect(result.credentials["external"]).toEqual(mockCredentials);
  });

  test("fetches multiple connections in parallel", async () => {
    const configs = [
      mock.connectionConfig({ id: "conn-a", name: "conn-a" }),
      mock.connectionConfig({ id: "conn-b", name: "conn-b" }),
    ];

    const result = await getAllSessionCredentials(mockSessionData, configs, SESSION_ID, "org1");

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(result.credentials).toEqual({
      "conn-a": mockCredentials,
      "conn-b": mockCredentials,
    });
    expect(result.errors).toEqual({});
  });

  test("preserves existing valid credentials when fetching new ones", async () => {
    const existingCredentials = mock.credentials();
    const sessionData = {
      ...mockSessionData,
      credentials: { org1: { "existing-conn": existingCredentials } },
    };

    const result = await getAllSessionCredentials(
      sessionData,
      [
        mock.connectionConfig({ id: "existing-conn", name: "existing-conn" }),
        mock.connectionConfig({ id: "new-conn", name: "new-conn" }),
      ],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials["existing-conn"]).toBe(existingCredentials);
    expect(result.credentials["new-conn"]).toEqual(mockCredentials);
    // Only fetched for new-conn, not existing-conn
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test("handles partial failures gracefully", async () => {
    mockSend
      .mockResolvedValueOnce({ Credentials: mockCredentials })
      .mockRejectedValueOnce(new Error("STS service unavailable"));

    const configs = [
      mock.connectionConfig({ id: "conn-a", name: "conn-a" }),
      mock.connectionConfig({ id: "conn-b", name: "conn-b" }),
    ];

    const result = await getAllSessionCredentials(mockSessionData, configs, SESSION_ID, "org1");

    // conn-a succeeds, conn-b fails — reason recorded in errors map
    expect(result.credentials["conn-a"]).toEqual(mockCredentials);
    expect(result.credentials["conn-b"]).toBeUndefined();
    expect(result.errors["conn-b"]).toBe("STS service unavailable");
  });

  test("classifies STS AccessDenied as a role-trust-policy hint", async () => {
    const denied = Object.assign(
      new Error("Not authorized to perform sts:AssumeRoleWithWebIdentity"),
      {
        name: "AccessDenied",
      },
    );
    mockSend.mockRejectedValueOnce(denied);

    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "blocked", name: "blocked" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials["blocked"]).toBeUndefined();
    expect(result.errors["blocked"]).toMatch(/AWS STS denied AssumeRoleWithWebIdentity/);
  });

  test("records a clear per-connection error when a provider reference is stale", async () => {
    // Catalog does not contain the referenced role → resolve returns undefined.
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({ providerConnections: [], providerRoles: [] }),
    );

    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "orphaned", name: "orphaned" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials["orphaned"]).toBeUndefined();
    expect(result.errors["orphaned"]).toMatch(/no longer available/i);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("degrades to per-connection errors when the catalog lookup fails (advisory)", async () => {
    vi.mocked(getProviderCatalog).mockRejectedValue(new Error("Provider lookup is unavailable."));

    const result = await getAllSessionCredentials(
      mockSessionData,
      [
        mock.connectionConfig({ id: "conn-a", name: "conn-a" }),
        mock.connectionConfig({ id: "conn-b", name: "conn-b" }),
      ],
      SESSION_ID,
      "org1",
    );

    expect(result.errors["conn-a"]).toMatch(/unavailable/i);
    expect(result.errors["conn-b"]).toMatch(/unavailable/i);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("a failed portal-token exchange fails every connection closed (no catalog, no mint)", async () => {
    vi.mocked(exchangePortalAccessToken).mockRejectedValueOnce(
      new Error("Organization token exchange rejected: 400 Bad Request"),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The real catalog implementation, only fetch stubbed: a regression that
    // passed the empty token through would hit the service path, not this skip.
    const realCatalogModule = await vi.importActual<
      typeof import("~/.server/providers/providerCatalog.server")
    >("~/.server/providers/providerCatalog.server");
    vi.mocked(getProviderCatalog).mockImplementation(realCatalogModule.getProviderCatalog);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ providerConnections: [], providerRoles: [] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const result = await getAllSessionCredentials(
        mockSessionData,
        [mock.connectionConfig({ id: "conn-a", name: "conn-a" })],
        SESSION_ID,
        "org1",
      );

      // Without the narrow token the portal would skip its membership check,
      // so no catalog call runs at all — neither the token path nor the
      // service path.
      expect(getProviderCatalog).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(getBucketCatalog).not.toHaveBeenCalled();
      expect(result.errors["conn-a"]).toMatch(/unavailable/i);
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  test("a failed catalog lookup must not crash the process when the exchange also rejects", async () => {
    // The crash sequence: every consumer bails at the !catalog check before
    // awaiting the token, so an eagerly-started exchange rejects with no
    // handler attached. The exchange is only started by a mint now — a
    // request where nothing mints never touches it.
    const onUnhandled = vi.fn();
    process.on("unhandledRejection", onUnhandled);
    vi.mocked(getProviderCatalog).mockRejectedValue(
      new Error("The connection to the admin portal is unavailable right now."),
    );
    vi.mocked(exchangeOrgIdToken).mockRejectedValue(
      new Error("Organization token exchange rejected: 400 Bad Request"),
    );

    try {
      const result = await getAllSessionCredentials(
        mockSessionData,
        [mock.connectionConfig({ id: "conn-a", name: "conn-a" })],
        SESSION_ID,
        "org1",
      );

      expect(result.errors["conn-a"]).toMatch(/unavailable/i);
      expect(mockSend).not.toHaveBeenCalled();
      // No mint ever started the exchange.
      expect(exchangeOrgIdToken).not.toHaveBeenCalled();
      // Give the microtask queue a turn to surface any stray rejection.
      await new Promise((resolve) => setImmediate(resolve));
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  test("a rejected exchange consumed by its mint surfaces a per-connection error, not a crash", async () => {
    vi.mocked(exchangeOrgIdToken).mockRejectedValue(
      new Error("Organization token exchange rejected: 400 Bad Request"),
    );

    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "conn-a", name: "conn-a" })],
      SESSION_ID,
      "org1",
    );

    expect(AssumeRoleWithWebIdentityCommand).not.toHaveBeenCalled();
    expect(result.errors["conn-a"]).toMatch(/exchange rejected/);
  });

  test("resolves region/roleArn from the catalog and calls STS accordingly", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(
      catalogFor({
        region: "us-west-2",
        roleArn: "arn:aws:iam::123456789012:role/test-role",
      }),
    );

    await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ bucketName: "test-bucket" })],
      SESSION_ID,
      "org1",
    );

    expect(STSClient).toHaveBeenCalledWith({
      endpoint: "https://sts.us-east-1.amazonaws.com",
      region: "us-west-2",
    });

    expect(AssumeRoleWithWebIdentityCommand).toHaveBeenCalledWith({
      RoleArn: "arn:aws:iam::123456789012:role/test-role",
      RoleSessionName: "Test-User",
      WebIdentityToken: NARROW_TOKEN,
      DurationSeconds: 3600,
      Policy: buildSessionPolicy({
        bucketName: "test-bucket",
        prefix: "",
        region: "us-west-2",
        accessLevel: "read-write",
      }),
    });
  });

  test("AWS connection: AssumeRoleWithWebIdentityCommand receives inline session Policy", async () => {
    await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ bucketName: "scoped-bucket", prefix: "tenant-a" })],
      SESSION_ID,
      "org1",
    );

    const expectedPolicy = buildSessionPolicy({
      bucketName: "scoped-bucket",
      prefix: "tenant-a",
      region: "us-east-1",
      accessLevel: "read-write",
    });

    expect(AssumeRoleWithWebIdentityCommand).toHaveBeenCalledWith(
      expect.objectContaining({ Policy: expectedPolicy }),
    );
  });

  test("AWS connection with empty prefix: Policy permits whole-bucket scope", async () => {
    await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ bucketName: "whole-bucket", prefix: "" })],
      SESSION_ID,
      "org1",
    );

    const expectedPolicy = buildSessionPolicy({
      bucketName: "whole-bucket",
      prefix: "",
      region: "us-east-1",
      accessLevel: "read-write",
    });

    expect(AssumeRoleWithWebIdentityCommand).toHaveBeenCalledWith(
      expect.objectContaining({ Policy: expectedPolicy }),
    );
  });

  test("picks the grant with the highest access level across all visible grants", async () => {
    const providerId = "pc-multi";
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [mock.providerConnection({ id: providerId })],
        providerRoles: [
          mock.providerRole({
            providerConnectionId: providerId,
            roleArn: "arn:aws:iam::123:role/read-only",
            accessLevel: "read-only",
          }),
          mock.providerRole({
            providerConnectionId: providerId,
            roleArn: "arn:aws:iam::123:role/annotate",
            accessLevel: "annotate",
          }),
          mock.providerRole({
            providerConnectionId: providerId,
            roleArn: "arn:aws:iam::123:role/read-write",
            accessLevel: "read-write",
          }),
        ],
      }),
    );

    const config = mock.connectionConfig({
      id: "multi-grant",
      name: "multi-grant",
      providerConnectionId: providerId,
      grants: [
        // Grants are ordered least-permissive-first; the selector must rank by
        // access level rather than rely on insertion order.
        mock.connectionGrant({ accessLevel: "read-only", scope: "org1/lab" }),
        mock.connectionGrant({ accessLevel: "annotate", scope: "org1/lab" }),
        mock.connectionGrant({ accessLevel: "read-write", scope: "org1/lab" }),
      ],
    });

    await getAllSessionCredentials(mockSessionData, [config], SESSION_ID, "org1");

    const call = vi.mocked(AssumeRoleWithWebIdentityCommand).mock.calls[0]?.[0];
    expect(call).toBeDefined();
    const policyJson = call?.Policy;
    expect(policyJson).toBeDefined();
    const policy = JSON.parse(policyJson as string) as {
      Statement: Array<{ Sid: string }>;
    };
    // read-write was selected → prefix write present; the sidecar statement is
    // omitted because the prefix grant subsumes it.
    expect(policy.Statement.some((s) => s.Sid === "PutObjectScopedToPrefix")).toBe(true);
    expect(policy.Statement.some((s) => s.Sid === "PutOwnSidecars")).toBe(false);
  });

  test("RustFS connection: Policy field is present (STS on endpoint, inline policy honored)", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(
      catalogFor({
        endpoint: "https://rustfs-poc.cytar.io",
        providerType: "rustfs",
      }),
    );

    await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ bucketName: "tenants", prefix: "acme" })],
      SESSION_ID,
      "org1",
    );

    const call = vi.mocked(AssumeRoleWithWebIdentityCommand).mock.calls[0]?.[0];
    expect(call).toBeDefined();
    // The RustFS mint carries no RoleArn — the mapped per-org policy set is
    // the entitlement, and the ARWWI handler never reads the field.
    expect(call?.RoleArn).toBeUndefined();
    const policyJson = call?.Policy;
    expect(policyJson).toBeDefined();
    const policy = JSON.parse(policyJson as string) as {
      Statement: Array<{ Sid: string; Action: string; Resource: string | string[] }>;
    };
    expect(policy.Statement.some((s) => s.Sid === "ListBucketScopedToPrefix")).toBe(true);
    expect(policy.Statement.some((s) => s.Sid === "GetObjectScopedToPrefix")).toBe(true);
    // The RustFS variant of the session policy: no KMS statements (RustFS has
    // none), and every resource is an S3 ARN — RustFS's parser fails the
    // whole mint on the AWS variant's `Resource: "*"`.
    expect(policy.Statement.some((s) => s.Action.startsWith("kms:"))).toBe(false);
    for (const statement of policy.Statement) {
      for (const resource of [statement.Resource].flat()) {
        expect(resource).toMatch(/^arn:aws:s3:::/);
      }
    }
  });

  test("FAIL CLOSED: an AWS connection whose grant resolves a null roleArn never mints", async () => {
    // The portal contract: an ARN-less (rustfs) provider role carries roleArn
    // null. If it leaks onto an AWS-path connection, the mint must fail closed
    // rather than send a null RoleArn to STS.
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [
          mock.providerConnection({
            id: "pc-mock",
            endpoint: null,
            region: "us-east-1",
            providerType: "aws",
          }),
        ],
        providerRoles: [
          mock.providerRole({
            providerConnectionId: "pc-mock",
            roleArn: null as unknown as string,
            accessLevel: "read-write",
            bucketIds: ["bucket-mock-id"],
          }),
        ],
      }),
    );

    const result = await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ bucketName: "tenants", prefix: "acme" })],
      SESSION_ID,
      "org1",
    );

    expect(AssumeRoleWithWebIdentityCommand).not.toHaveBeenCalled();
    expect(Object.values(result.errors)[0]).toMatch(/role ARN/i);
  });

  test("returns empty credentials when no bucket configs provided", async () => {
    const result = await getAllSessionCredentials(mockSessionData, [], SESSION_ID, "org1");

    expect(result.credentials).toEqual({});
    expect(result.errors).toEqual({});
    expect(mockSend).not.toHaveBeenCalled();
    // no catalog lookup when nothing is stale
    expect(getProviderCatalog).not.toHaveBeenCalled();
  });

  test("fail-closed: over-length inline policy surfaces a connection-level error and does not call STS", async () => {
    // A bucket + prefix long enough to push the serialized inline policy past
    // the 2048-char AWS `Policy` parameter ceiling.
    const oversizedConfig = mock.connectionConfig({
      name: "oversized",
      id: "oversized",
      bucketName: "b".repeat(800),
      prefix: "p".repeat(800),
    });

    const result = await getAllSessionCredentials(
      mockSessionData,
      [oversizedConfig],
      SESSION_ID,
      "org1",
    );

    // InlinePolicySizeError is thrown before any STS call.
    expect(mockSend).not.toHaveBeenCalled();
    // No credential is minted for the connection.
    expect(result.credentials["oversized"]).toBeUndefined();
    // The connection is named in the errors map with the cause.
    expect(result.errors["oversized"]).toMatch(/inline session policy size ceiling exceeded/i);
  });

  test("mints with the per-org exchanged token, never the multi-org session token", async () => {
    await getAllSessionCredentials(
      mockSessionData,
      [mock.connectionConfig({ id: "org-conn", name: "org-conn" })],
      SESSION_ID,
      "org1",
    );

    expect(exchangeOrgIdToken).toHaveBeenCalledWith(SESSION_ID, "org1", "access-token");
    expect(AssumeRoleWithWebIdentityCommand).toHaveBeenCalledWith(
      expect.objectContaining({ WebIdentityToken: NARROW_TOKEN }),
    );
    expect(AssumeRoleWithWebIdentityCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ WebIdentityToken: "id-token-for-sts" }),
    );
  });

  test("the mint org is the passed organization argument", async () => {
    await getAllSessionCredentials(
      {
        ...mockSessionData,
        user: mock.user({
          organizations: {
            vericura: { groups: ["vericura/lab", "vericura/lab/admins"], attributes: {} },
          },
        }),
      },
      [
        mock.connectionConfig({
          id: "switched",
          name: "switched",
          organization: "vericura",
          grants: [mock.connectionGrant({ scope: "vericura/lab" })],
        }),
      ],
      SESSION_ID,
      "vericura",
    );

    expect(exchangeOrgIdToken).toHaveBeenCalledWith(SESSION_ID, "vericura", "access-token");
  });

  test("does not exchange when every credential is still valid", async () => {
    const result = await getAllSessionCredentials(
      { ...mockSessionData, credentials: { org1: { cached: mock.credentials() } } },
      [mock.connectionConfig({ id: "cached", name: "cached" })],
      SESSION_ID,
      "org1",
    );

    expect(result.credentials["cached"]).toBeDefined();
    expect(exchangeOrgIdToken).not.toHaveBeenCalled();
  });
});
