import { Description } from "@cytario/design";
import { useEffect, useState } from "react";
import { LoaderFunctionArgs, redirect, MetaFunction } from "react-router";

import { pickDefaultOrganization, readActiveOrgHint } from "~/.server/auth/activeOrgHint";
import { getSession } from "~/.server/auth/getSession";
import { generateOAuthState, validateRedirectTo } from "~/.server/auth/oauthState";
import { getPreferredOrg } from "~/.server/auth/orgPreference.server";
import { getWellKnownEndpoints } from "~/.server/auth/wellKnownEndpoints";
import { createLabel } from "~/.server/logging";
import { cytarioConfig } from "~/config";
import { orgPath } from "~/utils/orgPath";

export const meta: MetaFunction = () => {
  return [
    { title: "Cytario | Login" },
    {
      name: "description",
      content: "Log in to Cytario to access your secure workspace and manage your data.",
    },
  ];
};

const label = createLabel("login", "blue");

export const loader = async ({ request }: LoaderFunctionArgs) => {
  console.info(`${label} Login initiated`);

  const session = await getSession(request);
  const user = session.get("user");

  if (user) {
    console.info(`${label} User already authenticated, redirecting`);
    // The org they were in last: the cross-app hint, else the persisted
    // preference — the un-prefixed root would only redirect once more.
    const hintedOrg = await readActiveOrgHint(request.headers.get("cookie"));
    // A valid hint skips the preference read.
    const organization =
      hintedOrg !== undefined && hintedOrg in user.organizations
        ? hintedOrg
        : pickDefaultOrganization(
            user.organizations,
            hintedOrg,
            await getPreferredOrg(user.sub).catch(() => null),
          );
    if (!organization) return redirect("/onboarding");
    return redirect(orgPath(organization, "/"));
  }

  try {
    const url = new URL(request.url);
    const redirectTo = url.searchParams.get("redirect");

    const safeRedirectTo = validateRedirectTo(redirectTo || undefined);

    const { state, codeChallenge, nonce } = await generateOAuthState(
      safeRedirectTo === "/" ? undefined : safeRedirectTo,
    );

    const wellKnownEndpoints = await getWellKnownEndpoints();

    const redirectUri = `${cytarioConfig.endpoints.webapp}/auth/callback`;
    const authUrl = new URL(wellKnownEndpoints.authorization_endpoint);
    authUrl.searchParams.set("client_id", cytarioConfig.auth.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", cytarioConfig.auth.scopes.join(" "));
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("nonce", nonce);

    console.info(`${label} Redirecting to Keycloak authorization endpoint`);

    // Render instead of redirecting: no user is signed in here (expiry,
    // logout, another tab's sign-out), which is the one moment the cached
    // image bytes of every previous session can be cleared client-side —
    // a server redirect would skip the browser entirely.
    return new Response(JSON.stringify({ authUrl: authUrl.toString() }), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        // The body carries one-time OAuth state and the PKCE challenge —
        // back/forward cache and intermediaries must not reuse it.
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error(`${label} Failed to initiate login:`, error);
    throw new Response("Unable to connect to authentication service. Please try again later.", {
      status: 502,
    });
  }
};

export default function LoginRoute({ loaderData }: { loaderData: { authUrl: string } }) {
  // Hydration or the cache clear can wedge; a visible way through appears
  // after a timeout, and works without JS (plain anchor).
  const [showFallback, setShowFallback] = useState(false);

  useEffect(() => {
    const fallbackTimer = setTimeout(() => setShowFallback(true), 10_000);
    return () => {
      clearTimeout(fallbackTimer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void import("~/utils/rangeCache")
      .then((module) =>
        Promise.race([
          module.clearAllPartitions(),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]),
      )
      .catch((error) => console.warn("[login] clearing cached image bytes failed:", error))
      .finally(() => {
        if (!cancelled) window.location.assign(loaderData.authUrl);
      });
    return () => {
      cancelled = true;
    };
  }, [loaderData.authUrl]);

  return (
    <div className="flex flex-col items-center justify-center gap-4 h-screen">
      <Description role="status" className="mb-0">
        Redirecting to login...
      </Description>
      {/* With JS: hidden until a timeout, so a wedged hydration still leaves a
          visible way through. Without JS: rendered immediately (no timer). */}
      <a
        href={loaderData.authUrl}
        className={showFallback ? "text-primary underline" : "sr-only"}
        data-testid="login-fallback-link"
      >
        Continue to login
      </a>
      <noscript>
        <a href={loaderData.authUrl} className="text-primary underline">
          Continue to login
        </a>
      </noscript>
    </div>
  );
}
