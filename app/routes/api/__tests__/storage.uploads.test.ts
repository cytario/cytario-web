import { beforeEach, describe, expect, test, vi } from "vitest";

import { authContext } from "~/.server/auth/authMiddleware";
import { prisma } from "~/.server/db/prisma";
import { getBucketCatalog } from "~/.server/providers/bucketCatalog.server";
import { getProviderCatalog } from "~/.server/providers/providerCatalog.server";
import { sweepStaleUploadSessions } from "~/.server/storage/uploadCleanup";
import { action as beginAction } from "~/routes/api/storage.uploads";
import { action as abortAction } from "~/routes/api/storage.uploads.abort";
import { action as completeAction } from "~/routes/api/storage.uploads.complete";
import { loader as partUrlsAction } from "~/routes/api/storage.uploads.part-urls";
import { getConnection } from "~/routes/connections/connections.server";
import mock from "~/utils/__tests__/__mocks__";
import { ConnectionPrefixError, resolveConnectionPrefix } from "~/utils/pathUtils";

vi.mock("~/.server/db/prisma", () => ({
  prisma: {
    uploadSession: {
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));
vi.mock("~/.server/db/redis", () => ({ redis: {} }));
vi.mock("~/.server/storage/uploadCleanup", () => ({
  sweepStaleUploadSessions: vi.fn().mockResolvedValue(0),
}));

vi.mock("~/.server/auth/orgTokenExchange", async () =>
  (await import("~/utils/__tests__/orgTokenExchangeMock")).orgTokenExchangeMocks(),
);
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
vi.mock("~/routes/connections/connections.server", () => ({
  getConnection: vi.fn(),
  listConnections: vi.fn(),
}));

const s3SendMock = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/client-s3", async () => {
  const actual = await vi.importActual<typeof import("@aws-sdk/client-s3")>("@aws-sdk/client-s3");
  return {
    ...actual,
    S3Client: class {
      send = s3SendMock;
      constructor(public readonly config: Record<string, unknown>) {}
    },
  };
});

const getSignedUrlMock = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: getSignedUrlMock,
}));

const USER_ID = "mock-user-id";
const ORG = "org1";
const CONNECTION_ID = "conn-uuid-1";
const OBJECT_PATH = "folder/slide.ome.tiff";

const PART_SIZE = 10 * 1024 * 1024;

function buildArgs(body: unknown, overrides: Record<string, unknown> = {}) {
  const ctx = new Map<unknown, unknown>();
  ctx.set(authContext, {
    user: mock.user({ sub: USER_ID }),
    requestOrganization: ORG,
    sessionId: "session-1",
    authTokens: { accessToken: "test-token", idToken: "test-id" },
    credentials: {
      [CONNECTION_ID]: mock.credentials(),
    },
    credentialErrors: {},
    connectionProviders: {
      [CONNECTION_ID]: {
        region: "eu-central-1",
        endpoint: null,
        allowsSharing: true,
        accessLevel: "read-write",
        isPublic: false,
      },
    },
    ...overrides,
  });
  return {
    request: new Request(`http://localhost/api/v1/${ORG}/storage/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: {},
    context: { get: (k: unknown) => ctx.get(k), set: (k: unknown, v: unknown) => ctx.set(k, v) },
  } as unknown as Parameters<typeof beginAction>[0];
}

/** Loader args for the part-URL endpoint (GET; query params, no body). */
function partUrlsArgs(query: Record<string, string>, uploadId = "upload-1") {
  const ctx = new Map<unknown, unknown>();
  ctx.set(authContext, {
    user: mock.user({ sub: USER_ID }),
    requestOrganization: ORG,
    sessionId: "session-1",
    authTokens: { accessToken: "test-token", idToken: "test-id" },
    credentials: { [CONNECTION_ID]: mock.credentials() },
    credentialErrors: {},
    connectionProviders: {
      [CONNECTION_ID]: {
        region: "eu-central-1",
        endpoint: null,
        allowsSharing: true,
        accessLevel: "read-write",
        isPublic: false,
      },
    },
  });
  const params = { uploadId };
  const search = new URLSearchParams(query).toString();
  return {
    request: new Request(
      `http://localhost/api/v1/${ORG}/storage/uploads/${uploadId}/part-urls?${search}`,
    ),
    params,
    context: { get: (k: unknown) => ctx.get(k), set: (k: unknown, v: unknown) => ctx.set(k, v) },
  } as unknown as Parameters<typeof partUrlsAction>[0];
}

function seedWritableConnection(overrides: Record<string, unknown> = {}) {
  vi.mocked(getConnection).mockResolvedValue(
    mock.connectionConfig({
      grants: [mock.connectionGrant({ scope: "org1/lab", accessLevel: "read-write" })],
      ...overrides,
    }) as never,
  );
  vi.mocked(getProviderCatalog).mockResolvedValue(
    mock.providerCatalog({
      providerRoles: [
        mock.providerRole({ accessLevel: "read-write", bucketIds: ["bucket-mock-id"] }),
      ],
    }),
  );
  vi.mocked(getBucketCatalog).mockResolvedValue(mock.bucketCatalog());
}

const beginBody = (overrides: Record<string, unknown> = {}) => ({
  connectionId: CONNECTION_ID,
  objectPath: OBJECT_PATH,
  contentType: "image/tiff",
  size: PART_SIZE * 2 + 500,
  ...overrides,
});

const storedRow = (overrides: Record<string, unknown> = {}) => ({
  id: "upload-1",
  organization: ORG,
  userId: USER_ID,
  connectionId: CONNECTION_ID,
  objectPath: OBJECT_PATH,
  contentType: "image/tiff",
  size: BigInt(PART_SIZE * 2 + 500),
  partCount: 3,
  s3UploadId: "s3-upload-1",
  versionId: null,
  status: "PENDING",
  leaseUntil: null,
  createdAt: new Date("2026-12-05T10:00:00Z"),
  updatedAt: new Date("2026-12-05T10:00:00Z"),
  ...overrides,
});

const s3Error = (name: string) => Object.assign(new Error(name), { name });

beforeEach(() => {
  s3SendMock.mockReset();
  getSignedUrlMock.mockReset();
  getSignedUrlMock.mockImplementation(
    (_client: unknown, command: { input: { PartNumber: number } }) =>
      Promise.resolve(`https://s3.example/signed?partNumber=${command.input.PartNumber}`),
  );
  vi.mocked(sweepStaleUploadSessions).mockReset();
  vi.mocked(sweepStaleUploadSessions).mockResolvedValue(0);
  for (const prismaFn of [
    prisma.uploadSession.findFirst,
    prisma.uploadSession.create,
    prisma.uploadSession.updateMany,
  ]) {
    vi.mocked(prismaFn).mockReset();
  }
  vi.mocked(getConnection).mockReset();
  vi.mocked(getProviderCatalog).mockReset();
  vi.mocked(getBucketCatalog).mockReset();
});

describe("POST /api/v1/:org/storage/uploads (begin)", () => {
  test("happy begin: creates the S3 upload, the row, and returns part URLs", async () => {
    seedWritableConnection();
    s3SendMock.mockResolvedValue({ UploadId: "s3-upload-1" });
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.uploadSession.create).mockResolvedValue(storedRow() as never);

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as {
      upload_id: string;
      part_count: number;
      url_expires_seconds: number;
      resumable?: boolean;
    };

    expect(response.status).toBe(200);
    expect(body.upload_id).toBe("upload-1");
    expect(body.part_count).toBe(3);
    expect(body.url_expires_seconds).toBeGreaterThan(0);
    expect(body.resumable).toBeUndefined();
    expect(getSignedUrlMock).not.toHaveBeenCalled();

    const createCall = s3SendMock.mock.calls.find(
      ([command]) =>
        command instanceof Object &&
        (command as { input: { ContentType?: string } }).input?.ContentType === "image/tiff",
    );
    expect(createCall).toBeDefined();
    expect(vi.mocked(prisma.uploadSession.findFirst)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: USER_ID,
          connectionId: CONNECTION_ID,
          objectPath: OBJECT_PATH,
          status: "PENDING",
        }),
      }),
    );
    expect(vi.mocked(prisma.uploadSession.create)).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organization: ORG,
          userId: USER_ID,
          connectionId: CONNECTION_ID,
          partCount: 3,
          s3UploadId: "s3-upload-1",
          status: "PENDING",
        }),
      }),
    );
  });

  test("begin reports the credential-clamped presign window, not the standing cap", async () => {
    seedWritableConnection();
    s3SendMock.mockResolvedValue({ UploadId: "s3-upload-1" });
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.uploadSession.create).mockResolvedValue(storedRow() as never);

    // 10 minutes of credential left: the minted part URLs can only be valid for
    // ~9 minutes, so the advertised window must match that, not 3000s.
    const response = await beginAction(
      buildArgs(beginBody(), {
        credentials: {
          [CONNECTION_ID]: {
            ...mock.credentials(),
            Expiration: new Date(Date.now() + 10 * 60_000),
          },
        },
      }),
    );
    const body = (await response.json()) as { url_expires_seconds: number };

    expect(response.status).toBe(200);
    expect(body.url_expires_seconds).toBeLessThanOrEqual(9 * 60 + 2);
    expect(body.url_expires_seconds).toBeGreaterThanOrEqual(9 * 60 - 2);
  });

  test("begin piggybacks the rate-limited stale sweep", async () => {
    seedWritableConnection();
    s3SendMock.mockResolvedValue({ UploadId: "s3-upload-1" });
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.uploadSession.create).mockResolvedValue(storedRow() as never);

    await beginAction(buildArgs(beginBody()));
    expect(vi.mocked(sweepStaleUploadSessions)).toHaveBeenCalledWith(ORG);
  });

  test("permission-denied begin asserts the exact 403 contract", async () => {
    vi.mocked(getConnection).mockResolvedValue(
      mock.connectionConfig({
        name: "Lab Bucket",
        grants: [mock.connectionGrant({ accessLevel: "read-only" })],
      }) as never,
    );
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerRoles: [
          mock.providerRole({ accessLevel: "read-only", bucketIds: ["bucket-mock-id"] }),
        ],
      }),
    );
    vi.mocked(getBucketCatalog).mockResolvedValue(mock.bucketCatalog());

    const response = await beginAction(buildArgs(beginBody({ objectPath: "folder/file.tiff" })));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(403);
    expect(body.error).toBe(
      'Connection "Lab Bucket" does not permit general write at path "folder/file.tiff" — access level must be "read-write" or "admin"',
    );
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("RAW stored grants say read-write but the catalog resolves read-only → 403", async () => {
    vi.mocked(getConnection).mockResolvedValue(
      mock.connectionConfig({
        name: "Lab Bucket",
        grants: [mock.connectionGrant({ accessLevel: "read-write" })],
      }) as never,
    );
    vi.mocked(getProviderCatalog).mockResolvedValue(
      mock.providerCatalog({
        providerRoles: [
          mock.providerRole({ accessLevel: "read-only", bucketIds: ["bucket-mock-id"] }),
        ],
      }),
    );
    vi.mocked(getBucketCatalog).mockResolvedValue(mock.bucketCatalog());

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(403);
    expect(body.error).toBe(
      'Connection "Lab Bucket" does not permit general write at path "folder/slide.ome.tiff" — access level must be "read-write" or "admin"',
    );
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("connection not visible → 403, no S3 call", async () => {
    vi.mocked(getConnection).mockResolvedValue(null);
    const response = await beginAction(buildArgs(beginBody()));
    expect(response.status).toBe(403);
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("pending-row lookup is org-prefiltered", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(null);
    s3SendMock.mockResolvedValue({ UploadId: "s3-upload-1" });
    vi.mocked(prisma.uploadSession.create).mockResolvedValue(storedRow() as never);

    await beginAction(buildArgs(beginBody()));

    expect(vi.mocked(prisma.uploadSession.findFirst)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organization: ORG,
          userId: USER_ID,
          connectionId: CONNECTION_ID,
          status: "PENDING",
        }),
      }),
    );
  });

  test("idempotent resume lists acknowledged parts without CreateMultipartUpload", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    s3SendMock.mockResolvedValue({
      Parts: [
        { PartNumber: 1, ETag: '"etag-1"' },
        { PartNumber: 3, ETag: '"etag-3"' },
      ],
    });

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as {
      upload_id: string;
      part_count: number;
      uploaded_parts: { partNumber: number; etag: string }[];
      resumable: boolean;
    };

    expect(response.status).toBe(200);
    expect(body.upload_id).toBe("upload-1");
    expect(body.resumable).toBe(true);
    expect(body.part_count).toBe(3);
    expect(body.uploaded_parts).toEqual([
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 3, etag: '"etag-3"' },
    ]);

    const commandNames = s3SendMock.mock.calls.map(([command]) => command.constructor.name);
    expect(commandNames).not.toContain("CreateMultipartUploadCommand");
    expect(commandNames).toContain("ListPartsCommand");
    expect(vi.mocked(prisma.uploadSession.create)).not.toHaveBeenCalled();
  });

  test("resume paginates ListParts through IsTruncated up to the last page", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    s3SendMock
      .mockResolvedValueOnce({
        Parts: [{ PartNumber: 1, ETag: '"etag-1"' }],
        IsTruncated: true,
        NextPartNumberMarker: "1",
      })
      .mockResolvedValueOnce({
        Parts: [{ PartNumber: 2, ETag: '"etag-2"' }],
        IsTruncated: true,
        NextPartNumberMarker: "2",
      })
      .mockResolvedValueOnce({ Parts: [{ PartNumber: 3, ETag: '"etag-3"' }] });

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as {
      uploaded_parts: { partNumber: number; etag: string }[];
    };

    expect(response.status).toBe(200);
    expect(body.uploaded_parts).toEqual([
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
      { partNumber: 3, etag: '"etag-3"' },
    ]);

    const listCalls = s3SendMock.mock.calls.filter(
      ([command]) => command.constructor.name === "ListPartsCommand",
    );
    expect(listCalls).toHaveLength(3);
    expect(
      (listCalls[1]?.[0] as { input: { PartNumberMarker?: string } }).input.PartNumberMarker,
    ).toBe("1");
    expect(
      (listCalls[2]?.[0] as { input: { PartNumberMarker?: string } }).input.PartNumberMarker,
    ).toBe("2");
  });

  test("resume with a changed size is a 409 with a clear message", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ partCount: 2, size: BigInt(PART_SIZE * 2) }) as never,
    );

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toContain("different size or content type");
    expect(s3SendMock).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.uploadSession.create)).not.toHaveBeenCalled();
  });

  test("resume of a same-part-band but different size is still a 409", async () => {
    seedWritableConnection();
    // Both sizes round to 3 parts — a part-count-only guard would let this
    // through and assemble a mixed-byte object.
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ size: BigInt(PART_SIZE * 3 - 1024) }) as never,
    );

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toContain("different size or content type");
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("resume with a changed content type is a 409", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);

    const response = await beginAction(
      buildArgs(beginBody({ contentType: "application/octet-stream" })),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toContain("different size or content type");
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("resume of a reaped storage-side upload mints a fresh session", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
    s3SendMock.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === "ListPartsCommand") throw s3Error("NoSuchUpload");
      if (name === "CreateMultipartUploadCommand") {
        return { UploadId: "s3-upload-fresh" };
      }
      return {};
    });

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as {
      upload_id: string;
      uploaded_parts: { partNumber: number; etag: string }[];
      resumable: boolean;
    };

    expect(response.status).toBe(200);
    expect(body.resumable).toBe(true);
    expect(body.uploaded_parts).toEqual([]);
    // The re-minted upload id lands on the row before any URL can be minted:
    // the part-URL endpoint reads the row, never a stale presign.
    expect(vi.mocked(prisma.uploadSession.updateMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "upload-1", status: "PENDING" }),
        data: expect.objectContaining({ s3UploadId: "s3-upload-fresh" }),
      }),
    );
    // No URL was ever minted against the reaped id — begin hands out none.
    expect(getSignedUrlMock).not.toHaveBeenCalled();
  });

  test("a ListParts loop that never exhausts fails closed instead of hanging", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    s3SendMock.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === "ListPartsCommand") {
        // Always truncated, marker never advancing — a provider bug that
        // would loop forever without the page bound.
        return {
          Parts: [{ PartNumber: 1, ETag: '"etag-1"' }],
          IsTruncated: true,
          NextPartNumberMarker: "1",
        };
      }
      return {};
    });

    const response = await beginAction(buildArgs(beginBody()));

    expect(response.status).toBe(502);
    expect(
      s3SendMock.mock.calls.filter(([c]) => c.constructor.name === "ListPartsCommand"),
    ).toHaveLength(11);
  });

  test("create and the part-URL endpoint address the same object key (Key-pinning)", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(null);
    s3SendMock.mockResolvedValue({ UploadId: "s3-upload-1" });
    vi.mocked(prisma.uploadSession.create).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);

    const response = await beginAction(buildArgs(beginBody()));
    expect(response.status).toBe(200);

    const createCall = s3SendMock.mock.calls.find(
      ([command]) => command.constructor.name === "CreateMultipartUploadCommand",
    );
    expect((createCall?.[0] as { input: { Key?: string } }).input.Key).toBe(OBJECT_PATH);

    // The minted part-URL page addresses the same key for every part number.
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    const page = await partUrlsAction(partUrlsArgs({ from: "1", count: "3" }));
    expect(page.status).toBe(200);
    const signed = getSignedUrlMock.mock.calls.map(
      ([, command]) => command as { input: { Key?: string; PartNumber?: number } },
    );
    expect(signed).toHaveLength(3);
    expect(signed.map((command) => command.input.PartNumber)).toEqual([1, 2, 3]);
    for (const command of signed) {
      expect(command.input.Key).toBe(OBJECT_PATH);
    }
  });

  test("empty objectPath fails validation at the route schema", async () => {
    const response = await beginAction(buildArgs(beginBody({ objectPath: "" })));
    expect(response.status).toBe(400);
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("part-plan ceiling: size above 10,000 parts is rejected before any work", async () => {
    const response = await beginAction(buildArgs(beginBody({ size: PART_SIZE * 10_001 })));
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("10000-part S3 multipart ceiling");
    expect(vi.mocked(getConnection)).not.toHaveBeenCalled();
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("non-positive size fails validation", async () => {
    const response = await beginAction(buildArgs(beginBody({ size: 0 })));
    expect(response.status).toBe(400);
  });

  test("control characters in objectPath fail validation", async () => {
    const response = await beginAction(buildArgs(beginBody({ objectPath: "folder/file\ntiff" })));
    expect(response.status).toBe(400);
  });

  test("traversal in objectPath is rejected", async () => {
    seedWritableConnection();
    const response = await beginAction(buildArgs(beginBody({ objectPath: "../escape/file.tiff" })));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("traversal");
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("missing credentials surface the session credential error", async () => {
    seedWritableConnection();
    const args = buildArgs(beginBody(), {
      credentials: {},
      credentialErrors: { [CONNECTION_ID]: "STS denied the mint" },
    });
    const response = await beginAction(args);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("STS denied the mint");
    expect(s3SendMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/:org/storage/uploads/complete", () => {
  const completeBody = (overrides: Record<string, unknown> = {}) => ({
    upload_id: "upload-1",
    parts: [
      { ETag: '"77b8ab2bd6a9a9d5c1d7e0e4b0b7e45d"', PartNumber: 1 },
      { ETag: '"77b8ab2bd6a9a9d5c1d7e0e4b0b7e45d"', PartNumber: 2 },
    ],
    ...overrides,
  });

  test("happy complete: persists the versionId from the S3 response", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
    s3SendMock.mockResolvedValue({ VersionId: "version-7" });

    const response = await completeAction(buildArgs(completeBody()));
    const body = (await response.json()) as { version_id: string };

    expect(response.status).toBe(200);
    expect(body.version_id).toBe("version-7");
    expect(vi.mocked(prisma.uploadSession.updateMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "upload-1", status: "PENDING" },
        data: { status: "COMPLETED", versionId: "version-7" },
      }),
    );
  });

  test("idempotent race: a COMPLETED row returns the stored versionId with no S3 call", async () => {
    vi.mocked(prisma.uploadSession.findFirst)
      .mockResolvedValueOnce(storedRow({ status: "COMPLETED", versionId: "version-7" }) as never)
      .mockResolvedValueOnce(storedRow({ status: "COMPLETED", versionId: "version-7" }) as never);

    const response = await completeAction(buildArgs(completeBody()));
    const body = (await response.json()) as { version_id: string };

    expect(response.status).toBe(200);
    expect(body.version_id).toBe("version-7");
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("race on the conditional update: 0 rows updated returns the winner's versionId", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst)
      .mockResolvedValueOnce(storedRow() as never)
      .mockResolvedValueOnce(
        storedRow({ status: "COMPLETED", versionId: "winner-version" }) as never,
      );
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 0 } as never);
    s3SendMock.mockResolvedValue({ VersionId: "race-version" });

    const response = await completeAction(buildArgs(completeBody()));
    const body = (await response.json()) as { version_id: string };

    expect(response.status).toBe(200);
    expect(body.version_id).toBe("winner-version");
  });

  test("complete after abort is a 409", async () => {
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ status: "ABORTED" }) as never,
    );
    const response = await completeAction(buildArgs(completeBody()));
    expect(response.status).toBe(409);
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("complete after a FAILED sweep is a 409", async () => {
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ status: "FAILED" }) as never,
    );
    const response = await completeAction(buildArgs(completeBody()));
    expect(response.status).toBe(409);
  });

  test("complete racing an abort in flight is a 409, not a 200", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst)
      .mockResolvedValueOnce(storedRow() as never)
      .mockResolvedValueOnce(storedRow({ status: "ABORTED" }) as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 0 } as never);
    s3SendMock.mockResolvedValue({ VersionId: "our-version" });

    const response = await completeAction(buildArgs(completeBody()));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toContain("aborted");
  });

  test("cross-user complete is a 403", async () => {
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ userId: "someone-else" }) as never,
    );
    const response = await completeAction(buildArgs(completeBody()));
    expect(response.status).toBe(403);
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("org prefilter: a row in another org is not found", async () => {
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(null);
    const response = await completeAction(buildArgs(completeBody()));
    expect(response.status).toBe(404);
    expect(vi.mocked(prisma.uploadSession.findFirst)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "upload-1", organization: ORG }),
      }),
    );
  });

  test("a lifecycle-reaped upload (PENDING row, no object) is a 409, not a 502", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    s3SendMock
      .mockRejectedValueOnce(s3Error("NoSuchUpload"))
      .mockRejectedValueOnce(s3Error("NotFound"));

    const response = await completeAction(buildArgs(completeBody()));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toBe("The multipart upload no longer exists on the storage provider");
  });

  test("complete addresses the same object key the begin wrote (resolveConnectionPrefix)", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
    s3SendMock.mockResolvedValue({ VersionId: "version-7" });

    const response = await completeAction(buildArgs(completeBody()));
    expect(response.status).toBe(200);

    const completeCall = s3SendMock.mock.calls.find(
      ([command]) => command.constructor.name === "CompleteMultipartUploadCommand",
    );
    expect((completeCall?.[0] as { input: { Key?: string } }).input.Key).toBe(OBJECT_PATH);
  });

  test("part number above the row's partCount is a 400", async () => {
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    const response = await completeAction(
      buildArgs(
        completeBody({
          parts: [{ ETag: '"abc"', PartNumber: 99 }],
        }),
      ),
    );
    expect(response.status).toBe(400);
  });

  test("non-ascending parts fail validation", async () => {
    const response = await completeAction(
      buildArgs(
        completeBody({
          parts: [
            { ETag: '"b"', PartNumber: 2 },
            { ETag: '"a"', PartNumber: 1 },
          ],
        }),
      ),
    );
    expect(response.status).toBe(400);
  });

  test("InvalidPart from S3 is a 400 with a clear message", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    s3SendMock.mockRejectedValue(s3Error("InvalidPart"));

    const response = await completeAction(buildArgs(completeBody()));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("part");
  });

  test("NoSuchUpload after a prior success recovers via the composite ETag + HeadObject", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);

    const partEtag = "77b8ab2bd6a9a9d5c1d7e0e4b0b7e45d";
    const composite = EXPECTED_COMPOSITE_ETAG;
    s3SendMock
      .mockRejectedValueOnce(s3Error("NoSuchUpload"))
      .mockResolvedValueOnce({ ETag: `"${composite}"`, VersionId: "recovered-version" });

    const response = await completeAction(
      buildArgs(
        completeBody({
          parts: [
            { ETag: `"${partEtag}"`, PartNumber: 1 },
            { ETag: `"${partEtag}"`, PartNumber: 2 },
          ],
        }),
      ),
    );
    const body = (await response.json()) as { version_id: string };

    expect(response.status).toBe(200);
    expect(body.version_id).toBe("recovered-version");
    expect(vi.mocked(prisma.uploadSession.updateMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: "COMPLETED", versionId: "recovered-version" },
      }),
    );
  });

  test("NoSuchUpload with a mismatching head ETag is a 409", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    s3SendMock
      .mockRejectedValueOnce(s3Error("NoSuchUpload"))
      .mockResolvedValueOnce({ ETag: '"deadbeefdeadbeefdeadbeefdeadbeef-2"', VersionId: "v" });

    const response = await completeAction(buildArgs(completeBody()));
    expect(response.status).toBe(409);
  });
});

describe("POST /api/v1/:org/storage/uploads/abort", () => {
  const abortBody = { upload_id: "upload-1" };

  test("happy abort: S3 abort then row → ABORTED", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
    s3SendMock.mockResolvedValue({});

    const response = await abortAction(buildArgs(abortBody));
    const body = (await response.json()) as { status: string };

    expect(response.status).toBe(200);
    expect(body.status).toBe("aborted");
    expect(s3SendMock.mock.calls[0]?.[0].constructor.name).toBe("AbortMultipartUploadCommand");
    expect(vi.mocked(prisma.uploadSession.updateMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "upload-1", status: "PENDING" },
        data: { status: "ABORTED" },
      }),
    );
  });

  test("abort on a terminal row is a no-op 200 with the row's status", async () => {
    for (const status of ["COMPLETED", "ABORTED", "FAILED"]) {
      vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow({ status }) as never);
      const response = await abortAction(buildArgs(abortBody));
      const body = (await response.json()) as { status: string };
      expect(response.status).toBe(200);
      expect(body.status).toBe(status.toLowerCase());
      expect(s3SendMock).not.toHaveBeenCalled();
      expect(vi.mocked(prisma.uploadSession.updateMany)).not.toHaveBeenCalled();
    }
  });

  test("abort NoSuchUpload from lifecycle still marks the row ABORTED", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
    s3SendMock.mockRejectedValueOnce(s3Error("NoSuchUpload")).mockResolvedValue({});

    const response = await abortAction(buildArgs(abortBody));
    const body = (await response.json()) as { status: string };
    expect(response.status).toBe(200);
    expect(body.status).toBe("aborted");
  });

  test("an unexpected S3 failure on abort is a 502 and the row stays PENDING", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    s3SendMock.mockRejectedValue(s3Error("AccessDenied"));

    const response = await abortAction(buildArgs(abortBody));
    expect(response.status).toBe(502);
    expect(vi.mocked(prisma.uploadSession.updateMany)).not.toHaveBeenCalled();
  });

  test("cross-user abort is a 403", async () => {
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ userId: "someone-else" }) as never,
    );
    const response = await abortAction(buildArgs(abortBody));
    expect(response.status).toBe(403);
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  test("org prefilter: a row in another org is not found", async () => {
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(null);
    const response = await abortAction(buildArgs(abortBody));
    expect(response.status).toBe(404);
    expect(vi.mocked(prisma.uploadSession.findFirst)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "upload-1", organization: ORG }),
      }),
    );
  });

  test("abort addresses the same object key the begin wrote (resolveConnectionPrefix)", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
    s3SendMock.mockResolvedValue({});

    const response = await abortAction(buildArgs(abortBody));
    expect(response.status).toBe(200);

    const abortCall = s3SendMock.mock.calls.find(
      ([command]) => command.constructor.name === "AbortMultipartUploadCommand",
    );
    expect((abortCall?.[0] as { input: { Key?: string } }).input.Key).toBe(OBJECT_PATH);
  });
});

// Ground truth: md5 over the concatenated binary part ETags
// (77b8ab2bd6a9a9d5c1d7e0e4b0b7e45d twice) — hardcoded so an “oracle” cannot
// silently agree with the implementation under test.
const EXPECTED_COMPOSITE_ETAG = "ae0468c1faffee283373834a83ea774f-2";

describe("GET /api/v1/:org/storage/uploads/:uploadId/part-urls", () => {
  beforeEach(() => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(storedRow() as never);
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
  });

  test("mints one presigned URL per requested part number and extends the lease", async () => {
    const response = await partUrlsAction(partUrlsArgs({ from: "2", count: "2" }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      urls: { part_number: number; url: string }[];
    };
    expect(body.urls).toHaveLength(2);
    expect(body.urls.map((entry) => entry.part_number)).toEqual([2, 3]);
    expect(getSignedUrlMock).toHaveBeenCalledTimes(2);
    expect(getSignedUrlMock.mock.calls[0]?.[1]?.input?.PartNumber).toBe(2);
    expect(vi.mocked(prisma.uploadSession.updateMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "upload-1", organization: ORG, status: "PENDING" },
        data: expect.objectContaining({ leaseUntil: expect.any(Date) }),
      }),
    );
  });

  test("rejects a range beyond the upload's part count", async () => {
    const response = await partUrlsAction(partUrlsArgs({ from: "3", count: "2" }));
    expect(response.status).toBe(400);
    expect(getSignedUrlMock).not.toHaveBeenCalled();
  });

  test("rejects an out-of-range page parameters", async () => {
    for (const query of [
      { from: "0", count: "1" },
      { from: "1", count: "0" },
      { from: "1", count: "101" },
    ]) {
      const response = await partUrlsAction(partUrlsArgs(query));
      expect(response.status).toBe(400);
    }
  });

  test("terminal rows, foreign rows, and cross-user rows never mint", async () => {
    vi.mocked(prisma.uploadSession.findFirst)
      .mockResolvedValueOnce(storedRow({ status: "COMPLETED" }) as never)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(storedRow({ userId: "someone-else" }) as never);
    for (const expected of [409, 404, 403]) {
      const response = await partUrlsAction(partUrlsArgs({ from: "1", count: "1" }));
      expect(response.status).toBe(expected);
      expect(getSignedUrlMock).not.toHaveBeenCalled();
    }
  });
});

describe("pending-row lease (concurrent same-path begins)", () => {
  test("a live lease on the PENDING row rejects a second begin with 409", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ leaseUntil: new Date(Date.now() + 5 * 60 * 1000) }) as never,
    );

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toContain("already in progress");
    expect(s3SendMock).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.uploadSession.create)).not.toHaveBeenCalled();
  });

  test("a lapsed lease adopts the row and takes a fresh lease", async () => {
    seedWritableConnection();
    vi.mocked(prisma.uploadSession.findFirst).mockResolvedValue(
      storedRow({ leaseUntil: new Date(Date.now() - 1000) }) as never,
    );
    vi.mocked(prisma.uploadSession.updateMany).mockResolvedValue({ count: 1 } as never);
    s3SendMock.mockResolvedValue({
      Parts: [{ PartNumber: 1, ETag: '"etag-1"' }],
    });

    const response = await beginAction(buildArgs(beginBody()));
    const body = (await response.json()) as { resumable?: boolean };

    expect(response.status).toBe(200);
    expect(body.resumable).toBe(true);
    const leaseCall = vi
      .mocked(prisma.uploadSession.updateMany)
      .mock.calls.find((call) => "leaseUntil" in (call[0]?.data ?? {}));
    expect(leaseCall?.[0]?.data?.leaseUntil).toBeInstanceOf(Date);
  });
});

describe("path validation at the boundary", () => {
  test("resolveConnectionPrefix rejects traversal", () => {
    expect(() => resolveConnectionPrefix("conn", "../escape")).toThrow(ConnectionPrefixError);
  });
});
