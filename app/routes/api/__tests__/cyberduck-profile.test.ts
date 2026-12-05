import { describe, expect, test, vi } from "vitest";

import { authContext } from "~/.server/auth/authMiddleware";
import { getBucketCatalogForService } from "~/.server/providers/bucketCatalog.server";
import { getProviderCatalogForService } from "~/.server/providers/providerCatalog.server";
import { loader } from "~/routes/api/cyberduck-profile.$id";
import { getConnection } from "~/routes/connections/connections.server";
import mock from "~/utils/__tests__/__mocks__";

const getBucketCatalogForServiceMock = vi.hoisted(() => vi.fn());

vi.mock("~/.server/db/prisma", () => ({ prisma: {} }));
vi.mock("~/.server/db/redis", () => ({ redis: {} }));
vi.mock("~/.server/providers/providerCatalog.server", async () => {
  const actual = await vi.importActual<typeof import("~/.server/providers/providerCatalog.server")>(
    "~/.server/providers/providerCatalog.server",
  );
  return { ...actual, getProviderCatalogForService: vi.fn() };
});
vi.mock("~/.server/providers/bucketCatalog.server", async () => {
  const actual = await vi.importActual<typeof import("~/.server/providers/bucketCatalog.server")>(
    "~/.server/providers/bucketCatalog.server",
  );
  return { ...actual, getBucketCatalogForService: getBucketCatalogForServiceMock };
});
vi.mock("~/routes/connections/connections.server", () => ({
  getConnection: vi.fn(),
}));
vi.mock("~/config", async (importOriginal) => ({
  cytarioConfig: {
    ...(await importOriginal<typeof import("~/config")>()).cytarioConfig,
    auth: {
      baseUrl: "http://localhost:8080/realms/master",
      cyberduckClientId: "cyberduck-client",
      scopes: ["openid", "profile", "organization:*"],
      externalClientScopes: ["openid", "profile", "organization"],
    },
    endpoints: { webapp: "https://cytario.example.com" },
    providers: { catalogFailureBackoffMs: 5_000 },
  },
}));

const READ_ONLY_ARN = "arn:aws:iam::123456789012:role/cytario/provider-roles/org-ro";
const ADMIN_ARN = "arn:aws:iam::123456789012:role/cytario/provider-roles/internal-admin";
const ANNOTATE_ARN = "arn:aws:iam::123456789012:role/cytario/provider-roles/lab-an";
const READ_WRITE_ARN = "arn:aws:iam::123456789012:role/cytario/provider-roles/lab-rw";
const RUSTFS_ENDPOINT = "https://rustfs.example.com";
const RUSTFS_ROLE_PLACEHOLDER = "rustfs:mock:read-only";

/** The DEV-fixture shape from C-435: org-root read-only grant + internal-group admin grant. */
function sharedCatalog() {
  return mock.providerCatalog({
    providerRoles: [
      mock.providerRole({ roleArn: READ_ONLY_ARN, accessLevel: "read-only" }),
      mock.providerRole({ roleArn: ADMIN_ARN, accessLevel: "admin" }),
    ],
  });
}

function sharedConnection() {
  return mock.connectionConfig({
    grants: [
      mock.connectionGrant({ scope: "*", accessLevel: "read-only" }),
      mock.connectionGrant({ scope: "org1/internal", accessLevel: "admin" }),
    ],
  });
}

function buildArgs(
  user: ReturnType<typeof mock.user>,
  connectionId = "conn-uuid-1",
  lockedConnections: Array<{ id: string; message?: string }> = [],
) {
  const ctx = new Map<unknown, unknown>();
  ctx.set(authContext, {
    user,
    authTokens: { accessToken: "t", idToken: "t" },
    requestOrganization: "org1",
    lockedConnections,
  });
  return {
    request: new Request(`http://localhost/api/v1/org1/cyberduck-profile/${connectionId}`),
    params: { id: connectionId },
    context: { get: (k: unknown) => ctx.get(k), set: (k: unknown, v: unknown) => ctx.set(k, v) },
  } as unknown as Parameters<typeof loader>[0];
}

function rolearnOf(profileXml: string): string | undefined {
  return profileXml
    .split("<key>s3.assumerole.rolearn</key>")[1]
    ?.split("<string>")[1]
    ?.split("</string>")[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  getBucketCatalogForServiceMock.mockResolvedValue({ buckets: [] });
});

describe("cyberduck-profile loader — SRS-CY-43111", () => {
  test("a gate-locked connection yields no profile at all", async () => {
    // The profile embeds the role ARN and STS endpoint — the mint material the
    // lock refuses.
    vi.mocked(getConnection).mockResolvedValue(sharedConnection());
    vi.mocked(getProviderCatalogForService).mockResolvedValue(sharedCatalog());
    const user = mock.user({
      organizations: { org1: { groups: ["org1/internal"], attributes: {} } },
    });

    const response = (await loader(
      buildArgs(user, "conn-uuid-1", [
        { id: "conn-uuid-1", message: "Upgrade plan to browse private data." },
      ]),
    )) as Response;

    expect(response.status).toBe(402);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe("Upgrade plan to browse private data.");
  });

  test("a lock on a different connection leaves this profile intact", async () => {
    vi.mocked(getConnection).mockResolvedValue(sharedConnection());
    vi.mocked(getProviderCatalogForService).mockResolvedValue(sharedCatalog());
    const user = mock.user({
      organizations: { org1: { groups: ["org1/internal"], attributes: {} } },
    });

    const response = (await loader(
      buildArgs(user, "conn-uuid-1", [{ id: "conn-elsewhere" }]),
    )) as Response;

    expect(response.status).toBe(200);
    expect(rolearnOf(await response.text())).toBe(ADMIN_ARN);
  });

  test("C-435 regression: member of the admin-granted group gets the admin role, not grants[0]", async () => {
    vi.mocked(getConnection).mockResolvedValue(sharedConnection());
    vi.mocked(getProviderCatalogForService).mockResolvedValue(sharedCatalog());
    // grants[0] is the org-root read-only grant; the user must still get admin.
    const user = mock.user({
      organizations: { org1: { groups: ["org1/internal"], attributes: {} } },
    });

    const response = (await loader(buildArgs(user))) as Response;

    expect(response.status).toBe(200);
    expect(rolearnOf(await response.text())).toBe(ADMIN_ARN);
  });

  test("plain org member (org-root grant only applicable) gets the read-only role", async () => {
    vi.mocked(getConnection).mockResolvedValue(sharedConnection());
    vi.mocked(getProviderCatalogForService).mockResolvedValue(sharedCatalog());
    const user = mock.user({ organizations: { org1: { groups: [], attributes: {} } } });

    const response = (await loader(buildArgs(user))) as Response;

    expect(response.status).toBe(200);
    expect(rolearnOf(await response.text())).toBe(READ_ONLY_ARN);
  });

  test("member of several granted groups gets the highest access level's role", async () => {
    vi.mocked(getConnection).mockResolvedValue(
      mock.connectionConfig({
        grants: [
          mock.connectionGrant({ scope: "org1/annotate-team", accessLevel: "annotate" }),
          mock.connectionGrant({ scope: "org1/rw-team", accessLevel: "read-write" }),
        ],
      }),
    );
    vi.mocked(getProviderCatalogForService).mockResolvedValue(
      mock.providerCatalog({
        providerRoles: [
          mock.providerRole({ roleArn: ANNOTATE_ARN, accessLevel: "annotate" }),
          mock.providerRole({ roleArn: READ_WRITE_ARN, accessLevel: "read-write" }),
        ],
      }),
    );
    const user = mock.user({
      organizations: { org1: { groups: ["org1/annotate-team", "org1/rw-team"], attributes: {} } },
    });

    const response = (await loader(buildArgs(user))) as Response;

    expect(response.status).toBe(200);
    expect(rolearnOf(await response.text())).toBe(READ_WRITE_ARN);
  });

  test("user with no applicable grant is refused with 403 and no XML", async () => {
    // The connection stays visible via its grant scope (getConnection canSee),
    // but the only grant's level has no role in the catalog — it resolves to
    // nothing, so no applicable grant remains for the user.
    vi.mocked(getConnection).mockResolvedValue(
      mock.connectionConfig({
        grants: [mock.connectionGrant({ scope: "org1/internal", accessLevel: "annotate" })],
      }),
    );
    vi.mocked(getProviderCatalogForService).mockResolvedValue(
      mock.providerCatalog({
        providerRoles: [mock.providerRole({ roleArn: READ_ONLY_ARN })],
      }),
    );
    const user = mock.user({
      organizations: { org1: { groups: ["org1/internal"], attributes: {} } },
    });

    const response = (await loader(buildArgs(user))) as Response;

    expect(response.status).toBe(403);
    expect(await response.text()).toBe(
      "You are not a member of any group granted access to this connection.",
    );
  });

  test("catalog lookup failure degrades to 502", async () => {
    vi.mocked(getConnection).mockResolvedValue(sharedConnection());
    vi.mocked(getProviderCatalogForService).mockRejectedValue(new Error("catalog down"));

    const response = (await loader(buildArgs(mock.user()))) as Response;

    expect(response.status).toBe(502);
  });

  test("the bucket catalog is fetched through the service path, not the user bearer", async () => {
    vi.mocked(getConnection).mockResolvedValue(sharedConnection());
    vi.mocked(getProviderCatalogForService).mockResolvedValue(
      mock.providerCatalog({
        providerRoles: [
          mock.providerRole({
            roleArn: ADMIN_ARN,
            accessLevel: "admin",
            bucketIds: ["bucket-mock-id"],
          }),
        ],
      }),
    );
    getBucketCatalogForServiceMock.mockResolvedValue(mock.bucketCatalog());
    const user = mock.user({
      organizations: { org1: { groups: ["org1/internal"], attributes: {} } },
    });

    const response = (await loader(buildArgs(user))) as Response;

    expect(response.status).toBe(200);
    // Org by alias, no user token involved — a user-mode failure must be unable
    // to pin this lookup.
    expect(getBucketCatalogForService).toHaveBeenCalledWith("org1");
    expect(getBucketCatalogForService).not.toHaveBeenCalledWith("org1", expect.anything());
  });

  test("connection not visible to the user is 404", async () => {
    vi.mocked(getConnection).mockResolvedValue(null);

    const response = (await loader(buildArgs(mock.user()))) as Response;

    expect(response.status).toBe(404);
  });

  describe("rustfs provider connection", () => {
    function rustfsCatalog() {
      return mock.providerCatalog({
        providerConnections: [
          mock.providerConnection({
            providerType: "rustfs",
            endpoint: RUSTFS_ENDPOINT,
            region: "us-east-1",
          }),
        ],
        providerRoles: [
          mock.providerRole({ roleArn: RUSTFS_ROLE_PLACEHOLDER, accessLevel: "read-only" }),
        ],
      });
    }

    test("member gets a RustFS profile with the compatibility properties and no role ARN", async () => {
      vi.mocked(getConnection).mockResolvedValue(sharedConnection());
      vi.mocked(getProviderCatalogForService).mockResolvedValue(rustfsCatalog());
      const user = mock.user({ organizations: { org1: { groups: [], attributes: {} } } });

      const response = (await loader(buildArgs(user))) as Response;

      expect(response.status).toBe(200);
      const xml = await response.text();
      for (const fragment of [
        "<key>s3.upload.multipart.lookup</key>\n        <string>false</string>",
        "<key>s3.cloudfront.preload.enable</key>\n        <string>false</string>",
        "<key>s3.versioning.enable</key>\n        <string>false</string>",
        "<key>s3.acl.default</key>\n        <string>none</string>",
        "<key>s3.bucket.virtualhost.disable</key>\n        <true/>",
      ] as const) {
        expect(xml).toContain(fragment);
      }
      expect(xml).not.toContain("s3.assumerole.rolearn");
      expect(xml).toContain("OAuth Client ID");
      expect(xml).toContain("STS Endpoint");
      // The STS endpoint for a non-AWS provider is the connection endpoint
      // itself (RustFS serves STS on the S3 host).
      expect(xml).toContain(RUSTFS_ENDPOINT.replace("https://", ""));
    });

    test("public RustFS provider keeps the compatibility properties on the anonymous profile", async () => {
      vi.mocked(getConnection).mockResolvedValue(
        mock.connectionConfig({
          grants: [mock.connectionGrant({ scope: "*", accessLevel: "read-only" })],
        }),
      );
      vi.mocked(getProviderCatalogForService).mockResolvedValue(
        mock.providerCatalog({
          providerConnections: [
            mock.providerConnection({
              providerType: "rustfs",
              endpoint: RUSTFS_ENDPOINT,
              region: "us-east-1",
              isPublic: true,
            }),
          ],
          providerRoles: [],
        }),
      );
      const user = mock.user({
        organizations: { org1: { groups: ["org1/internal"], attributes: {} } },
      });

      const response = (await loader(buildArgs(user))) as Response;

      expect(response.status).toBe(200);
      const xml = await response.text();
      // The endpoint cannot serve the disabled calls regardless of auth mode,
      // so the anonymous profile carries the same properties.
      expect(xml).toContain(
        "<key>s3.upload.multipart.lookup</key>\n        <string>false</string>",
      );
      expect(xml).toContain("<key>Anonymous Configurable</key>");
      expect(xml).not.toContain("s3.assumerole.rolearn");
    });
  });

  test("AWS profiles stay unchanged: no compatibility properties, role ARN embedded", async () => {
    vi.mocked(getConnection).mockResolvedValue(sharedConnection());
    vi.mocked(getProviderCatalogForService).mockResolvedValue(sharedCatalog());
    const user = mock.user({ organizations: { org1: { groups: [], attributes: {} } } });

    const response = (await loader(buildArgs(user))) as Response;

    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).not.toContain("s3.upload.multipart.lookup");
    expect(xml).not.toContain("s3.cloudfront.preload.enable");
    expect(xml).not.toContain("s3.versioning.enable");
    expect(xml).not.toContain("s3.acl.default");
    expect(rolearnOf(xml)).toBe(READ_ONLY_ARN);
  });

  describe("public provider connection", () => {
    function publicCatalog() {
      return mock.providerCatalog({
        providerConnections: [mock.providerConnection({ isPublic: true })],
        providerRoles: [],
      });
    }

    function publicConnection() {
      return mock.connectionConfig({
        grants: [
          mock.connectionGrant({ scope: "*", accessLevel: "read-only" }),
          mock.connectionGrant({ scope: "org1/internal", accessLevel: "admin" }),
        ],
      });
    }

    test("member gets an anonymous-login profile with no OAuth, STS or rolearn", async () => {
      vi.mocked(getConnection).mockResolvedValue(publicConnection());
      vi.mocked(getProviderCatalogForService).mockResolvedValue(publicCatalog());
      const user = mock.user({
        organizations: { org1: { groups: ["org1/internal"], attributes: {} } },
      });

      const response = (await loader(buildArgs(user))) as Response;

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/xml");
      const xml = await response.text();
      expect(xml).toContain("<key>Anonymous Configurable</key>\n        <true/>");
      expect(xml).not.toContain("OAuth Client ID");
      expect(xml).not.toContain("STS Endpoint");
      expect(xml).not.toContain("s3.assumerole.rolearn");
      expect(xml).toContain("<key>s3.hostname.default</key>");
      expect(xml).toContain("<key>Default Path</key>");
    });

    test("non-member is still refused with 403", async () => {
      vi.mocked(getConnection).mockResolvedValue(
        mock.connectionConfig({
          grants: [mock.connectionGrant({ scope: "org1/private-team", accessLevel: "read-only" })],
        }),
      );
      vi.mocked(getProviderCatalogForService).mockResolvedValue(publicCatalog());
      const user = mock.user({ organizations: { org1: { groups: [], attributes: {} } } });

      const response = (await loader(buildArgs(user))) as Response;

      expect(response.status).toBe(403);
      expect(await response.text()).toBe(
        "You are not a member of any group granted access to this connection.",
      );
    });
  });
});
