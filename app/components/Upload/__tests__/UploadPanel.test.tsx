import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, test, vi, beforeEach, beforeAll } from "vitest";

import { UploadPanel } from "../UploadPanel";
import { cancelUploadFile } from "~/utils/uploadManager/batchManager";
import { __resetUploadStore, useUploadStore } from "~/utils/uploadManager/uploadStore";

vi.mock("~/utils/uploadManager/batchManager", () => ({
  cancelUploadFile: vi.fn(),
}));

// happy-dom has no layout, so the virtualizer measures a zero-height scroll
// element and renders no rows; render the list flat instead.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: 0,
        size: 0,
      })),
    getTotalSize: () => 0,
  }),
}));

const seedEntries = () =>
  useUploadStore.setState({
    entries: [
      {
        id: "u1",
        fileName: "a.png",
        objectPath: "a.png",
        size: 100,
        sentBytes: 50,
        status: "uploading",
      },
      {
        id: "u2",
        fileName: "b.svs",
        objectPath: "b.svs",
        size: 200,
        sentBytes: 200,
        status: "completed",
      },
    ],
  });

describe("UploadPanel", () => {
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        return 400;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return 400;
      },
    });
  });

  beforeEach(() => {
    __resetUploadStore();
  });

  test("renders nothing when the store is empty", () => {
    const { container } = render(<UploadPanel />);
    expect(container).toBeEmptyDOMElement();
  });

  test("renders the batch summary, counts, and per-file rows after expanding", async () => {
    seedEntries();
    render(<UploadPanel />);

    expect(screen.getByText("2 files")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Upload batch progress" })).toBeInTheDocument();
    expect(screen.getByText("1 upload in progress")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Uploads/ }));
    await waitFor(() => {
      expect(screen.getByText("a.png")).toBeInTheDocument();
      expect(screen.getByText("b.svs")).toBeInTheDocument();
    });
    expect(screen.getByRole("progressbar", { name: /a\.png/ })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /b\.svs/ })).toBeInTheDocument();
  });

  test("per-file cancel is offered only for active rows", async () => {
    seedEntries();
    render(<UploadPanel />);
    fireEvent.click(screen.getByRole("button", { name: /Uploads/ }));
    await waitFor(() => screen.getByText("a.png"));

    expect(screen.getByLabelText("Cancel upload of a.png")).toBeInTheDocument();
    expect(screen.queryByLabelText("Cancel upload of b.svs")).not.toBeInTheDocument();
  });

  test("cancel all aborts every active entry", async () => {
    seedEntries();
    render(<UploadPanel />);
    fireEvent.click(screen.getByRole("button", { name: /Cancel all/ }));
    expect(cancelUploadFile).toHaveBeenCalledWith("u1");
    expect(cancelUploadFile).not.toHaveBeenCalledWith("u2");
  });

  test("batch status live region narrates terminal state only", async () => {
    seedEntries();
    render(<UploadPanel />);
    fireEvent.click(screen.getByRole("button", { name: /Cancel all/ }));

    useUploadStore.setState({
      entries: useUploadStore
        .getState()
        .entries.map((entry) =>
          entry.id === "u1" ? { ...entry, status: "cancelled" as const } : entry,
        ),
    });

    await waitFor(() => {
      expect(screen.getByText("1 completed, 1 cancelled")).toBeInTheDocument();
    });
    const live = screen.getByText("1 completed, 1 cancelled");
    expect(live).toHaveAttribute("aria-live", "polite");
  });

  test("the toggle carries aria-expanded and aria-controls wiring", async () => {
    seedEntries();
    render(<UploadPanel />);

    const toggle = screen.getByRole("button", { name: /Uploads/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", "upload-panel-list");

    fireEvent.click(toggle);
    await waitFor(() => screen.getByText("a.png"));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById("upload-panel-list")).not.toBeNull();
  });

  test("a failed row keeps a short label and puts the server error in the description", async () => {
    useUploadStore.setState({
      entries: [
        {
          id: "u1",
          fileName: "a.png",
          objectPath: "a.png",
          size: 100,
          sentBytes: 40,
          status: "failed",
          error: 'Connection "aws-mock-bucket" does not permit general write',
        },
      ],
    });
    render(<UploadPanel />);
    fireEvent.click(screen.getByRole("button", { name: /Uploads/ }));
    await waitFor(() => screen.getByText("a.png"));

    expect(
      screen.getByText('Connection "aws-mock-bucket" does not permit general write'),
    ).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Failed — a.png" })).toBeInTheDocument();
  });

  test("dismiss cancels every active entry and clears terminal entries", () => {
    seedEntries();
    render(<UploadPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss the uploads panel" }));

    expect(cancelUploadFile).toHaveBeenCalledWith("u1");
    expect(cancelUploadFile).not.toHaveBeenCalledWith("u2");
    expect(useUploadStore.getState().entries.map((entry) => entry.id)).toEqual(["u1"]);
  });

  test("dismiss is offered while uploads are active", () => {
    seedEntries();
    render(<UploadPanel />);
    expect(screen.getByRole("button", { name: "Dismiss the uploads panel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Cancel all/ })).toBeInTheDocument();
  });
});
