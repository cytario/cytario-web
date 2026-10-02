import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { describe, expect, test, vi } from "vitest";

import { UserMenu } from "~/components/UserMenu";
import type { ClientUser } from "~/root";
import { ORG_ROOT_SCOPE } from "~/utils/authorization";
import { useThemeStore } from "~/utils/themeStore";

vi.mock("~/utils/rangeCache", () => ({
  clearUserPartitions: vi.fn(async () => undefined),
}));

// UserMenu resolves the URL's org (useActiveOrg), falling back to the
// membership map via useCurrentUser; the root-loader read needs a data
// router, so mock it.
vi.mock("~/hooks/useCurrentUser", () => ({
  useCurrentUser: vi.fn(() => undefined),
}));

vi.mock("@cytario/design", async () => {
  const actual = await vi.importActual<typeof import("@cytario/design")>("@cytario/design");
  return {
    ...actual,
    Menu: ({ content }: { content: React.ReactNode }) =>
      createElement("div", { "data-testid": "menu-content" }, content),
    MenuSection: ({ header, children }: { header?: React.ReactNode; children: React.ReactNode }) =>
      createElement("section", null, createElement("div", null, header), children),
    MenuHeader: ({ children }: { children: React.ReactNode }) =>
      createElement("div", null, children),
    MenuSeparator: () => createElement("hr", null),
    SegmentedControl: ({
      children,
      "aria-label": ariaLabel,
    }: {
      children: React.ReactNode;
      "aria-label"?: string;
    }) => createElement("div", { role: "radiogroup", "aria-label": ariaLabel }, children),
    SegmentedControlItem: ({ id, children }: { id: string; children: React.ReactNode }) =>
      createElement("div", { "data-testid": `theme-option-${id}` }, children),
    MenuItem: ({
      id,
      href,
      target,
      children,
      onAction,
    }: {
      id: string;
      href?: string;
      target?: string;
      children: React.ReactNode;
      onAction?: () => void;
    }) => {
      if (href) {
        return createElement("a", { id, href, target, "data-testid": `menu-item-${id}` }, children);
      }
      return createElement(
        "div",
        {
          id,
          "data-testid": `menu-item-${id}`,
          onClick: onAction,
          role: "button",
        },
        children,
      );
    },
  };
});

/** The root loader's client payload shape — request-org entitlements derived. */
function makeUser(overrides: Partial<ClientUser> = {}): ClientUser {
  return {
    sub: "sub-1",
    email: "user@example.com",
    email_verified: true,
    name: "Test User",
    preferred_username: "test.user",
    given_name: "Test",
    family_name: "User",
    policy: [],
    organizations: {},
    groups: [],
    adminScopes: [],
    organizationAttributes: {},
    ...overrides,
  };
}

const accountSettingsUrl = "https://auth.example.com/account";

/** UserMenu reads the URL's org segment, so it renders inside a router. */
function renderUserMenu(props: { user: ClientUser; portalUrl?: string }) {
  return render(
    <MemoryRouter initialEntries={["/org1/"]}>
      <UserMenu
        user={props.user}
        accountSettingsUrl={accountSettingsUrl}
        portalUrl={props.portalUrl}
      />
    </MemoryRouter>,
  );
}

describe("UserMenu — theme switcher", () => {
  test("renders Light and Dark options", () => {
    renderUserMenu({ user: makeUser() });

    expect(screen.getByTestId("theme-option-light")).toHaveTextContent("Light");
    expect(screen.getByTestId("theme-option-dark")).toHaveTextContent("Dark");
  });

  test("marks the persisted theme as selected", async () => {
    localStorage.setItem(
      "cytario-theme",
      JSON.stringify({ state: { theme: "light" }, version: 0 }),
    );
    await useThemeStore.persist.rehydrate();
    renderUserMenu({ user: makeUser() });

    expect(useThemeStore.getState().theme).toBe("light");
  });
});

describe("UserMenu — Admin Portal entry", () => {
  test("renders Admin Portal link for an org-root admin when portalUrl is set", () => {
    renderUserMenu({
      user: makeUser({ adminScopes: [ORG_ROOT_SCOPE] }),
      portalUrl: "https://admin.example.com/portal",
    });

    const link = screen.getByTestId("menu-item-admin-portal");
    expect(link).toHaveAttribute("href", "https://admin.example.com/portal");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveTextContent("Admin Portal");
  });

  test("renders nothing for an org-root admin when portalUrl is unset", () => {
    renderUserMenu({ user: makeUser({ adminScopes: [ORG_ROOT_SCOPE] }) });

    expect(screen.queryByTestId("menu-item-admin-portal")).not.toBeInTheDocument();
    expect(screen.queryByText("Admin Portal")).not.toBeInTheDocument();
  });

  test("renders nothing for a non-org-root admin when portalUrl is set", () => {
    renderUserMenu({
      user: makeUser({ adminScopes: ["Lab"] }),
      portalUrl: "https://admin.example.com/portal",
    });

    expect(screen.queryByTestId("menu-item-admin-portal")).not.toBeInTheDocument();
    expect(screen.queryByText("Admin Portal")).not.toBeInTheDocument();
  });

  test("renders nothing for a regular non-admin user when portalUrl is set", () => {
    renderUserMenu({
      user: makeUser({ adminScopes: [] }),
      portalUrl: "https://admin.example.com/portal",
    });

    expect(screen.queryByTestId("menu-item-admin-portal")).not.toBeInTheDocument();
    expect(screen.queryByText("Admin Portal")).not.toBeInTheDocument();
  });
});

function renderLogoutRouter() {
  const router = createMemoryRouter(
    [
      {
        path: "/org1/",
        element: <UserMenu user={makeUser()} accountSettingsUrl={accountSettingsUrl} />,
      },
      { path: "/logout", element: <div>logged out</div> },
    ],
    { initialEntries: ["/org1/"] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

describe("UserMenu — logout cache clear", () => {
  test("clears the user's image-cache partitions, then navigates to /logout", async () => {
    const { clearUserPartitions } = await import("~/utils/rangeCache");
    vi.mocked(clearUserPartitions).mockClear();

    const router = renderLogoutRouter();
    await userEvent.click(screen.getByTestId("menu-item-logout"));

    expect(clearUserPartitions).toHaveBeenCalledWith("sub-1");
    await waitFor(() => expect(router.state.location.pathname).toBe("/logout"));
    expect(screen.getByText("logged out")).toBeInTheDocument();
  });

  test("still navigates to /logout when the cache clear fails", async () => {
    const { clearUserPartitions } = await import("~/utils/rangeCache");
    vi.mocked(clearUserPartitions).mockRejectedValueOnce(new Error("quota"));

    const router = renderLogoutRouter();
    await userEvent.click(screen.getByTestId("menu-item-logout"));

    await waitFor(() => expect(router.state.location.pathname).toBe("/logout"));
  });
});
