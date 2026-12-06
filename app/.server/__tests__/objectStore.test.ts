import { beforeEach, describe, expect, test, vi } from "vitest";

import { withHostRequestContext, type HostRequestData } from "../hostRequestContext";
import { createObjectStore } from "../objectStore";
import { getProviderCatalog } from "~/.server/providers/providerCatalog.server";
import { listConnections } from "~/routes/connections/connections.server";
import mock from "~/utils/__tests__/__mocks__";

vi.mock("~/.server/auth/orgTokenExchange", async () =>
  (await import("~/utils/__tests__/orgTokenExchangeMock")).orgTokenExchangeMocks(),
);

vi.mock("~/config", async (importOriginal) => ({
  cytarioConfig: {
    ...(await importOriginal<typeof import("~/config")>()).cytarioConfig,
    endpoints: { webapp: "https://app.cytar.io", portal: "https://admin.cytar.io" },
  },
}));

vi.mock("~/.server/providers/providerCatalog.server", async () => {
  const actual = await vi.importActual<typeof import("~/.server/providers/providerCatalog.server")>(
    "~/.server/providers/providerCatalog.server",
  );
  return { ...actual, getProviderCatalog: vi.fn() };
});

vi.mock("~/.server/providers/bucketCatalog.server", () => ({
  getBucketCatalog: vi.fn(async () => undefined),
  findBucketByName: vi.fn(() => undefined),
}));

vi.mock("~/routes/connections/connections.server", () => ({
  listConnections: vi.fn(),
}));

const stsSendMock = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/client-sts", () => ({
  STSClient: class {
    send = stsSendMock;
  },
  AssumeRoleWithWebIdentityCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
  Credentials: class {},
}));

vi.mock("@aws-sdk/client-s3", () => {
  const send = vi.fn(async () => ({ Contents: [], IsTruncated: false }));
  return {
    S3Client: class {
      send = send;
    },
    GetObjectCommand: class {},
    PutObjectCommand: class {},
    DeleteObjectCommand: class {},
    ListObjectsV2Command: class {},
    HeadObjectCommand: class {},
  };
});

const organization = "org1";

const requestData: HostRequestData = {
  user: mock.user({ sub: "user-1" }),
  organization,
  identity: undefined,
  authTokens: { accessToken: "access", refreshToken: "refresh", idToken: "id" },
  sessionId: "session-1",
};

const connection = mock.connectionConfig({ id: "conn-1" });

const catalogWith = (entitled: boolean, isPublic = false) => {
  const providerConnectionId = connection.providerConnectionId;
  return mock.providerCatalog({
    providerConnections: [
      mock.providerConnection({ id: providerConnectionId, entitled, isPublic }),
    ],
    providerRoles: [
      mock.providerRole({
        providerConnectionId,
        accessLevel: "read-write",
        bucketIds: [],
      }),
    ],
  });
};

describe("objectStore — plan entitlement on the mint path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listConnections).mockResolvedValue([connection]);
    stsSendMock.mockResolvedValue({
      Credentials: { AccessKeyId: "key", SecretAccessKey: "secret", SessionToken: "token" },
    });
  });

  test("refuses a read from a provider the plan does not entitle", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith(false));

    await withHostRequestContext(requestData, async () => {
      await expect(createObjectStore().get("conn-1", "file.txt")).rejects.toMatchObject({
        status: 402,
      });
    });
    expect(stsSendMock).not.toHaveBeenCalled();
  });

  test("refuses a write, a delete, a list and a size on a non-entitled provider", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith(false));
    const store = createObjectStore();

    await withHostRequestContext(requestData, async () => {
      await expect(store.put("conn-1", "file.txt", "body")).rejects.toMatchObject({ status: 402 });
      await expect(store.delete("conn-1", "file.txt")).rejects.toMatchObject({ status: 402 });
      await expect(store.list("conn-1", "")).rejects.toMatchObject({ status: 402 });
      await expect(store.size("conn-1", "file.txt")).rejects.toMatchObject({ status: 402 });
    });
    expect(stsSendMock).not.toHaveBeenCalled();
  });

  test("the refusal carries the upgrade link scoped to the org", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith(false));

    await withHostRequestContext(requestData, async () => {
      const refusal = await createObjectStore()
        .get("conn-1", "file.txt")
        .catch((error: unknown) => error as Response);

      expect(await (refusal as Response).json()).toEqual({
        error: expect.stringContaining("free plan"),
        resolveUrl: expect.stringContaining("/billing?org=org1"),
        resolveLabel: "Upgrade plan",
      });
    });
  });

  test("an entitled provider mints as before", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith(true));

    await withHostRequestContext(requestData, async () => {
      await createObjectStore().get("conn-1", "file.txt");
    });
    expect(stsSendMock).toHaveBeenCalledTimes(1);
  });

  test("a public provider lists without an entitlement check — it mints nothing either way", async () => {
    const providerConnectionId = connection.providerConnectionId;
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerConnections: [
          mock.providerConnection({ id: providerConnectionId, entitled: false, isPublic: true }),
        ],
        providerRoles: [],
      }),
    );

    await withHostRequestContext(requestData, async () => {
      // A public provider needs no entitlement; the refusal is not the plan's.
      const outcome = await createObjectStore()
        .list("conn-1", "")
        .catch((error: unknown) => error as Error);
      expect((outcome as Error).message).not.toContain("free plan");
    });
  });
});
