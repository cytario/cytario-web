import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";

import { sampleColumns, sampleRows } from "./fixtures";
import { useVirtualizerMock, VIRTUALIZED_ROWS } from "./virtualizerMock";
import { DataGrid } from "../DataGrid";
import { ROW_HEIGHT } from "../DataGridTable";
import { getParquetTopLevelSchema } from "../getParquetSchema";
import {
  getGridSchema,
  materializeDataset,
  readDatasetPage,
  resolveDataset,
  runGridQuery,
} from "../gridConnection";

vi.mock("@tanstack/react-virtual", () => ({ useVirtualizer: useVirtualizerMock }));

vi.mock("../getParquetSchema", () => ({
  getParquetTopLevelSchema: vi.fn(),
}));

vi.mock("../gridConnection", () => ({
  getGridSchema: vi.fn(),
  materializeDataset: vi.fn(),
  readDatasetPage: vi.fn(),
  readQueryPage: vi.fn(),
  resolveDataset: vi.fn(),
  runGridQuery: vi.fn(),
}));

vi.mock("~/hooks/useModal", () => ({
  useModal: () => ({ openModal: vi.fn(), closeModal: vi.fn() }),
}));

const resourceId = "conn-1/results.parquet";

const datasetPage = (rows: Record<string, unknown>[]) => ({ rows });

const prepareReadyGrid = () => {
  vi.mocked(resolveDataset).mockReturnValue({
    resourceId,
    s3Uri: "s3://bucket/results.parquet",
    fileType: "Parquet",
    sourceSql: "read_parquet('s3://bucket/results.parquet')",
  });
  vi.mocked(getParquetTopLevelSchema).mockResolvedValue(sampleColumns);
  vi.mocked(getGridSchema).mockResolvedValue({
    columns: sampleColumns,
    totalRows: 593005,
    fileSizeBytes: 41_800_000,
  });
  vi.mocked(materializeDataset).mockResolvedValue(593005);
  vi.mocked(readDatasetPage).mockResolvedValue(datasetPage(sampleRows));
};

const renderGrid = () =>
  render(
    <StrictMode>
      <DataGrid resourceId={resourceId} />
    </StrictMode>,
  );

const headerButton = (name: string) => screen.getByRole("button", { name });

const findHeader = (name: RegExp) => screen.getByRole("columnheader", { name });

const lastFilters = () =>
  (vi.mocked(materializeDataset).mock.calls.at(-1)?.[1] as { filters: unknown }).filters;

describe("DataGrid virtualization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  test("the table is virtualized over the loaded rows", async () => {
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    await waitFor(() => expect(useVirtualizerMock).toHaveBeenCalled());
    const options = useVirtualizerMock.mock.calls.at(-1)?.[0];
    expect(options?.count).toBe(sampleRows.length);
    expect(options?.estimateSize()).toBe(ROW_HEIGHT);
  });

  test("only the virtual window becomes DOM, sized by the total", async () => {
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });
    await screen.findByText("83581");

    const body = screen.getAllByRole("row")[1].parentElement;
    expect(body).toHaveStyle({ height: `${sampleRows.length * ROW_HEIGHT}px` });
    expect(within(body as HTMLElement).getAllByRole("row")).toHaveLength(
      Math.min(sampleRows.length, VIRTUALIZED_ROWS),
    );
  });

  test("virtual rows carry a translate offset instead of stacking", async () => {
    renderGrid();
    await screen.findByText("83581");

    const dataRows = screen.getAllByRole("row").slice(1);
    expect(dataRows[0]).toHaveStyle({ transform: "translateY(0px)" });
    expect(dataRows[1]).toHaveStyle({ transform: `translateY(${ROW_HEIGHT}px)` });
  });
});

describe("DataGrid sorting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  test("first header click sorts ascending and marks aria-sort", async () => {
    const user = userEvent.setup();
    renderGrid();

    await screen.findByRole("table", { name: "Dataset rows" });
    await user.click(headerButton("object"));

    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "ascending"));
    await waitFor(() =>
      expect(materializeDataset).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ sort: { columnId: "object", direction: "asc" } }),
        expect.any(String),
      ),
    );
  });

  test("second click flips to descending, and page one is re-read from offset zero", async () => {
    const user = userEvent.setup();
    renderGrid();

    await screen.findByRole("table", { name: "Dataset rows" });
    await user.click(headerButton("object"));
    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "ascending"));

    await user.click(headerButton("object"));
    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "descending"));
    await waitFor(() =>
      expect(materializeDataset).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ sort: { columnId: "object", direction: "desc" } }),
        expect.any(String),
      ),
    );

    expect(readDatasetPage).toHaveBeenCalledWith(expect.anything(), 0, 100);
  });

  test("an unsortable column omits aria-sort and a sort button", async () => {
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    const structHeader = screen.getByRole("columnheader", { name: /bbox/ });
    expect(structHeader).not.toHaveAttribute("aria-sort");
    expect(within(structHeader).queryByRole("button", { name: "bbox" })).toBeNull();
  });

  test("clearing the sort removes aria-sort", async () => {
    const user = userEvent.setup();
    renderGrid();

    await screen.findByRole("table", { name: "Dataset rows" });
    await user.click(headerButton("object"));
    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "ascending"));

    await user.click(screen.getByRole("button", { name: "Clear sorting" }));
    await waitFor(() => expect(findHeader(/object/)).not.toHaveAttribute("aria-sort"));
  });

  test("rows keep the order DuckDB returned (no client-side re-sort)", async () => {
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });
    await screen.findByText("83581");

    const dataRows = screen.getAllByRole("row").slice(1);
    expect(within(dataRows[0]).getByText("83581")).toBeInTheDocument();
    expect(within(dataRows[1]).getByText("83588")).toBeInTheDocument();
  });
});

describe("DataGrid concurrency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  test("a superseded response never replaces the newer rows", async () => {
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });
    await waitFor(() => expect(materializeDataset).toHaveBeenCalled());

    let resolveStale: (value: { rows: Record<string, unknown>[] }) => void = () => {};
    const stale = new Promise<{ rows: Record<string, unknown>[] }>((resolve) => {
      resolveStale = resolve;
    });

    // The first sort's page read hangs; the second resolves immediately. The
    // stale response must be dropped by the epoch guard, not applied late.
    vi.mocked(readDatasetPage).mockReset();
    vi.mocked(readDatasetPage)
      .mockReturnValueOnce(stale)
      .mockResolvedValue(
        datasetPage([{ object: 593004n, x: 2, bbox: null, marker_positive_cd3: true }]),
      );

    await user.click(headerButton("object"));
    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "ascending"));
    await user.click(headerButton("object"));
    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "descending"));

    await waitFor(() => expect(screen.getByText("593004")).toBeInTheDocument());

    resolveStale({ rows: [{ object: 111n, x: 1, bbox: null, marker_positive_cd3: false }] });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.getByText("593004")).toBeInTheDocument();
    expect(screen.queryByText("111")).toBeNull();
  });
});

describe("DataGrid filters", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  test("a boolean column offers true/false/any and pushes the filter down", async () => {
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    await user.click(screen.getByRole("button", { name: "Filter by cd3" }));

    expect(screen.getByRole("radio", { name: "True" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "False" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Any" })).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "True" }));

    await waitFor(
      () =>
        expect(lastFilters()).toEqual([
          { column: "marker_positive_cd3", filter: { kind: "boolean", value: "true" } },
        ]),
      { timeout: 3000 },
    );
  });

  test("a numeric filter composes and Clear all filters drops every filter", async () => {
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    await user.click(screen.getByRole("button", { name: "Filter by x" }));
    await user.type(screen.getByRole("spinbutton", { name: "Filter value for x" }), "100");

    await waitFor(
      () =>
        expect(lastFilters()).toEqual([
          { column: "x", filter: { kind: "number", operator: "=", value: "100" } },
        ]),
      { timeout: 3000 },
    );

    // Escape closes the filter popover, which otherwise traps the next click.
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Clear all filters" }));

    await waitFor(() => expect(lastFilters()).toEqual([]), { timeout: 3000 });
  });
});

describe("DataGrid SQL query mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  const openSqlToolbar = async (user: ReturnType<typeof userEvent.setup>) => {
    await screen.findByRole("table", { name: "Dataset rows" });
    await user.click(screen.getByRole("button", { name: /Query this dataset \(SQL\)/ }));
  };

  test("a scalar result renders as a summary line, not a table row", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue({
      columns: [{ name: "count_star()", type: "BIGINT" }],
      rows: [{ "count_star()": 32804n }],
      totalRows: 1,
    });

    renderGrid();
    await openSqlToolbar(user);

    await user.type(
      screen.getByRole("textbox", { name: "SQL query" }),
      "SELECT COUNT(*) FROM data WHERE marker_positive_cd3 = true",
    );
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    // The raw value, ungrouped, and no table at all.
    expect(await screen.findByText("Result: 32804")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Query result" })).toBeNull();
  });

  test("a tabular query result renders in the grid without the __rn ordinal", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue({
      columns: [
        { name: "object", type: "BIGINT" },
        { name: "x", type: "DOUBLE" },
      ],
      rows: [{ object: 5n, x: 4099 }],
      totalRows: 1,
    });

    renderGrid();
    await openSqlToolbar(user);

    await user.type(
      screen.getByRole("textbox", { name: "SQL query" }),
      "SELECT object, x FROM data",
    );
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    await screen.findByRole("table", { name: "Query result" });
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["#", "object", "x"]);

    // The rank column numbers the row; it never shows a null ordinal.
    const firstDataRow = screen.getAllByRole("row")[1];
    expect(within(firstDataRow).getByText("1")).toBeInTheDocument();
    expect(within(firstDataRow).queryByText("null")).toBeNull();
    // A DOUBLE cell stays visibly a double.
    expect(within(firstDataRow).getByText("4099.0")).toBeInTheDocument();
  });

  test("a leaked internal ordinal column is never shown to the user", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue({
      columns: [
        { name: "__rn", type: "BIGINT" },
        { name: "object", type: "BIGINT" },
      ],
      rows: [{ object: 5n }],
      totalRows: 1,
    });

    renderGrid();
    await openSqlToolbar(user);

    await user.type(screen.getByRole("textbox", { name: "SQL query" }), "SELECT object FROM data");
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    await screen.findByRole("table", { name: "Query result" });
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["#", "object"]);
    expect(headers).not.toContain("__rn");
  });

  test("the metadata lines describe the query result, with correct pluralisation", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue({
      columns: [{ name: "object", type: "BIGINT" }],
      rows: [{ object: 5n }],
      totalRows: 1,
    });

    renderGrid();
    await openSqlToolbar(user);

    await user.type(screen.getByRole("textbox", { name: "SQL query" }), "SELECT object FROM data");
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    expect(await screen.findByText("1 row · 1 column in the query result")).toBeInTheDocument();
    expect(screen.getByText("1 row")).toBeInTheDocument();
    expect(screen.queryByText(/41.81 MB|41,800,000/)).toBeNull();
  });

  test("a query error keeps the entered text and offers Retry", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockRejectedValue(
      new Error(
        `Binder Error: Referenced column "cd3" not found in FROM clause!\nLINE 1: SELECT cd3`,
      ),
    );

    renderGrid();
    await openSqlToolbar(user);

    const query = "SELECT cd3 FROM data";
    await user.type(screen.getByRole("textbox", { name: "SQL query" }), query);
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((alert) => alert.textContent?.includes('Column "cd3" does not exist'))).toBe(
      true,
    );
    expect(screen.getByRole("textbox", { name: "SQL query" })).toHaveValue(query);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  test("a disallowed statement is rejected before it reaches the engine", async () => {
    const user = userEvent.setup();
    renderGrid();
    await openSqlToolbar(user);

    await user.type(screen.getByRole("textbox", { name: "SQL query" }), "DELETE FROM data");
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((alert) => alert.textContent?.includes("not allowed here"))).toBe(true);
    expect(runGridQuery).not.toHaveBeenCalled();
  });

  test("an empty result renders the empty state, not an error", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue({
      columns: [{ name: "object", type: "BIGINT" }],
      rows: [],
      totalRows: 0,
    });

    renderGrid();
    await openSqlToolbar(user);

    await user.type(
      screen.getByRole("textbox", { name: "SQL query" }),
      "SELECT object FROM data WHERE object < 0",
    );
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    expect(await screen.findByText("The query returned no rows")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("query mode offers a way back to the full dataset", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue({
      columns: [{ name: "object", type: "BIGINT" }],
      rows: [{ object: 5n }],
      totalRows: 1,
    });

    renderGrid();
    await openSqlToolbar(user);

    await user.type(screen.getByRole("textbox", { name: "SQL query" }), "SELECT object FROM data");
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    await user.click(await screen.findByRole("button", { name: "Back to full dataset" }));
    expect(await screen.findByRole("table", { name: "Dataset rows" })).toBeInTheDocument();
  });
});

describe("DataGrid states", () => {
  test("an initial load failure shows a retryable error", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    vi.mocked(getParquetTopLevelSchema).mockRejectedValue(new Error("access denied"));

    renderGrid();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this dataset: access denied");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  test("a failed refetch keeps the rows and marks them stale", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    vi.mocked(materializeDataset).mockRejectedValue(new Error("network down"));
    const user = userEvent.setup();
    await user.click(headerButton("object"));

    expect(await screen.findByText(/Could not refresh this view/)).toBeInTheDocument();
    expect(screen.getByText("The rows below are stale.")).toBeInTheDocument();
    expect(screen.getByRole("table", { name: "Dataset rows" })).toBeInTheDocument();
  });

  test("announces the sort result through a live region", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    const user = userEvent.setup();
    await user.click(headerButton("object"));

    const status = screen.getByRole("status");
    await waitFor(() =>
      expect(status).toHaveTextContent("Sorted by object, ascending. 593,005 rows."),
    );
  });
});
