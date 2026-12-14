import { ToastProvider, useToast } from "@cytario/design";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { useDeckContextLoss } from "../useDeckContextLoss";

const toastSpy = vi.fn();

/** Drives the hook the way a deck surface reports a loss: through the
 * container's captured webglcontextlost event and through deck's onError. */
const LossySurface = ({
  surface,
  onLoss,
  containerRef: externalContainerRef,
}: {
  surface: string;
  onLoss?: (detail: string) => void;
  containerRef?: (element: HTMLElement | null) => void;
}) => {
  const { handleDeckError, containerRef } = useDeckContextLoss(surface, onLoss);
  return (
    <div
      ref={(element: HTMLElement | null) => {
        externalContainerRef?.(element);
        containerRef(element);
      }}
    >
      <DeckErrorTrigger onError={handleDeckError} />
    </div>
  );
};

const DeckErrorTrigger = ({ onError }: { onError: (error: Error) => void }) => {
  const { toast } = useToast();
  toastSpy.mockImplementation(toast);
  return (
    <button type="button" onClick={() => onError(new Error("device creation failed"))}>
      trigger
    </button>
  );
};

const mountHarness = (
  surface: string,
  onLoss?: (detail: string) => void,
): { container: HTMLElement } => {
  let element: HTMLElement | null = null;
  const { container } = render(
    <ToastProvider>
      <LossySurface surface={surface} onLoss={onLoss} containerRef={(el) => (element = el)} />
    </ToastProvider>,
  );
  return { container: (element ?? container.firstElementChild) as HTMLElement };
};

beforeEach(() => {
  vi.clearAllMocks();
  toastSpy.mockReset();
  delete (window as unknown as { __ctxLost?: unknown }).__ctxLost;
});

describe("useDeckContextLoss", () => {
  test("a deck error surfaces a user-visible toast naming the surface", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mountHarness("image panel");

    await act(async () => screen.getByRole("button", { name: "trigger" }).click());

    await waitFor(() =>
      expect(screen.getByText(/3D graphics context for the image panel/i)).toBeVisible(),
    );
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringMatching(/image panel.*device creation failed/),
    );
    consoleError.mockRestore();
  });

  test("a webglcontextlost event on the container reports too", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = mountHarness("image preview");

    act(() => {
      container.dispatchEvent(new Event("webglcontextlost", { bubbles: true }));
    });

    await waitFor(() =>
      expect(screen.getByText(/3D graphics context for the image preview/i)).toBeVisible(),
    );
    expect(consoleError).toHaveBeenCalledWith(expect.stringMatching(/image preview/));
    consoleError.mockRestore();
  });

  test("reports at most once per surface even while the loss re-fires", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = mountHarness("image panel");

    act(() => {
      container.dispatchEvent(new Event("webglcontextlost", { bubbles: true }));
      container.dispatchEvent(new Event("webglcontextlost", { bubbles: true }));
    });
    await act(async () => screen.getByRole("button", { name: "trigger" }).click());

    expect(screen.getAllByText(/3D graphics context for the image panel/i)).toHaveLength(1);
    expect(
      (window as unknown as { __ctxLost: Record<string, string[]> }).__ctxLost["image panel"],
    ).toHaveLength(1);
    vi.mocked(console.error).mockRestore();
  });

  test("routes the detail to the surface's own loss handler", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onLoss = vi.fn();
    mountHarness("capture deck", onLoss);

    await act(async () => screen.getByRole("button", { name: "trigger" }).click());

    expect(onLoss).toHaveBeenCalledWith("device creation failed");
    vi.mocked(console.error).mockRestore();
  });

  test("records the loss under window.__ctxLost for run forensics", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = mountHarness("capture deck");

    act(() => {
      container.dispatchEvent(new Event("webglcontextlost", { bubbles: true }));
    });

    expect(
      (window as unknown as { __ctxLost: Record<string, string[]> }).__ctxLost["capture deck"],
    ).toHaveLength(1);
    vi.mocked(console.error).mockRestore();
  });
});
