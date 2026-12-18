import { describe, expect, test, vi } from "vitest";

import { resolveResourceId } from "../../connectionsStore/selectors";
import { listObjectsClient } from "../../listObjects/listObjectsClient";
import { SidecarRepository } from "../sidecarRepository";

vi.mock("../../listObjects/listObjectsClient", () => ({
  listObjectsClient: vi.fn(),
}));

vi.mock("../../connectionsStore/selectors", () => ({
  resolveResourceId: vi.fn(),
  liveCredentials: vi.fn(() => () => ({ AccessKeyId: "key", SecretAccessKey: "secret" })),
}));

const listObjectsClientMock = vi.mocked(listObjectsClient);
const resolveResourceIdMock = vi.mocked(resolveResourceId);

const resourceId = "my-conn/data/slide.ome.tif";

function mockResolvedResource() {
  resolveResourceIdMock.mockReturnValue({
    connectionId: "my-conn",
    pathName: "data/slide.ome.tif",
    connectionConfig: { bucketName: "test-bucket" },
    credentials: { AccessKeyId: "key", SecretAccessKey: "secret" },
    region: "eu-central-1",
    endpoint: null,
    s3Uri: "s3://test-bucket/data/slide.ome.tif",
    httpsUrl: "https://s3.eu-central-1.amazonaws.com/test-bucket/data/slide.ome.tif",
  } as never);
}

function mockKeys(...keys: string[]) {
  listObjectsClientMock.mockResolvedValue({
    contents: keys.map((Key) => ({ Key })),
    commonPrefixes: [],
    isCapped: false,
  });
}

function signedFetchFor(contents: Record<string, unknown>) {
  return vi.fn((url: string) => {
    for (const [key, value] of Object.entries(contents)) {
      if (url.includes(key)) return Promise.resolve(new Response(JSON.stringify(value)));
    }
    return Promise.reject(new Error(`unexpected url: ${url}`));
  });
}

describe("SidecarRepository.readAll", () => {
  test("lists the settings prefix and reads each sidecar through the signed fetch", async () => {
    mockResolvedResource();
    mockKeys("data/settings.user-a.json", "data/settings.user-b.json");
    const signedFetch = signedFetchFor({
      "settings.user-a.json": { views: [] },
      "settings.user-b.json": { views: [{ id: "v1" }] },
    });

    const result = await SidecarRepository.readAll(resourceId, "settings", signedFetch);

    expect(result).toEqual({ "user-a": { views: [] }, "user-b": { views: [{ id: "v1" }] } });
    expect(listObjectsClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ bucketName: "test-bucket", region: "eu-central-1" }),
      expect.anything(),
      expect.objectContaining({ prefix: "data/settings.", recursive: true }),
    );
    expect(signedFetch).toHaveBeenCalledWith(
      "https://s3.eu-central-1.amazonaws.com/test-bucket/data/settings.user-a.json",
    );
    expect(signedFetch).toHaveBeenCalledWith(
      "https://s3.eu-central-1.amazonaws.com/test-bucket/data/settings.user-b.json",
    );
    expect(signedFetch).toHaveBeenCalledTimes(2);
  });

  test("lists the annotations prefix from the image key", async () => {
    mockResolvedResource();
    mockKeys("data/slide.annotations.set-a.json");
    const signedFetch = signedFetchFor({ "slide.annotations.set-a.json": { features: [] } });

    await SidecarRepository.readAll(resourceId, "annotations", signedFetch);

    expect(listObjectsClientMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ prefix: "data/slide.annotations." }),
    );
  });

  test("skips a file whose signed fetch fails and still loads the others", async () => {
    mockResolvedResource();
    mockKeys("data/settings.user-bad.json", "data/settings.user-good.json");
    const goodDocument = { views: [{ id: "good" }] };
    const signedFetch = vi.fn((url: string) => {
      if (url.includes("settings.user-bad.json")) {
        return Promise.reject(new Error("network failure"));
      }
      return Promise.resolve(new Response(JSON.stringify(goodDocument)));
    });

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await SidecarRepository.readAll(resourceId, "settings", signedFetch);

      expect(result).toEqual({ "user-good": goodDocument });
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("settings.user-bad.json"),
        expect.anything(),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  test("skips a file whose body is not parseable JSON", async () => {
    mockResolvedResource();
    mockKeys("data/slide.annotations.set-bad.json", "data/slide.annotations.set-good.json");
    const signedFetch = vi.fn((url: string) =>
      Promise.resolve(
        new Response(
          url.includes("set-bad") ? "{not json" : JSON.stringify({ features: ["good"] }),
        ),
      ),
    );

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await SidecarRepository.readAll(resourceId, "annotations", signedFetch);

      expect(result).toEqual({ "set-good": { features: ["good"] } });
    } finally {
      consoleError.mockRestore();
    }
  });

  test("skips a listed key whose owner cannot be parsed", async () => {
    mockResolvedResource();
    mockKeys("data/not-a-sidecar.json", "data/slide.annotations.set-a.json");
    const signedFetch = signedFetchFor({ "slide.annotations.set-a.json": { features: ["a"] } });

    const result = await SidecarRepository.readAll(resourceId, "annotations", signedFetch);

    expect(result).toEqual({ "set-a": { features: ["a"] } });
    expect(signedFetch).toHaveBeenCalledTimes(1);
  });

  test("returns {} without any content reads when the listing is empty", async () => {
    mockResolvedResource();
    mockKeys();
    const signedFetch = vi.fn();

    const result = await SidecarRepository.readAll(resourceId, "settings", signedFetch);

    expect(result).toEqual({});
    expect(signedFetch).not.toHaveBeenCalled();
  });

  test("skips a sidecar whose response is not ok", async () => {
    mockResolvedResource();
    mockKeys("data/settings.user-a.json");
    const signedFetch = vi.fn(() => Promise.resolve(new Response("denied", { status: 403 })));

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await SidecarRepository.readAll(resourceId, "settings", signedFetch);

      expect(result).toEqual({});
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("SidecarRepository.write", () => {
  test("PUTs the JSON document to the owner's sidecar URL", async () => {
    mockResolvedResource();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    try {
      await new SidecarRepository(resourceId, "set-a").write("annotations", {
        type: "FeatureCollection",
        features: [],
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/test-bucket/data/slide.annotations.set-a.json");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual({
        type: "FeatureCollection",
        features: [],
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("throws when the PUT is rejected", async () => {
    mockResolvedResource();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("denied", { status: 403 }));
    try {
      await expect(
        new SidecarRepository(resourceId, "user-a").write("settings", { views: [] }),
      ).rejects.toThrow(/HTTP 403/);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
