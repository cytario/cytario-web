import { render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

import { SessionNotification } from "~/root";

const toast = vi.fn();
vi.mock("@cytario/design", () => ({
  useToast: () => ({ toast }),
  ToastProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  RouterProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Banner: ({ children, onDismiss }: { children?: React.ReactNode; onDismiss?: () => void }) => (
    <div role="status">
      {children}
      {onDismiss && <button type="button" aria-label="Dismiss" onClick={onDismiss} />}
    </div>
  ),
  Link: ({ children, href }: { children?: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
  H1: ({ children }: { children?: React.ReactNode }) => <h1>{children}</h1>,
  Icon: () => null,
  IconButton: () => null,
  Button: () => null,
  ProgressBar: () => null,
  Spinner: () => null,
}));

describe("session notification flash", () => {
  test("a notice with no call to action stays a toast", () => {
    render(<SessionNotification notification={{ status: "success", message: "Saved." }} />);

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: "Saved." }));
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  test("a notice carrying an upgrade link renders it, and does not double it as a toast", () => {
    toast.mockClear();
    render(
      <SessionNotification
        notification={{
          status: "warning",
          message: "Upgrade plan to browse private data.",
          action: { href: "https://admin.cytar.io/billing?org=org1", label: "Upgrade plan" },
        }}
      />,
    );

    expect(screen.getByText("Upgrade plan to browse private data.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Upgrade plan" })).toHaveAttribute(
      "href",
      "https://admin.cytar.io/billing?org=org1",
    );
    expect(toast).not.toHaveBeenCalled();
  });

  test("a different notice renders again after an earlier one was dismissed", async () => {
    const user = (await import("@testing-library/user-event")).default.setup();
    const { rerender } = render(
      <SessionNotification
        notification={{
          status: "warning",
          message: "First notice.",
          action: { href: "https://admin.cytar.io/billing?org=org1", label: "Upgrade plan" },
        }}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("First notice.")).not.toBeInTheDocument();

    rerender(
      <SessionNotification
        notification={{
          status: "warning",
          message: "Second notice.",
          action: { href: "https://admin.cytar.io/billing?org=org2", label: "Upgrade plan" },
        }}
      />,
    );
    expect(screen.getByText("Second notice.")).toBeInTheDocument();
  });

  test("an identical notice re-raises after its earlier self was dismissed", async () => {
    const user = (await import("@testing-library/user-event")).default.setup();
    const notification = {
      status: "warning" as const,
      message: "Upgrade plan to browse private data.",
      action: { href: "https://admin.cytar.io/billing?org=org1", label: "Upgrade plan" },
    };
    const { rerender } = render(<SessionNotification notification={notification} />);
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(notification.message)).not.toBeInTheDocument();

    // The same notice, raised again later — a fresh dismissal identity.
    rerender(<SessionNotification notification={{ ...notification, raisedAt: 2 }} />);
    expect(screen.getByText(notification.message)).toBeInTheDocument();
  });
});
