import { Banner, H1, Link, RouterProvider, ToastProvider, useToast } from "@cytario/design";
import { lazy, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useNavigate,
  useNavigation,
  useRouteError,
  useRouteLoaderData,
  type ClientLoaderFunctionArgs,
  type LinksFunction,
  type MiddlewareFunction,
  type LoaderFunctionArgs,
  type ShouldRevalidateFunction,
} from "react-router";

import { UserProfile, orgEntitlements } from "./.server/auth/getUserInfo";
import { sessionContext, sessionMiddleware } from "./.server/auth/sessionMiddleware";
import { sessionStorage } from "./.server/auth/sessionStorage";
import { AppHeader } from "./components/AppHeader";
import { ClientOnly } from "./components/ClientOnly";
import { Container, Section } from "./components/Container";
import { TourProvider } from "./components/Tour/TourProvider";
import { cytarioConfig } from "./config";
import { type SerializedFavorite } from "./routes/favorites/favorites.loader";
import { FavoritesProvider } from "./routes/favorites/useFavorite";
import { toToastVariant, type NotificationInput } from "./utils/notifications";
import { organizationFromApiPath, organizationFromPath } from "./utils/orgPath";
import { DEFAULT_THEME, useThemeStore } from "./utils/themeStore";

import "./styles.css";
import "rc-slider/assets/index.css";

// Lazy like the other `.client` imports — a static import compiles to `void 0`
// in the SSR bundle and crashes the first render.
const MemoryWatchdog = lazy(() =>
  import("./components/.client/MemoryWatchdog").then((module) => ({
    default: module.MemoryWatchdog,
  })),
);

export const links: LinksFunction = () => [
  {
    rel: "icon",
    type: "image/png",
    sizes: "96x96",
    href: "/favicon/favicon-96x96.png",
  },
  { rel: "icon", type: "image/svg+xml", href: "/favicon/favicon.svg" },
  { rel: "shortcut icon", href: "/favicon/favicon.ico" },
  {
    rel: "apple-touch-icon",
    sizes: "180x180",
    href: "/favicon/apple-touch-icon.png",
  },
  { rel: "manifest", href: "/favicon/site.webmanifest" },
];

export const middleware: MiddlewareFunction[] = [sessionMiddleware];

export const shouldRevalidate: ShouldRevalidateFunction = ({
  currentUrl,
  nextUrl,
  formAction,
  defaultShouldRevalidate,
}) => {
  // Only revalidate after form submissions so flash notifications surface.
  if (formAction) return defaultShouldRevalidate;
  // An organization switch moves the /:org segment; the root loader's user
  // projection (active org, memberships) must follow or the shell — breadcrumb
  // root, org-prefixed links — keeps rendering the organization the session
  // just left.
  if (currentUrl.pathname.split("/")[1] !== nextUrl.pathname.split("/")[1]) return true;
  return false;
};

export interface RootLoaderResponse {
  user?: ClientUser;
  notification?: NotificationInput;
  /** Set on the pass that follows a silent re-auth: the browser announces it
   * to sibling tabs so they revalidate against the re-minted session. */
  claimsReminted?: boolean;
  accountSettingsUrl?: string;
  portalUrl?: string;
  docsUrl?: string;
  supportEmail?: string;
  version?: string;
}

/**
 * The browser-side user payload: the profile plus the REQUEST-ORG entitlements
 * (groups, admin scopes, org attributes) derived at load time from the
 * membership map, and the alias-only org map (the per-org group paths of the
 * other memberships stay host-side). This is a response shape, not a
 * profile: nothing here is ever written back to the session.
 */
export interface ClientUser extends UserProfile {
  groups: string[];
  adminScopes: string[];
  organizationAttributes: Readonly<Record<string, readonly string[]>>;
}

/**
 * Org map for the browser: every membership's group paths stay host-side
 * (PII) EXCEPT the request org's — its raw group paths go back into the map
 * so client-side derivation (canModify in the object browser's admin menu)
 * resolves real entitlements, admin scopes included, for the org the page
 * acts in. The same information is already client-visible as
 * ClientUser.groups/adminScopes; other memberships stay alias-only.
 */
function projectOrgAliases(
  organizations: UserProfile["organizations"] | undefined,
  urlOrg: string | undefined,
): UserProfile["organizations"] {
  const projected: Record<
    string,
    { groups: readonly string[]; attributes: Record<string, never> }
  > = {};
  for (const alias of Object.keys(organizations ?? {})) {
    projected[alias] = Object.freeze({
      groups: Object.freeze(alias === urlOrg ? organizations![alias].groups : []),
      attributes: Object.freeze({}) as Record<string, never>,
    });
  }
  return Object.freeze(projected) as UserProfile["organizations"];
}

export const loader = async ({
  context,
  request,
}: LoaderFunctionArgs): Promise<RootLoaderResponse> => {
  const session = context.get(sessionContext);
  const sessionUser = session.get("user");
  const notification = session.get("notification");
  const claimsReminted = session.get("claimsReminted");

  if (notification || claimsReminted) {
    if (notification) session.unset("notification");
    if (claimsReminted) session.unset("claimsReminted");
    await sessionStorage.commitSession(session);
  }

  // The browser receives the REQUEST-ORG entitlements derived here from the
  // membership map: the groups/admin scopes the client chrome reads
  // (grant-scope selectors, UserMenu, tours) belong to the org this
  // document's URL names. The stored profile itself is membership-only —
  // this payload is a derived view, never round-tripped back to the session.
  const { pathname } = new URL(request.url);
  const urlOrg = organizationFromApiPath(pathname) ?? organizationFromPath(pathname);
  const entitlements =
    urlOrg && sessionUser?.organizations[urlOrg] ? orgEntitlements(sessionUser, urlOrg) : undefined;
  const clientUser = sessionUser
    ? {
        ...sessionUser,
        groups: entitlements?.groups ?? [],
        adminScopes: entitlements?.adminScopes ?? [],
        organizationAttributes: entitlements?.attributes ?? {},
        organizations: projectOrgAliases(sessionUser.organizations, urlOrg),
      }
    : undefined;

  const accountSettingsUrl = sessionUser
    ? `${cytarioConfig.auth.baseUrl}/account?referrer=${cytarioConfig.auth.clientId}&referrer_uri=${cytarioConfig.endpoints.webapp}`
    : undefined;

  const portalUrl = sessionUser ? cytarioConfig.endpoints.portal : undefined;
  const docsUrl = sessionUser ? cytarioConfig.endpoints.docsUrl : undefined;
  const supportEmail = sessionUser ? cytarioConfig.support?.email : undefined;
  const version = process.env.VERSION ?? "unknown";

  return {
    user: clientUser,
    notification,
    claimsReminted,
    accountSettingsUrl,
    portalUrl,
    docsUrl,
    supportEmail,
    version,
  };
};

// Identity clientLoader. Forces this route off RR's bulk-fetch single-fetch
// path, which is short-circuited during initial hydrate when a descendant
// route opts into `clientLoader.hydrate = true` (RR issue #13873).
export const clientLoader = ({ serverLoader }: ClientLoaderFunctionArgs) =>
  serverLoader<typeof loader>();

export function Layout({ children }: { children: React.ReactNode }) {
  const data = useRouteLoaderData<RootLoaderResponse>("root");
  // Favorites load on the protected layout; read here so the header shares one
  // controller with the routed subtree. Undefined off that layout (e.g. login).
  const protectedData = useRouteLoaderData<{ favorites?: SerializedFavorite[] }>(
    "routes/layouts/protected.layout",
  );
  const location = useLocation();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const isInitialRender = useRef(true);
  const isHydrated = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  // Move focus to main content on route change (skip initial render).
  useEffect(() => {
    if (isInitialRender.current) {
      isInitialRender.current = false;
      return;
    }
    const main = document.getElementById("main-content");
    if (main) {
      main.tabIndex = -1;
      main.focus({ preventScroll: true });
    }
  }, [location.pathname]);

  // Cached image bytes are partitioned per user; a previous session's
  // (expired Keycloak token, crashed tab) must not outlive its user. Logout
  // clears the current user's partitions — this catches the ones it missed.
  useEffect(() => {
    const sub = data?.user?.sub;
    if (!sub) return;
    void import("./utils/rangeCache")
      .then((module) => module.purgeForeignPartitions(sub))
      .catch((error) => console.warn("[root] purging stale image-cache partitions failed:", error));
  }, [data?.user?.sub]);

  // A silent re-auth just re-minted the shared session cookie — tell sibling
  // tabs so they revalidate instead of waiting for their next navigation.
  useEffect(() => {
    if (!data?.claimsReminted) return;
    void import("./hooks/useSessionChannel")
      .then((module) => module.announceSessionRefresh())
      .catch((error) =>
        console.warn("[root] announcing session refresh to sibling tabs failed:", error),
      );
  }, [data?.claimsReminted]);

  const isNavigating = navigation.state === "loading";

  // The server snapshot is the default; the pre-paint boot script below
  // already applied the persisted theme to the DOM, and this store rehydrates
  // synchronously from localStorage on the client (see themeStore).
  const theme = useSyncExternalStore(
    useThemeStore.subscribe,
    () => useThemeStore.getState().theme,
    () => DEFAULT_THEME,
  );

  return (
    <html lang="en" data-theme={theme} inert={!isHydrated} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var t=JSON.parse(localStorage.getItem("cytario-theme")).state.theme;document.documentElement.dataset.theme=t==="light"?"light":"dark"}catch(e){document.documentElement.dataset.theme="${DEFAULT_THEME}"}`,
          }}
        />
        <Meta />
        <Links />
      </head>
      <body className="flex flex-col h-screen text-muted-foreground overflow-hidden font-montserrat bg-background">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:p-2 focus:bg-background focus:text-foreground"
        >
          Skip to content
        </a>

        {isNavigating && (
          <div
            role="progressbar"
            aria-label="Loading page"
            className="fixed top-0 left-0 right-0 z-50 h-1 bg-secondary/30"
          >
            <div className="h-full bg-secondary animate-progress-bar" />
          </div>
        )}

        {/* No `useHref`: RR's collapses `//` in absolute URLs. */}
        <ToastProvider placement="top-center">
          <RouterProvider navigate={navigate}>
            <FavoritesProvider favorites={protectedData?.favorites ?? []}>
              {data?.user && <AppHeader />}

              <main id="main-content" className="relative flex-1 min-h-0 outline-none">
                {children}
              </main>
            </FavoritesProvider>
            <ClientOnly>
              <TourProvider />
            </ClientOnly>
          </RouterProvider>
          <SessionNotification notification={data?.notification} />
          <ClientOnly>
            <MemoryWatchdog />
          </ClientOnly>
        </ToastProvider>

        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

/** Flash from the root loader's session notification; a notice with a call to action renders as a banner (the toast takes a message only). */
export function SessionNotification({ notification }: { notification?: NotificationInput }) {
  const { toast } = useToast();
  const action = notification?.action;
  // The flash session is unset on read, so the same notice can be delivered
  // again later — the timestamp keeps a later delivery from matching an
  // earlier dismissal.
  const notificationKey = notification
    ? `${notification.status ?? "info"}:${notification.message}:${action?.href ?? ""}:${
        notification.raisedAt ?? ""
      }`
    : "";
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  useEffect(() => {
    if (notification && !action) {
      toast({
        variant: toToastVariant(notification.status ?? "info"),
        message: notification.message,
      });
    }
  }, [notification, action, toast]);

  if (!notification || !action || dismissedKey === notificationKey) return null;

  return (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 w-[min(90vw,32rem)]">
      <Banner variant="warning" dismissible onDismiss={() => setDismissedKey(notificationKey)}>
        {notification.message}{" "}
        <Link href={action.href} variant="subtle">
          {action.label}
        </Link>
      </Banner>
    </div>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary() {
  const error = useRouteError();

  let title = "Error";
  let message = "An unexpected error occurred.";
  let resolveUrl: string | undefined;
  let resolveLabel: string | undefined;

  if (isRouteErrorResponse(error)) {
    title = `${error.status} ${error.statusText}`;
    // `error.data` may be a string or a JSON object (e.g. a gate deny's
    // `{ error, resolveUrl }`); rendering an object would throw.
    const data: unknown = error.data;
    if (typeof data === "string") {
      message = data;
    } else if (
      data &&
      typeof data === "object" &&
      typeof (data as { error?: unknown }).error === "string"
    ) {
      message = (data as { error: string }).error;
      const candidate = data as { resolveUrl?: unknown; resolveLabel?: unknown };
      if (typeof candidate.resolveUrl === "string") resolveUrl = candidate.resolveUrl;
      if (typeof candidate.resolveLabel === "string") resolveLabel = candidate.resolveLabel;
    } else {
      message = "An error occurred while processing your request.";
    }
  } else if (error instanceof Error) {
    // Log full error but show only the generic message to avoid leaking
    // session IDs, endpoints, or stack traces to the client.
    console.error("Unhandled error:", error);
  }

  return (
    <Section>
      <Container>
        <div role="alert">
          <H1>{title}</H1>
          <p>{message}</p>
          {resolveUrl && (
            <a href={resolveUrl} className="text-primary underline mt-4 inline-block">
              {resolveLabel ?? "Upgrade plan"}
            </a>
          )}
          <a href="/" className="text-primary underline mt-4 inline-block">
            Go home
          </a>
        </div>
      </Container>
    </Section>
  );
}
