import { createBatchSignedFetch, resolveComputeRole } from "../computeRole";
import type { ProviderCatalog } from "~/utils/providerCatalog.schema";

vi.mock("~/config", async (importOriginal) => ({
  cytarioConfig: {
    ...(await importOriginal<typeof import("~/config")>()).cytarioConfig,
    endpoints: { webapp: "https://app.cytar.io", portal: "https://admin.cytar.io" },
  },
}));

const computeCatalog = (entitled: boolean): ProviderCatalog =>
  ({
    providerConnections: [
      {
        id: "pc-1",
        name: "Prod",
        providerType: "aws",
        endpoint: null,
        region: "eu-central-1",
        status: "connected",
        isPublic: false,
        entitled,
      },
    ],
    providerRoles: [],
    computeProviders: [
      {
        id: "cp-1",
        providerConnectionId: "pc-1",
        displayName: "GPU Cluster",
        region: "eu-central-1",
        type: "AWS_BATCH",
        typeSpecific: {
          jobQueueArn: "arn:aws:batch:eu-central-1:123456789012:job-queue/gpu-queue",
          jobRoleArn: "arn:aws:iam::123456789012:role/cytario/compute/job-role",
          executionRoleArn: "arn:aws:iam::123456789012:role/cytario/compute/exec-role",
          imagePullSecretRef: null,
          logGroupName: "/aws/batch/cytario-compute/cp-1",
          defaultResources: null,
        },
        status: "connected",
        allowedGroups: [],
      },
    ],
    computeRoles: [
      {
        id: "cr-1",
        computeProviderId: "cp-1",
        roleArn: "arn:aws:iam::123456789012:role/cytario/compute/submit-role",
        name: "Submitter",
        description: null,
        allowedScopes: [],
      },
    ],
    appCatalogs: [],
  }) as ProviderCatalog;

/** The catalog minus its backing provider-connection row. */
const catalogWithoutBackingRow = (): ProviderCatalog =>
  ({
    ...computeCatalog(true),
    providerConnections: [],
  }) as ProviderCatalog;

describe("resolveComputeRole", () => {
  test("refuses the mint when the backing provider connection is not entitled", async () => {
    const error = await Promise.resolve()
      .then(() => resolveComputeRole(computeCatalog(false), undefined, "org1"))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Response);
    const response = error as Response;
    expect(response.status).toBe(402);
    const body = JSON.parse(await response.text());
    expect(body).toEqual({
      error: expect.stringContaining("free plan"),
      resolveUrl: "https://admin.cytar.io/billing?org=org1",
      resolveLabel: "Upgrade plan",
    });
  });

  test("resolves the role when the backing provider connection is entitled", () => {
    const { computeProvider, computeRole } = resolveComputeRole(
      computeCatalog(true),
      undefined,
      "org1",
    );
    expect(computeProvider.id).toBe("cp-1");
    expect(computeRole.id).toBe("cr-1");
  });

  test("refuses the mint for a named provider whose backing connection is not entitled", async () => {
    const error = await Promise.resolve()
      .then(() => resolveComputeRole(computeCatalog(false), "cp-1", "org1"))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(402);
  });

  test("refuses the mint (fail closed, 402) when the backing provider row is missing", async () => {
    const error = await Promise.resolve()
      .then(() => resolveComputeRole(catalogWithoutBackingRow(), "cp-1", "org1"))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Response);
    const response = error as Response;
    expect(response.status).toBe(402);
    const body = JSON.parse(await response.text());
    expect(body).toMatchObject({ error: expect.stringContaining("free plan") });
  });

  test("a reconcile-purpose mint resolves for a non-entitled org — housekeeping needs it", () => {
    const { computeProvider, computeRole } = resolveComputeRole(
      computeCatalog(false),
      undefined,
      "org1",
      "reconcile",
    );
    expect(computeProvider.id).toBe("cp-1");
    expect(computeRole.id).toBe("cr-1");
  });

  test("a reconcile-purpose mint for a missing backing row throws the typed unavailable error", () => {
    expect(() =>
      resolveComputeRole(catalogWithoutBackingRow(), "cp-1", "org1", "reconcile"),
    ).toThrow(/No compute role available to mint/);
  });
});

const CREDENTIALS = {
  AccessKeyId: "AKIATESTCOMPUTE000001",
  SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYTESTKEYCOMPUTE",
  SessionToken: "TESTSESSIONTOKENcomputeRole000012345678",
};

interface CapturedRequest {
  url: string;
  init: RequestInit;
}

describe("createBatchSignedFetch", () => {
  let captured: CapturedRequest[];
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    captured = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ url: String(input), init: init ?? {} });
      return Promise.resolve(new Response(null, { status: 200 }));
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const authorizationOf = (request: CapturedRequest): string => {
    const headers = new Headers(request.init.headers);
    const authorization = headers.get("authorization");
    expect(authorization).toBeTruthy();
    return authorization as string;
  };

  test("signs CloudWatch Logs endpoints with the logs service scope", async () => {
    const signedFetch = createBatchSignedFetch(CREDENTIALS, "eu-central-1");

    await signedFetch("https://logs.eu-central-1.amazonaws.com", {
      method: "POST",
      headers: { "content-type": "application/x-amz-json-1.1" },
      body: "{}",
    });

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe("https://logs.eu-central-1.amazonaws.com");
    expect(authorizationOf(captured[0])).toMatch(
      /Credential=[^/]+\/\d{8}\/eu-central-1\/logs\/aws4_request/,
    );
  });

  test("signs Batch endpoints with the batch service scope", async () => {
    const signedFetch = createBatchSignedFetch(CREDENTIALS, "eu-central-1");

    await signedFetch("https://batch.eu-central-1.amazonaws.com", {
      method: "POST",
      headers: { "content-type": "application/x-amz-json-1.1" },
      body: "{}",
    });

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe("https://batch.eu-central-1.amazonaws.com");
    expect(authorizationOf(captured[0])).toMatch(
      /Credential=[^/]+\/\d{8}\/eu-central-1\/batch\/aws4_request/,
    );
  });

  test("includes host in the signed headers set", async () => {
    const signedFetch = createBatchSignedFetch(CREDENTIALS, "eu-central-1");

    await signedFetch("https://logs.eu-central-1.amazonaws.com");

    expect(captured).toHaveLength(1);
    const headers = new Headers(captured[0].init.headers);
    expect(headers.get("host")).toBe("logs.eu-central-1.amazonaws.com");
  });
});
