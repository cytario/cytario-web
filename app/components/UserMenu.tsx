import {
  IconButton,
  Menu,
  MenuHeader,
  MenuItem,
  MenuSection,
  MenuSeparator,
  SegmentedControl,
  SegmentedControlItem,
} from "@cytario/design";
import { useCallback } from "react";
import { useNavigate } from "react-router";

import { ScopePill } from "~/components/Pills/ScopePill";
import { useActiveOrg } from "~/hooks/useOrgPath";
import type { ClientUser } from "~/root";
import { adminUsersPath } from "~/routes/admin/assertAdminScope";
import { ORG_ROOT_SCOPE } from "~/utils/authorization";
import { useThemeStore, type Theme } from "~/utils/themeStore";

interface UserMenuProps {
  /** The root loader's client payload — request-org entitlements derived at load. */
  user: ClientUser;
  accountSettingsUrl: string;
  portalUrl?: string;
}

const themeOptions: { id: Theme; label: string }[] = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

export function UserMenu({ user, accountSettingsUrl, portalUrl }: UserMenuProps) {
  // The URL's org (useActiveOrg reads the /:org segment first) — the org this
  // page acts in, so the admin links follow the tenant the user is viewing.
  const organization = useActiveOrg();
  const navigate = useNavigate();

  // Cached image bytes are tenant data: they must be off disk before the
  // logout navigation unloads the document (an un-awaited clear races the
  // /logout redirect and loses). Bounded so a wedged cache never traps the
  // user in the app; a timed-out clear is retried by the next login's
  // stale-partition sweep. Dynamic import — `.client` modules are stubbed in
  // the SSR bundle.
  const logout = useCallback(async () => {
    try {
      const { clearUserPartitions } = await import("~/utils/rangeCache");
      await Promise.race([
        clearUserPartitions(user.sub),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
    } catch (error) {
      // A failed clear must never trap the user in the app; the next login's
      // stale-partition sweep is the backstop.
      console.warn("[UserMenu] clearing the image cache on logout failed:", error);
    }
    navigate("/logout");
  }, [navigate, user.sub]);

  const theme = useThemeStore((state) => state.theme);
  const setTheme = useThemeStore((state) => state.setTheme);

  return (
    <Menu
      content={
        <>
          <MenuHeader>
            <div className="px-2 py-1 text-sm">
              <div className="font-semibold">
                {user.given_name} {user.family_name}
              </div>
              <div className="text-muted-foreground">{user.email}</div>
            </div>
          </MenuHeader>

          <MenuSeparator />

          <MenuSection header="Theme">
            <div className="flex justify-center px-3 py-2">
              <SegmentedControl
                aria-label="Color theme"
                selectionMode="single"
                size="sm"
                selectedKeys={new Set([theme])}
                onSelectionChange={(keys) => {
                  const key = [...keys][0];
                  if (key === "light" || key === "dark") setTheme(key);
                }}
              >
                {themeOptions.map(({ id, label }) => (
                  <SegmentedControlItem key={id} id={id}>
                    {label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
          </MenuSection>

          <MenuSeparator />

          {user.adminScopes.length > 0 && (
            <>
              <MenuSection header="Admin Groups">
                {user.adminScopes.map((scope) => (
                  <MenuItem
                    key={scope}
                    id={`admin-${scope}`}
                    href={adminUsersPath(organization, scope)}
                  >
                    <ScopePill scope={scope} />
                  </MenuItem>
                ))}
              </MenuSection>
              <MenuSeparator />
            </>
          )}

          {user.groups.length > 0 && (
            <>
              <MenuSection header="Groups">
                {user.groups.map((group) => (
                  <MenuItem
                    key={group}
                    id={`group-${group}`}
                    className="hover:bg-transparent focus:bg-transparent cursor-default"
                  >
                    <ScopePill scope={group} />
                  </MenuItem>
                ))}
              </MenuSection>
              <MenuSeparator />
            </>
          )}

          {portalUrl && user.adminScopes.includes(ORG_ROOT_SCOPE) && (
            <MenuItem id="admin-portal" icon="ExternalLink" href={portalUrl} target="_blank">
              Admin Portal
            </MenuItem>
          )}

          <MenuItem id="account-settings" icon="Settings" href={accountSettingsUrl} target="_blank">
            Account Settings
          </MenuItem>
          <MenuItem id="logout" icon="LogOut" onAction={logout}>
            Logout
          </MenuItem>
        </>
      }
    >
      <IconButton icon="User" label="User menu" variant="ghost" size="sm" />
    </Menu>
  );
}
