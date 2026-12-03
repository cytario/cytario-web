import { act, render, screen, waitFor } from "@testing-library/react";
import { LoaderFunctionArgs } from "react-router";
import { Mock } from "vitest";

import LoginRoute, { loader } from "../login.route";
import { generateOAuthState, validateRedirectTo } from "~/.server/auth/oauthState";
import { getWellKnownEndpoints } from "~/.server/auth/wellKnownEndpoints";

vi.mock("~/.server/auth/oauthState", () => ({
  generateOAuthState: vi.fn(),
  validateRedirectTo: vi.fn((v: string) => v || "/"),
}));

vi.mock("~/.server/auth/wellKnownEndpoints", () => ({
  getWellKnownEndpoints: vi.fn(),
}));

vi.mock("~/utils/rangeCache", () => ({
  clearAllPartitions: vi.fn(async () => undefined),
}));

vi.mock("~/.server/auth/getSession", () => ({
  getSession: vi.fn(),
}));

vi.mock("~/.server/auth/orgPreference.server", () => ({
  getPreferredOrg: vi.fn().mockResolvedValue(null),
}));

vi.mock("~/.server/auth/sessionStorage", () => ({
  sessionStorage: {
    commitSession: vi.fn().mockResolvedValue("session-cookie"),
  },
}));

vi.mock("~/config", async (importOriginal) => ({
  cytarioConfig: {
    ...(await importOriginal<typeof import("~/config")>()).cytarioConfig,
    endpoints: { webapp: "https://app.example.com" },
    auth: {
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      scopes: ["openid", "profile", "email"],
    },
  },
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    // @ts-expect-error -- importOriginal returns unknown; spread is safe here
    ...actual,
    redirect: vi.fn(
      (url, init) =>
        new Response(null, { status: 302, headers: { Location: url, ...init?.headers } }),
    ),
  };
});

const { getSession } = await import("~/.server/auth/getSession");
const { redirect } = await import("react-router");

/**
 * Tests for OAuth 2.0 Authorization Code Flow login with PKCE
 */
describe("login loader (OAuth Authorization Code Flow with PKCE)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("redirects authenticated users to their last org", async () => {
    const mockSession = {
      get: vi.fn((key) =>
        key === "user"
          ? {
              sub: "123",
              email: "test@example.com",
              organizations: { org1: { groups: [], attributes: {} } },
            }
          : null,
      ),
    };

    (getSession as Mock).mockResolvedValue(mockSession);

    const request = new Request("http://localhost/login");
    await loader({ request } as LoaderFunctionArgs);

    expect(redirect).toHaveBeenCalledWith("/org1");
  });

  test("redirects to Keycloak with PKCE and nonce params", async () => {
    const mockSession = {
      get: vi.fn(() => null),
      set: vi.fn(),
    };

    (getSession as Mock).mockResolvedValue(mockSession);
    (generateOAuthState as Mock).mockResolvedValue({
      state: "random-state-123",
      codeChallenge: "test-challenge",
      nonce: "test-nonce",
    });
    (getWellKnownEndpoints as Mock).mockResolvedValue({
      authorization_endpoint: "https://keycloak.example.com/auth",
    });

    const request = new Request("http://localhost/login");
    const result = await loader({ request } as LoaderFunctionArgs);

    expect(generateOAuthState).toHaveBeenCalled();

    // No user is signed in: the route renders (the client clears the cached
    // image bytes of previous sessions before redirecting), it does not
    // server-redirect past the browser.
    const payload = (await (result as Response).json()) as { authUrl: string };
    expect(payload.authUrl).toContain("https://keycloak.example.com/auth");
    expect(payload.authUrl).toContain("response_type=code");
    expect(payload.authUrl).toContain("state=random-state-123");
    expect(payload.authUrl).toContain("code_challenge=test-challenge");
    expect(payload.authUrl).toContain("code_challenge_method=S256");
    expect(payload.authUrl).toContain("nonce=test-nonce");
    expect(payload.authUrl).toContain(
      "redirect_uri=" + encodeURIComponent("https://app.example.com/auth/callback"),
    );
  });

  test("uses static WEB_HOST for redirect_uri, not the request URL", async () => {
    const mockSession = {
      get: vi.fn(() => null),
      set: vi.fn(),
    };

    (getSession as Mock).mockResolvedValue(mockSession);
    (generateOAuthState as Mock).mockResolvedValue({
      state: "state-proxy",
      codeChallenge: "challenge",
      nonce: "nonce",
    });
    (getWellKnownEndpoints as Mock).mockResolvedValue({
      authorization_endpoint: "https://keycloak.example.com/auth",
    });

    // Simulate request arriving via reverse proxy with plain HTTP
    // (TLS terminated at Traefik, so internal request uses http://)
    const request = new Request("http://internal-host:3000/login");
    const result = await loader({ request } as LoaderFunctionArgs);

    // redirect_uri must use the configured WEB_HOST (https://app.example.com),
    // NOT the internal request origin (http://internal-host:3000)
    const payload = (await (result as Response).json()) as { authUrl: string };
    expect(payload.authUrl).toContain(
      "redirect_uri=" + encodeURIComponent("https://app.example.com/auth/callback"),
    );
    expect(payload.authUrl).not.toContain("internal-host");
  });

  test("calls validateRedirectTo on redirect param", async () => {
    const mockSession = {
      get: vi.fn(() => null),
      set: vi.fn(),
    };

    (getSession as Mock).mockResolvedValue(mockSession);
    (generateOAuthState as Mock).mockResolvedValue({
      state: "state-456",
      codeChallenge: "challenge",
      nonce: "nonce",
    });
    (getWellKnownEndpoints as Mock).mockResolvedValue({
      authorization_endpoint: "https://keycloak.example.com/auth",
    });

    const request = new Request("http://localhost/login?redirect=/profile");
    await loader({ request } as LoaderFunctionArgs);

    expect(validateRedirectTo).toHaveBeenCalledWith("/profile");
  });

  test("throws 502 response when auth service is unreachable", async () => {
    const mockSession = {
      get: vi.fn(() => null),
      set: vi.fn(),
    };

    (getSession as Mock).mockResolvedValue(mockSession);
    (generateOAuthState as Mock).mockRejectedValue(new Error("Redis connection failed"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const request = new Request("http://localhost/login");

    await expect(loader({ request } as LoaderFunctionArgs)).rejects.toSatisfy((thrown: unknown) => {
      expect(thrown).toBeInstanceOf(Response);
      const response = thrown as Response;
      expect(response.status).toBe(502);
      return true;
    });

    consoleSpy.mockRestore();
  });
});

describe("LoginRoute component — cache clear", () => {
  function mockLoaderSession() {
    (getSession as Mock).mockResolvedValue({ get: vi.fn(() => null), set: vi.fn() });
    (generateOAuthState as Mock).mockResolvedValue({
      state: "s",
      codeChallenge: "c",
      nonce: "n",
    });
    (getWellKnownEndpoints as Mock).mockResolvedValue({
      authorization_endpoint: "https://keycloak.example.com/auth",
    });
  }

  test("clears every image-cache partition, then navigates to the auth URL", async () => {
    mockLoaderSession();
    const { clearAllPartitions } = await import("~/utils/rangeCache");
    vi.mocked(clearAllPartitions).mockClear();
    const assign = vi.fn();
    window.location.assign = assign as unknown as typeof window.location.assign;

    try {
      render(<LoginRoute loaderData={{ authUrl: "https://keycloak.example.com/auth" }} />);

      await waitFor(() => {
        expect(clearAllPartitions).toHaveBeenCalledTimes(1);
        expect(assign).toHaveBeenCalledWith("https://keycloak.example.com/auth");
      });
      expect(screen.getByRole("status")).toBeInTheDocument();
    } finally {
      vi.restoreAllMocks();
    }
  });

  test("shows a visible fallback link when navigation is wedged", async () => {
    mockLoaderSession();
    const assign = vi.fn();
    window.location.assign = assign as unknown as typeof window.location.assign;
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      render(<LoginRoute loaderData={{ authUrl: "https://keycloak.example.com/auth" }} />);

      // Immediately rendered but screen-reader-only until the timeout.
      const link = screen.getByTestId("login-fallback-link");
      expect(link).toHaveAttribute("href", "https://keycloak.example.com/auth");
      expect(link.className).toContain("sr-only");

      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByTestId("login-fallback-link").className).not.toContain("sr-only");
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  test("still navigates when the clear fails", async () => {
    mockLoaderSession();
    const { clearAllPartitions } = await import("~/utils/rangeCache");
    vi.mocked(clearAllPartitions).mockRejectedValueOnce(new Error("quota"));
    const assign = vi.fn();
    window.location.assign = assign as unknown as typeof window.location.assign;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      render(<LoginRoute loaderData={{ authUrl: "https://keycloak.example.com/auth" }} />);

      await waitFor(() => {
        expect(assign).toHaveBeenCalledWith("https://keycloak.example.com/auth");
      });
    } finally {
      warn.mockRestore();
      vi.restoreAllMocks();
    }
  });
});
