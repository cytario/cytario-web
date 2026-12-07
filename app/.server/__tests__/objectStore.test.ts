import { beforeEach, describe, expect, test, vi } from "vitest";

import { withHostRequestContext, type HostRequestData } from "../hostRequestContext";
import { createObjectStore } from "../objectStore";
import { getProviderCatalog } from "~/.server/providers/providerCatalog.server";
import { listConnections } from "~/routes/connections/connections.server";
import mock from "~/utils/__tests__/__mocks__";

const runGatesMock = vi.hoisted(() => vi.fn());
const hasGatesMock = vi.hoisted(() => vi.fn());
vi.mock("~/.server/pluginGates", () => ({
  runGates: runGatesMock,
  hasGates: hasGatesMock,
}));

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

const catalogWith = (isPublic = false) => {
  const providerConnectionId = connection.providerConnectionId;
  return mock.providerCatalog({
    providerConnections: [mock.providerConnection({ id: providerConnectionId, isPublic })],
    providerRoles: [
      mock.providerRole({
        providerConnectionId,
        accessLevel: "read-write",
        bucketIds: [],
      }),
    ],
  });
};

describe("objectStore — the gate's verdict on the mint path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listConnections).mockResolvedValue([connection]);
    stsSendMock.mockResolvedValue({
      Credentials: { AccessKeyId: "key", SecretAccessKey: "secret", SessionToken: "token" },
    });
    hasGatesMock.mockReturnValue(true);
    runGatesMock.mockResolvedValue({ kind: "continue" });
  });

  test("refuses a read from a connection the gate locks", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith());
    runGatesMock.mockResolvedValue({
      kind: "lock",
      connectionIds: ["conn-1"],
      message: "Upgrade plan to browse private data.",
    });

    await withHostRequestContext(requestData, async () => {
      await expect(createObjectStore().get("conn-1", "file.txt")).rejects.toMatchObject({
        status: 402,
      });
    });
    expect(stsSendMock).not.toHaveBeenCalled();
  });

  test("refuses a write and a delete on a gate-locked connection", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith());
    runGatesMock.mockResolvedValue({
      kind: "lock",
      connectionIds: ["conn-1"],
    });
    const store = createObjectStore();

    await withHostRequestContext(requestData, async () => {
      await expect(store.put("conn-1", "file.txt", "body")).rejects.toMatchObject({ status: 402 });
      await expect(store.delete("conn-1", "file.txt")).rejects.toMatchObject({ status: 402 });
    });
    expect(stsSendMock).not.toHaveBeenCalled();
  });

  test("the refusal carries the gate's copy and upgrade link scoped to the org", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith());
    runGatesMock.mockResolvedValue({
      kind: "lock",
      connectionIds: ["conn-1"],
      message: "Upgrade plan to browse private data.",
      resolveUrl: "https://admin.cytar.io/billing?org=org1",
      resolveLabel: "Upgrade plan",
    });

    await withHostRequestContext(requestData, async () => {
      const refusal = await createObjectStore()
        .get("conn-1", "file.txt")
        .catch((error: unknown) => error as Response);

      expect(await (refusal as Response).json()).toEqual({
        error: "Upgrade plan to browse private data.",
        resolveUrl: "https://admin.cytar.io/billing?org=org1",
        resolveLabel: "Upgrade plan",
      });
    });
  });

  test("no gate in the build (OSS) mints as before", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith());
    hasGatesMock.mockReturnValue(false);

    await withHostRequestContext(requestData, async () => {
      await createObjectStore().get("conn-1", "file.txt");
    });
    expect(stsSendMock).toHaveBeenCalledTimes(1);
  });

  test("a gate that continues mints as before", async () => {
    vi.mocked(getProviderCatalog).mockResolvedValue(catalogWith());

    await withHostRequestContext(requestData, async () => {
      await createObjectStore().get("conn-1", "file.txt");
    });
    expect(stsSendMock).toHaveBeenCalledTimes(1);
  });
});
