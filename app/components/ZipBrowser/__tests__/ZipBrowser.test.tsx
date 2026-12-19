import { render, screen, waitFor } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { archiveFromEntries } from "./archiveFixture";
import { ZipBrowser } from "../ZipBrowser";
import mock from "~/utils/__tests__/__mocks__";
import { useConnectionsStore } from "~/utils/connectionsStore/useConnectionsStore";
import type { SignedFetch } from "~/utils/signedFetch";

const ARCHIVE = zipSync(
  {
    "README.md": strToU8("# Results bundle\n"),
    "reports/summary.csv": strToU8("slide,cells\nUSL-2024-58461-3,1234\n"),
    "scan-report.pdf": strToU8("%PDF-1.4 minimal"),
  },
  { level: 6, mtime: new Date("2026-01-01T00:00:00Z") },
);

/** Signed-fetch stub serving the fixture archive: HEAD + ranged GETs. */
function makeSignedFetch(archive: Uint8Array = ARCHIVE, headStatus = 200): SignedFetch {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers.Range === undefined) {
      return new Response(null, {
        status: headStatus,
        headers: { "Content-Length": String(archive.length) },
      });
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
    const start = match ? Number(match[1]) : 0;
    const end = match ? Math.min(Number(match[2]), archive.length - 1) : archive.length - 1;
    return new Response(archive.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${archive.length}` },
    });
  }) as unknown as SignedFetch;
}

const seedConnection = () => {
  useConnectionsStore.setState({
    connections: {
      "aws-test-bucket": {
        connectionConfig: mock.connectionConfig(),
        credentials: mock.credentials(),
      } as never,
    },
  });
};

describe("ZipBrowser", () => {
  beforeEach(() => {
    seedConnection();
  });

  test("lists the member tree and archive summary from ranged reads", async () => {
    render(
      <ZipBrowser
        resourceId="aws-test-bucket/results-bundle.zip"
        signedFetch={makeSignedFetch()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("tree", { name: "Archive contents" })).toBeInTheDocument();
    });
    expect(screen.getByText("README.md")).toBeInTheDocument();
    expect(screen.getByText("reports")).toBeInTheDocument();
    // Directories start collapsed — expand reports to reveal its member.
    screen.getByText("reports").click();
    expect(await screen.findByText("summary.csv")).toBeInTheDocument();
    expect(await screen.findByText("3 members", { exact: false })).toBeInTheDocument();

    // Roving tabindex: exactly one tree row is reachable by Tab.
    const reachableRows = screen
      .getAllByRole("treeitem")
      .filter((row) => row.getAttribute("tabindex") === "0");
    expect(reachableRows).toHaveLength(1);
  });

  test("extracts and renders a markdown member on selection", async () => {
    render(
      <ZipBrowser
        resourceId="aws-test-bucket/results-bundle.zip"
        signedFetch={makeSignedFetch()}
      />,
    );

    const readme = await screen.findByText("README.md");
    readme.click();

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Results bundle" })).toBeInTheDocument();
    });
  });

  test("an unsupported member type shows a clean state, never garbage", async () => {
    render(
      <ZipBrowser
        resourceId="aws-test-bucket/results-bundle.zip"
        signedFetch={makeSignedFetch()}
      />,
    );

    const pdfMember = await screen.findByText("scan-report.pdf");
    pdfMember.click();

    await waitFor(() => {
      expect(screen.getByText("Unsupported member type.")).toBeInTheDocument();
    });
    expect(screen.getByText(/PDF files cannot be previewed/)).toBeInTheDocument();
  });

  test("shows the cannot-be-browsed state for an encrypted archive", async () => {
    const archive = archiveFromEntries([{ name: "secret.txt", flags: 0b1 }]);
    render(
      <ZipBrowser resourceId="aws-test-bucket/secret.zip" signedFetch={makeSignedFetch(archive)} />,
    );

    await waitFor(() => {
      expect(screen.getByText("This archive cannot be browsed.")).toBeInTheDocument();
    });
    expect(screen.getByText(/Password-protected/)).toBeInTheDocument();
  });

  test("shows the error state with Retry when the object is unreadable", async () => {
    const failing: SignedFetch = vi.fn(
      async () => new Response("nope", { status: 403 }),
    ) as unknown as SignedFetch;
    render(<ZipBrowser resourceId="aws-test-bucket/results-bundle.zip" signedFetch={failing} />);

    await waitFor(() => {
      expect(screen.getByText("Error loading archive")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
