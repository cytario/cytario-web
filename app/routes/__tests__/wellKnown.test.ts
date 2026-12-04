import { LoaderFunctionArgs } from "react-router";
import { Mock } from "vitest";

import { loader } from "../wellKnown.route";
import { getWellKnownEndpoints } from "~/.server/auth/wellKnownEndpoints";

vi.mock("~/.server/auth/wellKnownEndpoints", () => ({
  getWellKnownEndpoints: vi.fn(),
}));

const discoveryDocument = {
  issuer: "https://auth.example.com/realms/cytario",
  authorization_endpoint: "https://auth.example.com/realms/cytario/protocol/openid-connect/auth",
  token_endpoint: "https://auth.example.com/realms/cytario/protocol/openid-connect/token",
  revocation_endpoint: "https://auth.example.com/realms/cytario/protocol/openid-connect/revoke",
  end_session_endpoint: "https://auth.example.com/realms/cytario/protocol/openid-connect/logout",
  userinfo_endpoint: "https://auth.example.com/realms/cytario/protocol/openid-connect/userinfo",
  jwks_uri: "https://auth.example.com/realms/cytario/protocol/openid-connect/certs",
};

describe("wellKnown loader (OIDC discovery on the app origin)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("returns the discovery document with the three machine-client fields, no session", async () => {
    (getWellKnownEndpoints as Mock).mockResolvedValue(discoveryDocument);

    // No session mocks at all: the loader must resolve the document without
    // reading the session — an unauthenticated request is the contract.
    const response = await loader({
      request: new Request("http://localhost/.well-known/openid-configuration"),
    } as LoaderFunctionArgs);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    const document = await response.json();
    expect(document.issuer).toBe(discoveryDocument.issuer);
    expect(document.authorization_endpoint).toBe(discoveryDocument.authorization_endpoint);
    expect(document.token_endpoint).toBe(discoveryDocument.token_endpoint);
  });

  test("serves the realm's full discovery document, not a projection", async () => {
    (getWellKnownEndpoints as Mock).mockResolvedValue(discoveryDocument);

    const response = await loader({
      request: new Request("http://localhost/.well-known/openid-configuration"),
    } as LoaderFunctionArgs);

    const document = await response.json();
    expect(document).toEqual(discoveryDocument);
  });

  test("throws 502 when the identity service is unreachable", async () => {
    (getWellKnownEndpoints as Mock).mockRejectedValue(new Error("network unreachable"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      loader({
        request: new Request("http://localhost/.well-known/openid-configuration"),
      } as LoaderFunctionArgs),
    ).rejects.toSatisfy((thrown: unknown) => {
      expect(thrown).toBeInstanceOf(Response);
      const response = thrown as Response;
      expect(response.status).toBe(502);
      // The failure state must not be cached by any intermediary either.
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return true;
    });

    consoleSpy.mockRestore();
  });
});
