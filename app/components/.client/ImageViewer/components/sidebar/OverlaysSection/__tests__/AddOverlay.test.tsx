import { render, screen } from "@testing-library/react";
import React from "react";

import { AddOverlay } from "../AddOverlay";
import { useConnectionsStore } from "~/utils/connectionsStore/useConnectionsStore";
import { convertCsvToParquet } from "~/utils/db/convertCsvToParquet";
import { getOverlaySchema } from "~/utils/db/getOverlaySchema";
import type { OverlayConfig } from "~/utils/db/overlayConfig";

vi.mock("~/utils/db/getOverlaySchema", () => ({
  getOverlaySchema: vi.fn(),
}));

vi.mock("~/utils/connectionsStore/useConnectionsStore", () => ({
  useConnectionsStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ connections: storeState, lockedConnections: lockedStore })),
  }),
}));

/** Connection shapes the store reports to the read-only check and the tree. */
const storeState: Record<string, { id: string; provider?: { accessLevel: string } }> = {
  "conn-1": { id: "conn-1", provider: { accessLevel: "annotate" } },
  "conn-2": { id: "conn-2", provider: { accessLevel: "annotate" } },
  "my-conn": { id: "my-conn", provider: { accessLevel: "annotate" } },
};

type Locked = Array<{ id: string }>;
const lockedStore: { connections: Locked } = { connections: [] };

const listedConnections: { connections: Record<string, { id: string }> } = {
  connections: { "my-conn": { id: "my-conn" } },
};

vi.mock("~/utils/connectionsStore/selectors", async () => {
  const actual = await vi.importActual<typeof import("~/utils/connectionsStore/selectors")>(
    "~/utils/connectionsStore/selectors",
  );
  return {
    ...actual,
    select: {
      connections: () => listedConnections.connections,
      lockedConnections: () => lockedStore.connections,
    },
  };
});

vi.mock("~/utils/db/convertCsvToParquet", () => ({
  convertCsvToParquet: vi.fn(),
}));

const warmDuckDbEngine = vi.fn(async () => {});
vi.mock("~/utils/db/createDatabase", () => ({ warmDuckDbEngine }));

vi.mock("~/components/ConnectionTree/ConnectionSwitcherChip", () => ({
  ConnectionSwitcherChip: () => <div />,
}));

vi.mock("~/components/ConnectionTree/ConnectionTree", () => ({
  ConnectionTree: ({
    nodeLinkProps,
    selectedConnection,
  }: {
    nodeLinkProps: { onClick: (node: unknown) => void };
    selectedConnection: string;
  }) => (
    <button
      data-testid="tree"
      data-selected={selectedConnection}
      onClick={() =>
        nodeLinkProps.onClick({
          type: "file",
          id: "my-conn/data/cells.parquet",
          name: "cells.parquet",
        })
      }
    >
      pick
    </button>
  ),
}));

const toast = vi.fn();

function renderAddOverlay(
  onOverlayAdd?: (o: Record<string, unknown>) => void,
  extension: "csv" | "parquet" = "parquet",
) {
  (useConnectionsStore as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    (selector: unknown) =>
      (selector as (s: unknown) => unknown)({
        connections: storeState,
      }),
  );
  render(
    <AddOverlayToastStub>
      <AddOverlay extension={extension} onOverlayAdd={onOverlayAdd} callback={vi.fn()} />
    </AddOverlayToastStub>,
  );
}

vi.mock("@cytario/design", () => ({
  createToastBridge: () => ({ emit: vi.fn() }),
  useToast: () => ({ toast }),
  Badge: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Button: ({ children }: { children?: React.ReactNode }) => <button>{children}</button>,
  EmptyState: ({ action }: { action?: React.ReactNode }) => <div>{action}</div>,
  Icon: () => <span />,
  IconButton: () => <button />,
  Input: () => <input />,
  Select: () => <div />,
}));

const AddOverlayToastStub = ({ children }: { children: React.ReactNode }) => <>{children}</>;

describe("AddOverlay parquet introspection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("adds the overlay with the interpreted config", async () => {
    const config: OverlayConfig = {
      version: 1,
      columns: { id: "object", geometry: "geom", x: "x", y: "y" },
      classes: [{ sourceColumn: "marker_positive_cd4", label: "cd4", mode: "boolean" }],
    };
    vi.mocked(getOverlaySchema).mockResolvedValue({
      schema: [],
      config,
    });
    const onOverlayAdd = vi.fn();

    renderAddOverlay(onOverlayAdd);
    screen.getByRole("button", { name: "pick" }).click();

    await vi.waitFor(() => {
      expect(onOverlayAdd).toHaveBeenCalledTimes(1);
    });
    expect(onOverlayAdd).toHaveBeenCalledWith({
      "my-conn/data/cells.parquet": { markers: {}, config },
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "success",
        message: expect.stringContaining("cells.parquet"),
      }),
    );
  });

  test("warms the SQL engine with its geometry extension when the picker opens", async () => {
    renderAddOverlay();

    await vi.waitFor(() => {
      expect(warmDuckDbEngine).toHaveBeenCalledWith(true);
    });
  });

  test("does not warm for the CSV conversion picker", async () => {
    renderAddOverlay(undefined, "csv");

    // The idle callback is scheduled, not immediate; give it a turn to fire.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(warmDuckDbEngine).not.toHaveBeenCalled();
  });

  test("still adds the overlay and surfaces one actionable error when no mapping is viable", async () => {
    vi.mocked(getOverlaySchema).mockResolvedValue({ schema: [], config: null });
    const onOverlayAdd = vi.fn();

    renderAddOverlay(onOverlayAdd);
    screen.getByRole("button", { name: "pick" }).click();

    await vi.waitFor(() => {
      expect(onOverlayAdd).toHaveBeenCalledTimes(1);
    });
    expect(onOverlayAdd).toHaveBeenCalledWith({
      "my-conn/data/cells.parquet": { markers: {}, config: null },
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", message: expect.stringContaining("Configure") }),
    );
  });

  test("still adds the overlay when introspection throws", async () => {
    vi.mocked(getOverlaySchema).mockRejectedValue(new Error("network down"));
    const onOverlayAdd = vi.fn();

    renderAddOverlay(onOverlayAdd);
    screen.getByRole("button", { name: "pick" }).click();

    await vi.waitFor(() => {
      expect(onOverlayAdd).toHaveBeenCalledTimes(1);
    });
    expect(onOverlayAdd).toHaveBeenCalledWith({
      "my-conn/data/cells.parquet": { markers: {}, config: null },
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: expect.stringContaining("network down"),
      }),
    );
  });
});

describe("AddOverlay default connection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lockedStore.connections = [];
    listedConnections.connections = {
      "conn-locked": { id: "conn-locked" },
      "conn-2": { id: "conn-2" },
    };
  });

  test("defaults to the first browsable connection, never a locked one", () => {
    lockedStore.connections = [{ id: "conn-locked" }];

    renderAddOverlay();

    // The picker reuses ConnectionTree, so the default pick is what decides
    // whether a locked bucket can be listed at all.
    expect(screen.getByTestId("tree")).toHaveAttribute("data-selected", "conn-2");
  });

  test("falls back to the first connection when every row is locked", () => {
    lockedStore.connections = [{ id: "conn-locked" }, { id: "conn-2" }];

    renderAddOverlay();

    expect(screen.getByTestId("tree")).toHaveAttribute("data-selected", "conn-locked");
  });

  afterEach(() => {
    listedConnections.connections = { "my-conn": { id: "my-conn" } };
  });
});

describe("AddOverlay CSV conversion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("refuses to start a conversion on a read-only connection", () => {
    storeState["my-conn"] = { id: "my-conn", provider: { accessLevel: "read-only" } };

    renderAddOverlay(undefined, "csv");

    screen.getByRole("button", { name: "pick" }).click();

    expect(convertCsvToParquet).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: expect.stringContaining("read-only"),
      }),
    );
    storeState["my-conn"] = { id: "my-conn", provider: { accessLevel: "annotate" } };
  });
});
