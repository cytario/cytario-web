import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  MAX_PART_COUNT,
  PART_SIZE_BYTES,
  UploadPartCountError,
  computeCompositeMultipartEtag,
  planUploadParts,
  presignUploadPartUrl,
  resolveUploadS3Access,
} from "../presignUpload";
import type { AuthContextData } from "~/.server/auth/authMiddleware";

const s3SendMock = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    send = s3SendMock;
    constructor(public readonly config: Record<string, unknown>) {}
  },
  UploadPartCommand: class {
    input: Record<string, unknown>;
    constructor(input: Record<string, unknown>) {
      this.input = input;
    }
  },
  CreateMultipartUploadCommand: class {},
  CompleteMultipartUploadCommand: class {},
  AbortMultipartUploadCommand: class {},
  ListPartsCommand: class {},
  HeadObjectCommand: class {},
}));

const getSignedUrlMock = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: getSignedUrlMock,
}));

function authContextData(): AuthContextData {
  return {
    credentials: {
      "conn-1": {
        AccessKeyId: "AKIA",
        SecretAccessKey: "secret",
        SessionToken: "session-token",
        Expiration: new Date(Date.now() + 3600_000),
      },
    },
    credentialErrors: {},
    connectionProviders: {
      "conn-1": {
        region: "eu-central-1",
        endpoint: null,
        allowsSharing: true,
        accessLevel: "read-write",
        isPublic: false,
        browserUploadSupported: true,
      },
    },
  } as unknown as AuthContextData;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("planUploadParts", () => {
  test("10 MB parts, last part shorter", () => {
    const plan = planUploadParts(PART_SIZE_BYTES * 2 + 1234);
    expect(plan.partCount).toBe(3);
    expect(plan.partSize).toBe(PART_SIZE_BYTES);
    expect(plan.lastPartSize).toBe(1234);
  });

  test("exact multiple of the part size", () => {
    const plan = planUploadParts(PART_SIZE_BYTES * 4);
    expect(plan.partCount).toBe(4);
    expect(plan.lastPartSize).toBe(PART_SIZE_BYTES);
  });

  test("single small file is one part", () => {
    const plan = planUploadParts(1024);
    expect(plan.partCount).toBe(1);
    expect(plan.lastPartSize).toBe(1024);
  });

  test("size above the 10,000-part ceiling rejects", () => {
    expect(() => planUploadParts(PART_SIZE_BYTES * (MAX_PART_COUNT + 1))).toThrow(
      UploadPartCountError,
    );
  });
});

describe("computeCompositeMultipartEtag", () => {
  test("md5 of the concatenated binary part digests with the part-count suffix", () => {
    const etag = computeCompositeMultipartEtag(
      ['"77b8ab2bd6a9a9d5c1d7e0e4b0b7e45d"', '"77b8ab2bd6a9a9d5c1d7e0e4b0b7e45d"'],
      2,
    );
    expect(etag).toBe("ae0468c1faffee283373834a83ea774f-2");
  });

  test("rejects a non-hex part ETag", () => {
    expect(() => computeCompositeMultipartEtag(["not-hex"], 1)).toThrow(/valid hex MD5/);
  });
});

describe("resolveUploadS3Access", () => {
  test("builds the client with the bucket-catalog region and WHEN_REQUIRED checksums", () => {
    const access = resolveUploadS3Access(authContextData(), "conn-1", "mock-bucket");
    if ("credentialError" in access) throw new Error("unexpected credential error");

    expect(access.bucketName).toBe("mock-bucket");
    expect(access.region).toBe("eu-central-1");
    expect(access.s3Client.config.requestChecksumCalculation).toBe("WHEN_REQUIRED");
    expect(access.s3Client.config.responseChecksumValidation).toBe("WHEN_REQUIRED");
    expect(access.s3Client.config.region).toBe("eu-central-1");
    // Always path-style — the presigned URLs must match the CSP connect-src
    // derivation (regional s3.<region>.amazonaws.com origins), never the
    // virtual-host bucket host.
    expect(access.s3Client.config.forcePathStyle).toBe(true);
  });

  test("clamps the presign window to the credential's remaining validity", () => {
    const data = authContextData();
    // Credential expires in 10 minutes: the presign window must shrink to
    // ~9 minutes (60s skew buffer), never the standing 3000s.
    data.credentials["conn-1"]!.Expiration = new Date(Date.now() + 10 * 60_000);
    const access = resolveUploadS3Access(data, "conn-1", "mock-bucket");
    if ("credentialError" in access) throw new Error("unexpected credential error");
    expect(access.maxPresignSeconds).toBeLessThanOrEqual(9 * 60 + 2);
    expect(access.maxPresignSeconds).toBeGreaterThanOrEqual(9 * 60 - 2);

    // A near-expiry credential keeps a floor so a URL is still mintable.
    data.credentials["conn-1"]!.Expiration = new Date(Date.now() + 30_000);
    const floorAccess = resolveUploadS3Access(data, "conn-1", "mock-bucket");
    if ("credentialError" in floorAccess) throw new Error("unexpected credential error");
    expect(floorAccess.maxPresignSeconds).toBe(60);
  });

  test("the standing window applies when the credential outlives it", () => {
    const access = resolveUploadS3Access(authContextData(), "conn-1", "mock-bucket");
    if ("credentialError" in access) throw new Error("unexpected credential error");
    expect(access.maxPresignSeconds).toBe(3000);
  });

  test("non-AWS provider uses the provider endpoint", () => {
    const data = authContextData();
    data.connectionProviders["conn-1"] = {
      region: "us-east-1",
      endpoint: "https://rustfs.internal",
      allowsSharing: false,
      accessLevel: "read-write",
      isPublic: false,
      browserUploadSupported: true,
    };
    const access = resolveUploadS3Access(data, "conn-1", "mock-bucket");
    if ("credentialError" in access) throw new Error("unexpected credential error");

    expect(access.s3Client.config.forcePathStyle).toBe(true);
    expect(access.s3Client.config.endpoint).toBe("https://rustfs.internal");
  });

  test("missing credentials surface the session's credential error", () => {
    const data = authContextData();
    delete data.credentials["conn-1"];
    data.credentialErrors["conn-1"] = "STS denied the mint";
    const access = resolveUploadS3Access(data, "conn-1", "mock-bucket");
    expect(access).toEqual({ credentialError: "STS denied the mint" });
  });

  test("missing credentials with no recorded error get a clear message", () => {
    const data = authContextData();
    delete data.credentials["conn-1"];
    const access = resolveUploadS3Access(data, "conn-1", "mock-bucket");
    expect("credentialError" in access).toBe(true);
  });

  test("a connection with no provider resolution fails closed", () => {
    const data = authContextData();
    delete data.connectionProviders["conn-1"];
    const access = resolveUploadS3Access(data, "conn-1", "mock-bucket");
    expect("credentialError" in access).toBe(true);
  });
});

describe("presignUploadPartUrl", () => {
  test("presigns the UploadPart command with partNumber and uploadId, capped expiry", async () => {
    getSignedUrlMock.mockResolvedValue("https://signed.example/put");

    const client = new (await import("@aws-sdk/client-s3")).S3Client({} as never);
    const url = await presignUploadPartUrl(client, "mock-bucket", "conn/key", "upload-1", 3);

    expect(url).toBe("https://signed.example/put");
    const [signedClient, command, options] = getSignedUrlMock.mock.calls[0];
    expect(signedClient).toBe(client);
    expect(command.input).toEqual({
      Bucket: "mock-bucket",
      Key: "conn/key",
      UploadId: "upload-1",
      PartNumber: 3,
    });
    expect(options.expiresIn).toBeLessThanOrEqual(3000);
  });
});
