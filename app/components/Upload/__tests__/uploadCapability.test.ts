import { describe, expect, test } from "vitest";

import { canOfferBrowserUpload } from "../uploadCapability";
import type { Connection } from "~/utils/connectionsStore/useConnectionsStore";

const connection = (provider: Partial<Connection["provider"]>): Connection =>
  ({
    connectionConfig: {
      id: "conn-1",
      name: "aws-mock-bucket",
    },
    credentials: {} as Connection["credentials"],
    provider: {
      region: "eu-central-1",
      endpoint: null,
      allowsSharing: false,
      isPublic: false,
      browserUploadSupported: true,
      accessLevel: "read-write",
      ...provider,
    },
    status: "connected",
  }) as unknown as Connection;

describe("canOfferBrowserUpload", () => {
  test("allows a read-write or admin grant on a private connection", () => {
    expect(canOfferBrowserUpload(connection({ accessLevel: "read-write" })).allowed).toBe(true);
    expect(canOfferBrowserUpload(connection({ accessLevel: "admin" })).allowed).toBe(true);
  });

  test("denies read-only and annotate grants with a naming reason", () => {
    expect(canOfferBrowserUpload(connection({ accessLevel: "read-only" }))).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("read-only"),
    });
    expect(canOfferBrowserUpload(connection({ accessLevel: "annotate" })).allowed).toBe(false);
  });

  test("denies public connections", () => {
    expect(canOfferBrowserUpload(connection({ isPublic: true })).allowed).toBe(false);
  });

  test("denies providers without browser upload support with the spec reason", () => {
    expect(canOfferBrowserUpload(connection({ browserUploadSupported: false }))).toMatchObject({
      allowed: false,
      reason: "The provider's storage does not support browser upload.",
    });
  });

  test("fails closed when the provider or the capability field is absent", () => {
    expect(
      canOfferBrowserUpload(
        connection({ browserUploadSupported: undefined }) as unknown as Connection,
      ),
    ).toMatchObject({
      allowed: false,
      reason: "The provider's storage does not support browser upload.",
    });
  });

  test("fails closed while the store has not hydrated the connection", () => {
    expect(canOfferBrowserUpload(undefined)).toEqual({ allowed: false });
    expect(
      canOfferBrowserUpload(
        connection({
          accessLevel: undefined,
          browserUploadSupported: undefined,
        }) as unknown as Connection,
      ),
    ).toMatchObject({ allowed: false });
  });
});
