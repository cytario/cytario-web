import { ToastProvider } from "@cytario/design";
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, test, vi } from "vitest";

import { NodeLink } from "../NodeLink";
import { type TreeNode } from "~/components/DirectoryView/buildDirectoryTree";
import mock from "~/utils/__tests__/__mocks__";
import { useConnectionsStore } from "~/utils/connectionsStore/useConnectionsStore";

vi.mock("~/routes/favorites/useFavorite", () => ({
  useFavorite: () => ({ isFavorite: false, isPending: false, toggle: vi.fn() }),
}));

const bucketNode = (overrides: Partial<TreeNode> = {}): TreeNode => ({
  id: "conn-a/",
  connectionId: "conn-a",
  connectionName: "Conn A",
  type: "bucket",
  name: "Conn A",
  pathName: "",
  children: [],
  ...overrides,
});

const renderNode = (node: TreeNode) => {
  useConnectionsStore.setState({
    connections: {
      "conn-a": {
        connectionConfig: mock.connectionConfig({ id: "conn-a", name: "Conn A" }),
        credentials: mock.credentials(),
        status: "connected",
      },
    },
    lockedConnections: node.isLocked ? [{ id: "conn-a" }] : [],
  });

  const Stub = createRoutesStub([{ path: "/:org?/*", Component: () => <NodeLink node={node} /> }]);
  return render(
    <ToastProvider>
      <Stub initialEntries={["/org1"]} />
    </ToastProvider>,
  );
};

describe("NodeLink — gate-locked connection", () => {
  test("an unlocked bucket node is a link", () => {
    renderNode(bucketNode());

    expect(screen.getByRole("link", { name: /Conn A/ })).toBeInTheDocument();
    expect(screen.queryByText("Locked")).not.toBeInTheDocument();
  });

  test("a locked bucket node is not a link; the status indicator carries the lock", () => {
    renderNode(bucketNode({ isLocked: true }));

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText("Conn A")).toBeInTheDocument();
    // The lock lives on the status indicator's glyph and accessible label.
    expect(
      screen.getByRole("img", {
        name: /Locked — your organization needs a paid plan to browse it/,
      }),
    ).toBeInTheDocument();
    // The pill and its upgrade link are gone from the row.
    expect(screen.queryByText("Locked", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Upgrade plan to browse")).not.toBeInTheDocument();
  });

  test("a locked node keeps its actions menu so delete stays reachable", () => {
    renderNode(bucketNode({ isLocked: true }));

    expect(screen.getByRole("button", { name: "Actions for Conn A" })).toBeInTheDocument();
  });
});
