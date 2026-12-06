import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import { ConnectionStatusIndicator } from "../ConnectionStatusIndicator";
import type { BucketPolicyStatus } from "~/.generated/client";
import mock from "~/utils/__tests__/__mocks__";
import { useConnectionsStore } from "~/utils/connectionsStore/useConnectionsStore";

const setConnection = (
  overrides: Partial<{
    status: "connected" | "error" | "loading";
    statusMessage: string | undefined;
    locked: { id: string; message?: string } | undefined;
    bucketPolicyStatus: BucketPolicyStatus;
  }>,
) => {
  useConnectionsStore.setState({
    connections: {
      "conn-a": {
        connectionConfig: mock.connectionConfig({
          id: "conn-a",
          ...(overrides.bucketPolicyStatus
            ? { bucketPolicyStatus: overrides.bucketPolicyStatus }
            : {}),
        }),
        credentials: mock.credentials(),
        status: overrides.status ?? "connected",
        statusMessage: overrides.statusMessage,
      },
    },
    lockedConnections: overrides.locked ? [overrides.locked] : [],
  });
};

describe("ConnectionStatusIndicator", () => {
  test("a browsable connection shows the status dot with status and policy in the tooltip", () => {
    setConnection({ status: "connected", bucketPolicyStatus: "applied" });

    render(<ConnectionStatusIndicator connectionId="conn-a" />);

    const indicator = screen.getByRole("img", { name: /Connected · Bucket policy applied/ });
    expect(indicator).toBeInTheDocument();
    expect(indicator.querySelector("svg")).toBeNull();
  });

  test("a status message overrides the generic label in the tooltip", () => {
    setConnection({ status: "error", statusMessage: "STS assume failed" });

    render(<ConnectionStatusIndicator connectionId="conn-a" />);

    expect(
      screen.getByRole("img", { name: /STS assume failed · No bucket policy/ }),
    ).toBeInTheDocument();
  });

  test("a locked connection shows the lock icon, still colored by its status", () => {
    setConnection({ status: "connected", locked: { id: "conn-a" }, bucketPolicyStatus: "drifted" });

    render(<ConnectionStatusIndicator connectionId="conn-a" />);

    const indicator = screen.getByRole("img", {
      name: /Locked — your organization needs a paid plan to browse it · Connected · Bucket policy drifted/,
    });
    expect(indicator.querySelector("svg")).not.toBeNull();
  });

  test("the lock reason comes from the gate when it carries one", () => {
    setConnection({
      status: "connected",
      locked: { id: "conn-a", message: "Upgrade plan to browse" },
      bucketPolicyStatus: "none",
    });

    render(<ConnectionStatusIndicator connectionId="conn-a" />);

    expect(
      screen.getByRole("img", { name: /Upgrade plan to browse · Connected · No bucket policy/ }),
    ).toBeInTheDocument();
  });

  test("an unknown policy value falls back to the none label", () => {
    setConnection({ status: "connected", bucketPolicyStatus: "garbage" as BucketPolicyStatus });

    render(<ConnectionStatusIndicator connectionId="conn-a" />);

    expect(screen.getByRole("img", { name: /Connected · No bucket policy/ })).toBeInTheDocument();
  });
});
