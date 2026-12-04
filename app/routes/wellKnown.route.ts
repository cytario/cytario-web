import type { LoaderFunctionArgs } from "react-router";

import { getWellKnownEndpoints } from "~/.server/auth/wellKnownEndpoints";
import { createLabel } from "~/.server/logging";

const label = createLabel("discovery", "blue");

/**
 * The machine-readable identity surface on the app origin: the identity
 * service's OIDC discovery document, served unauthenticated so non-browser
 * clients (CLI, Cyberduck) resolve the issuer and endpoints without parsing
 * the rendered login page. Registered before the protected layout, so the
 * browser-session auth middleware never gates it.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  try {
    const document = await getWellKnownEndpoints();
    return new Response(JSON.stringify(document), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        // The server-side 4h discovery cache keeps this cheap; a client- or
        // intermediary-copied response would pin endpoints past a realm change.
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    // The identity service's failure state must not be cached by any
    // intermediary either — it clears before the realm recovers.
    console.error(
      `${label} Failed to serve discovery document for ${new URL(request.url).pathname}:`,
      error,
    );
    throw new Response("Unable to connect to authentication service. Please try again later.", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }
};
