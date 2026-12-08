import { LoaderFunctionArgs } from "react-router";

import { loader } from "../callback.route";
import { exchangeAuthCode } from "~/.server/auth/exchangeAuthCode";
import { profileFromAccessToken } from "~/.server/auth/getUserInfo";
import { validateOAuthState } from "~/.server/auth/oauthState";
import { getPreferredOrg, setPreferredOrg } from "~/.server/auth/orgPreference.server";
import { applyPendingGroupAssignments } from "~/.server/auth/pendingGroupAssignments";
import { sessionStorage } from "~/.server/auth/sessionStorage";
import { verifyIdToken } from "~/.server/auth/verifyIdToken";
import mock from "~/utils/__tests__/__mocks__";

vi.mock("~/.server/auth/exchangeAuthCode", () => ({
  exchangeAuthCode: vi.fn(),
}));

// happy-dom strips the `cookie` header from Requests — mock the seam.
const { readActiveOrgHint } = vi.hoisted(() => ({
  readActiveOrgHint: vi.fn(),
}));

vi.mock("~/.server/auth/activeOrgHint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/.server/auth/activeOrgHint")>();
  return { ...actual, readActiveOrgHint };
});

vi.mock("~/.server/auth/getUserInfo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/.server/auth/getUserInfo")>();
  return { ...actual, profileFromAccessToken: vi.fn() };
});

vi.mock("~/.server/auth/orgPreference.server", () => ({
  getPreferredOrg: vi.fn(),
  setPreferredOrg: vi.fn(),
}));

vi.mock("~/.server/auth/oauthState", () => ({
  validateOAuthState: vi.fn(),
  validateRedirectTo: vi.fn((v?: string) => v || "/"),
}));

vi.mock("~/.server/auth/getSession", () => ({
  getSession: vi.fn(),
}));

vi.mock("~/.server/auth/sessionStorage", () => ({
  sessionStorage: {
    commitSession: vi.fn().mockResolvedValue("session-cookie"),
  },
}));

vi.mock("~/.server/auth/verifyIdToken", () => ({
  verifyIdToken: vi.fn(),
}));

vi.mock("~/.server/auth/pendingGroupAssignments", () => ({
  applyPendingGroupAssignments: vi.fn().mockResolvedValue(false),
}));

vi.mock("~/config", async (importOriginal) => ({
  cytarioConfig: {
    ...(await importOriginal<typeof import("~/config")>()).cytarioConfig,
    endpoints: { webapp: "https://app.example.com" },
    auth: { clientId: "test-client" },
  },
}));

const { getSession } = await import("~/.server/auth/getSession");

describe("callback loader", () => {
  const mockUser = mock.user();
  const mockStateData = {
    state: "valid-state",
    redirectTo: "/dashboard",
    createdAt: Date.now(),
    codeVerifier: "test-code-verifier",
    nonce: "test-nonce-abc",
  };

  let mockSession: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSession = { get: vi.fn(), set: vi.fn() };
    vi.mocked(getSession).mockResolvedValue(mockSession as never);
    vi.mocked(validateOAuthState).mockResolvedValue(mockStateData);
    vi.mocked(exchangeAuthCode).mockResolvedValue(mock.tokenReponse());
    vi.mocked(verifyIdToken).mockResolvedValue({ nonce: "test-nonce-abc", sub: "user-123" });
    vi.mocked(profileFromAccessToken).mockReturnValue(mockUser);
    vi.mocked(getPreferredOrg).mockResolvedValue(null);
    vi.mocked(setPreferredOrg).mockResolvedValue(undefined);
    vi.mocked(readActiveOrgHint).mockResolvedValue(undefined);
    vi.mocked(applyPendingGroupAssignments).mockResolvedValue(false);
  });

  test("a preference the token still carries drives the landing redirect", async () => {
    vi.mocked(getPreferredOrg).mockResolvedValue("org1");
    vi.mocked(validateOAuthState).mockResolvedValue({ ...mockStateData, redirectTo: undefined });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(getPreferredOrg).toHaveBeenCalledWith("user-123");
    expect(response.headers.get("Location")).toBe("/org1");
  });

  test("without a preference the first alias drives the landing redirect", async () => {
    vi.mocked(validateOAuthState).mockResolvedValue({ ...mockStateData, redirectTo: undefined });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(getPreferredOrg).toHaveBeenCalledWith("user-123");
    expect(response.headers.get("Location")).toBe("/org1");
  });

  test("the login stores no org on the session and writes no preference", async () => {
    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    await loader({ request } as LoaderFunctionArgs);

    expect(mockSession.set).not.toHaveBeenCalledWith("activeOrganization", expect.anything());
    expect(setPreferredOrg).not.toHaveBeenCalled();
  });

  test("a state carrying a return path redirects there untouched", async () => {
    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(response.headers.get("Location")).toBe("/dashboard");
  });

  test("a bare / lands in the cross-app hint's org when the token carries it", async () => {
    // The portal last left the user in org2; the token carries both orgs.
    vi.mocked(profileFromAccessToken).mockReturnValue(
      mock.user({
        organizations: {
          org1: { groups: ["lab"], attributes: {} },
          org2: { groups: ["research"], attributes: {} },
        },
      }),
    );
    vi.mocked(readActiveOrgHint).mockResolvedValue("org2");
    vi.mocked(validateOAuthState).mockResolvedValue({
      ...mockStateData,
      redirectTo: "/",
    });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(response.headers.get("Location")).toBe("/org2");
  });

  test("a hint naming an org the token does not carry is ignored for the landing default", async () => {
    vi.mocked(readActiveOrgHint).mockResolvedValue("foreign");
    vi.mocked(getPreferredOrg).mockResolvedValue("org1");
    vi.mocked(validateOAuthState).mockResolvedValue({
      ...mockStateData,
      redirectTo: "/",
    });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(response.headers.get("Location")).toBe("/org1");
  });

  test("an org-path return_to wins over a persisted preference for a different org", async () => {
    // An org-qualified target outranks the default-org resolution; only a
    // bare / is expanded.
    vi.mocked(getPreferredOrg).mockResolvedValue("org1");
    vi.mocked(validateOAuthState).mockResolvedValue({
      ...mockStateData,
      redirectTo: "/org2/",
    });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(response.headers.get("Location")).toBe("/org2/");
  });

  test("only a bare / is rewritten to the default org; other paths pass through", async () => {
    vi.mocked(getPreferredOrg).mockResolvedValue("org1");
    vi.mocked(validateOAuthState).mockResolvedValue({
      ...mockStateData,
      redirectTo: "/org1/settings",
    });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(response.headers.get("Location")).toBe("/org1/settings");
  });

  test("a zero-org session redirects to the bare root (onboarding funnel)", async () => {
    vi.mocked(profileFromAccessToken).mockReturnValue(mock.user({ organizations: {} }));
    vi.mocked(validateOAuthState).mockResolvedValue({ ...mockStateData, redirectTo: undefined });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = (await loader({ request } as LoaderFunctionArgs)) as Response;

    expect(response.headers.get("Location")).toBe("/");
    expect(setPreferredOrg).not.toHaveBeenCalled();
  });

  test("successful authentication creates session and redirects", async () => {
    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect(exchangeAuthCode).toHaveBeenCalledWith(
      "auth-code",
      "https://app.example.com/auth/callback",
      "test-code-verifier",
    );
    // The mappers re-ran for this token — the marker tells the browser the
    // session's claims may have changed out-of-band (sibling-tab refresh).
    expect(mockSession.set).toHaveBeenCalledWith("claimsReminted", true);
  });

  test("redirects to login with flash on missing code/state", async () => {
    const request = new Request("http://localhost/auth/callback");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect(mockSession.set).toHaveBeenCalledWith("notification", {
      status: "error",
      message: "Authentication failed. Missing required parameters.",
    });
  });

  test("redirects to login with flash on invalid state", async () => {
    vi.mocked(validateOAuthState).mockResolvedValue(null);

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=invalid");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect(mockSession.set).toHaveBeenCalledWith("notification", {
      status: "error",
      message: "Authentication session expired. Please try again.",
    });
  });

  test("redirects to login when state is missing codeVerifier", async () => {
    vi.mocked(validateOAuthState).mockResolvedValue({
      ...mockStateData,
      codeVerifier: "",
    });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect(mockSession.set).toHaveBeenCalledWith("notification", {
      status: "error",
      message: "Authentication session invalid. Please try again.",
    });
  });

  test("redirects to login when state is missing nonce", async () => {
    vi.mocked(validateOAuthState).mockResolvedValue({
      ...mockStateData,
      nonce: "",
    });

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
  });

  test("redirects to login when ID token signature verification fails", async () => {
    vi.mocked(verifyIdToken).mockResolvedValue(null);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect(mockSession.set).toHaveBeenCalledWith("notification", {
      status: "error",
      message: "Authentication failed. Please try again.",
    });
    consoleSpy.mockRestore();
  });

  test("redirects to login on nonce mismatch", async () => {
    vi.mocked(verifyIdToken).mockResolvedValue({ nonce: "wrong-nonce", sub: "user-123" });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect(mockSession.set).toHaveBeenCalledWith("notification", {
      status: "error",
      message: "Authentication failed. Please try again.",
    });
    consoleSpy.mockRestore();
  });

  test("handles authorization server errors with flash notification", async () => {
    const request = new Request(
      "http://localhost/auth/callback?error=access_denied&error_description=User+denied+access",
    );

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect(mockSession.set).toHaveBeenCalledWith("notification", {
      status: "error",
      message: "User denied access",
    });
  });

  test("falls back to interactive login on silent re-auth login_required", async () => {
    const consoleSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const request = new Request(
      "http://localhost/auth/callback?error=login_required&state=valid-state",
    );

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    // Return path recovered from the one-shot state, no error notification.
    expect((response as Response).headers.get("Location")).toBe(
      `/login?redirect=${encodeURIComponent("/dashboard")}`,
    );
    expect(mockSession.set).not.toHaveBeenCalledWith("notification", expect.anything());
    consoleSpy.mockRestore();
  });

  test("catches errors and shows generic message", async () => {
    vi.mocked(exchangeAuthCode).mockRejectedValue(new Error("Token exchange failed: 400"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect(mockSession.set).toHaveBeenCalledWith("notification", {
      status: "error",
      message: "Authentication failed. Please try again.",
    });
    consoleSpy.mockRestore();
  });

  test("uses static WEB_HOST for redirect_uri, not the request URL", async () => {
    // Simulate request arriving via reverse proxy with plain HTTP
    // (TLS terminated at Traefik, so internal request uses http://)
    const request = new Request(
      "http://internal-host:3000/auth/callback?code=auth-code&state=valid-state",
    );

    await loader({ request } as LoaderFunctionArgs);

    // exchangeAuthCode must receive the configured WEB_HOST origin,
    // NOT the internal request origin
    expect(exchangeAuthCode).toHaveBeenCalledWith(
      "auth-code",
      "https://app.example.com/auth/callback",
      "test-code-verifier",
    );
  });

  test("includes Set-Cookie header on all responses", async () => {
    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    await loader({ request } as LoaderFunctionArgs);

    expect(sessionStorage.commitSession).toHaveBeenCalled();
  });

  test("redirects through /auth/refresh when pending group assignments were applied", async () => {
    vi.mocked(applyPendingGroupAssignments).mockResolvedValue(true);

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("location")).toBe(
      "/auth/refresh?return_to=%2Fdashboard",
    );
    expect(applyPendingGroupAssignments).toHaveBeenCalledWith(
      mockUser,
      Object.keys(mockUser.organizations),
    );
  });

  test("redirects directly to the target when applying pending assignments throws", async () => {
    vi.mocked(applyPendingGroupAssignments).mockRejectedValue(new Error("db down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).headers.get("location")).toBe("/dashboard");
    error.mockRestore();
  });

  test("redirects directly to the target when no assignments were applied", async () => {
    vi.mocked(applyPendingGroupAssignments).mockResolvedValue(false);

    const request = new Request("http://localhost/auth/callback?code=auth-code&state=valid-state");

    const response = await loader({ request } as LoaderFunctionArgs);

    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("location")).toBe("/dashboard");
  });
});
