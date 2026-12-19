import { render, screen, waitFor } from "@testing-library/react";
import { createRoutesStub, UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from "react-router";
import { describe, expect, test, vi } from "vitest";

import { ErrorBoundary } from "~/root";

vi.mock("@cytario/design", () => ({
  useToast: () => ({ toast: vi.fn() }),
  ToastProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  RouterProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Banner: ({ children }: { children?: React.ReactNode }) => <div role="status">{children}</div>,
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

function refusal(overrides: Record<string, unknown> = {}) {
  return new ErrorResponseImpl(
    402,
    undefined,
    {
      error: "Your organization is on the free plan — private connections need a paid plan.",
      resolveUrl: "https://admin.cytar.io/billing?org=org1",
      resolveLabel: "Upgrade plan",
      ...overrides,
    },
    true,
  );
}

function renderBoundaryWith(error: unknown) {
  const Stub = createRoutesStub([
    {
      path: "/settings",
      loader: () => {
        throw error;
      },
      ErrorBoundary,
      Component: () => null,
    },
  ]);
  return render(<Stub initialEntries={["/settings"]} />);
}

describe("the root error boundary's upgrade CTA", () => {
  test("a 402 refusal's resolveUrl renders as the upgrade link", async () => {
    renderBoundaryWith(refusal());

    const upgrade = await screen.findByRole("link", { name: "Upgrade plan" });
    expect(upgrade).toHaveAttribute("href", "https://admin.cytar.io/billing?org=org1");
    expect(screen.getByText(/private connections need a paid plan/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go home" })).toBeInTheDocument();
  });

  test("a refusal without a resolveUrl renders the message alone", async () => {
    renderBoundaryWith(refusal({ resolveUrl: undefined, resolveLabel: undefined }));

    await waitFor(() => {
      expect(screen.getByText(/private connections need a paid plan/)).toBeInTheDocument();
    });
    expect(screen.queryByRole("link", { name: "Upgrade plan" })).not.toBeInTheDocument();
  });
});
