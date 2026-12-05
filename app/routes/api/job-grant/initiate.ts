import type { ActionFunctionArgs } from "react-router";

import { authContext, authMiddleware } from "~/.server/auth/authMiddleware";
import { toIdentity } from "~/.server/auth/getUserInfo";
import { storePendingSubmission } from "~/.server/auth/jobGrantStorage";
import { generateCodeChallenge, generateCodeVerifier } from "~/.server/auth/oauthState";
import { getWellKnownEndpoints } from "~/.server/auth/wellKnownEndpoints";
import { createLabel } from "~/.server/logging";
import { requestDurationMiddleware } from "~/.server/requestDurationMiddleware";
import { serverEndpointRegistry } from "~/.server/serverEndpointRegistry";
import { consultUserMgmtGate } from "~/.server/userManagementGate";
import { cytarioConfig } from "~/config";

/** A thrown Response carries its refusal copy in the JSON body; anything else in its message. */
async function refusalMessage(err: unknown): Promise<string | undefined> {
  if (err instanceof Response) {
    return err
      .clone()
      .json()
      .then((body: { error?: unknown }) =>
        typeof body?.error === "string" ? body.error : undefined,
      )
      .catch(() => undefined);
  }
  return err instanceof Error && err.message ? err.message : undefined;
}

/** The upgrade CTA a gate refusal carries, so the initiate 402 matches the callback's. */
async function resolveParams(
  err: unknown,
): Promise<{ resolveUrl?: string; resolveLabel?: string }> {
  if (!(err instanceof Response)) return {};
  try {
    const body = (await err.clone().json()) as { resolveUrl?: unknown; resolveLabel?: unknown };
    return {
      ...(typeof body.resolveUrl === "string" ? { resolveUrl: body.resolveUrl } : {}),
      ...(typeof body.resolveLabel === "string" ? { resolveLabel: body.resolveLabel } : {}),
    };
  } catch {
    return {};
  }
}

const label = createLabel("job-grant", "magenta");

export const middleware = [requestDurationMiddleware, authMiddleware];

/**
 * Initiates the Authorization Code + PKCE flow for the job grant. The
 * browser POSTs the plugin run payload here; the host stores it in Redis
 * (with a PKCE verifier) and returns the Keycloak authorization URL. On
 * callback, the host retrieves the pending payload, exchanges the auth code
 * for the offline grant, and re-dispatches the payload to the plugin's
 * submit phase.
 */
export const action = async (args: ActionFunctionArgs): Promise<Response> => {
  const body = await args.request.text();
  if (!body) {
    return Response.json({ error: "Request body is required" }, { status: 400 });
  }

  const { jobBrokerClientId } = cytarioConfig.auth;
  if (!jobBrokerClientId) {
    return Response.json({ error: "Job broker client not configured" }, { status: 500 });
  }

  const { requestOrganization, user } = args.context.get(authContext);
  if (!requestOrganization) {
    return Response.json({ error: "Active organization required" }, { status: 403 });
  }

  // Consult the seat gate before anything is stored: a refused submission
  // must not start the flow, whose callback would otherwise mint the offline
  // grant (an orphaned Keycloak session) before discovering the refusal.
  const endpoint = serverEndpointRegistry.findOrgScoped("/run");
  if (endpoint?.contribution.userMgmtAction) {
    try {
      await consultUserMgmtGate(
        toIdentity(user, requestOrganization),
        endpoint.contribution.userMgmtAction,
      );
    } catch (err) {
      const message = await refusalMessage(err);
      const resolve = await resolveParams(err);
      console.warn(`${label} Initiation refused by the gate: ${message ?? "gate deny"}`);
      return Response.json(
        {
          error: message ?? "Job submission denied by gate.",
          ...resolve,
        },
        { status: 402 },
      );
    }
  }

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);

  const { state, batchId } = await storePendingSubmission({
    // Plugin-relative: the callback resolves the contribution through the
    // org-scoped registry, which keys on the plugin's declared path (`/run`),
    // not the host-composed URL.
    pluginPath: "/run",
    requestBody: body,
    userId: args.context.get(authContext).user.sub,
    organization: requestOrganization,
    returnPath: "/plugin/jobs",
    codeVerifier,
  });

  const wellKnown = await getWellKnownEndpoints();
  const redirectUri = `${new URL(args.request.url).origin}/api/job-grant/callback`;
  const authUrl = new URL(wellKnown.authorization_endpoint);
  authUrl.searchParams.set("client_id", jobBrokerClientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid offline_access organization");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  console.info(`${label} Initiated job grant flow for batch ${batchId}`);
  return Response.json({ redirectUrl: authUrl.toString(), batchId });
};
