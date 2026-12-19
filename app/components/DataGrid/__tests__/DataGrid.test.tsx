import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";

import { sampleColumns, sampleRows } from "./fixtures";
import { useVirtualizerMock, VIRTUALIZED_ROWS } from "./virtualizerMock";
import { DataGrid } from "../DataGrid";
import { ROW_HEIGHT } from "../DataGridTable";
import {
  getGridSchema,
  materializeDataset,
  readDatasetPage,
  resolveDataset,
  runGridQuery,
} from "../gridConnection";

vi.mock("@tanstack/react-virtual", () => ({ useVirtualizer: useVirtualizerMock }));

vi.mock("../gridConnection", () => ({
  getGridSchema: vi.fn(),
  materializeDataset: vi.fn(),
  readDatasetPage: vi.fn(),
  readQueryPage: vi.fn(),
  resolveDataset: vi.fn(),
  runGridQuery: vi.fn(),
}));

vi.mock("~/utils/fileType", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/utils/fileType")>();
  return { ...actual, getFileType: (resourceId: string) => actual.getFileType(resourceId) };
});

vi.mock("~/hooks/useModal", () => ({
  useModal: () => ({ openModal: vi.fn(), closeModal: vi.fn() }),
}));

const resourceId = "conn-1/results.parquet";

const datasetRef = {
  resourceId,
  s3Uri: "s3://bucket/results.parquet",
  fileType: "Parquet",
  sourceSql: "read_parquet('s3://bucket/results.parquet')",
  ordinal: "__rn",
};

/** Query results carry the ordinal their own columns resolved to. */
const queryResult = (result: {
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  totalRows: number;
  ordinal?: string;
}) => ({ ...result, ordinal: result.ordinal ?? "__rn" });

const datasetPage = (rows: Record<string, unknown>[]) => ({ rows });

const prepareReadyGrid = () => {
  vi.mocked(resolveDataset).mockReturnValue(datasetRef);
  vi.mocked(getGridSchema).mockResolvedValue({
    columns: sampleColumns,
    totalRows: 593005,
    fileSizeBytes: 41_800_000,
    dataset: datasetRef,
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

describe("DataGrid virtualization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  test("the table is virtualized over the loaded rows", async () => {
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    await waitFor(() => expect(useVirtualizerMock).toHaveBeenCalled());
    // The maximum observed count, not the last call: React's render order is
    // not a guarantee, and an at(-1) assertion flakes intermittently.
    const observedCounts = useVirtualizerMock.mock.calls.map((call) => call[0].count);
    expect(Math.max(...observedCounts)).toBe(sampleRows.length);
    expect(useVirtualizerMock.mock.calls[0][0].estimateSize()).toBe(ROW_HEIGHT);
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

describe("DataGrid keyboard operation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  test("a sort header is operable by keyboard alone", async () => {
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    const header = headerButton("object");
    header.focus();
    expect(header).toHaveFocus();

    await user.keyboard("{Enter}");
    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "ascending"));

    await user.keyboard("{Enter}");
    await waitFor(() => expect(findHeader(/object/)).toHaveAttribute("aria-sort", "descending"));
  });

  test("Escape closes the filter menu and returns focus to its trigger", async () => {
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    const trigger = screen.getByRole("button", { name: "Filter by cd3" });
    trigger.focus();
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("radio", { name: "True" })).toBeInTheDocument();

    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("radio", { name: "True" })).toBeNull());
    expect(trigger).toHaveFocus();
  });
});

describe("DataGrid infinite scroll", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareReadyGrid();
  });

  test("two scroll events while a page is in flight fetch it once", async () => {
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });
    // Scrolling is only meaningful once the first page has landed.
    await screen.findByText("83581");

    vi.mocked(materializeDataset).mockResolvedValue(593005);
    let resolvePage: (value: { rows: Record<string, unknown>[] }) => void = () => {};
    vi.mocked(readDatasetPage).mockReturnValueOnce(
      new Promise<{ rows: Record<string, unknown>[] }>((resolve) => {
        resolvePage = resolve;
      }) as never,
    );

    const scroller = document.querySelector(".h-full.overflow-auto") as HTMLElement;
    expect(scroller).not.toBeNull();
    const before = vi.mocked(readDatasetPage).mock.calls.length;

    scroller.dispatchEvent(new Event("scroll"));
    scroller.dispatchEvent(new Event("scroll"));

    expect(vi.mocked(readDatasetPage).mock.calls.length - before).toBe(1);

    resolvePage({ rows: sampleRows });
  });
});

describe("DataGrid CSV", () => {
  test("a CSV dataset loads rather than failing schema extraction", async () => {
    vi.clearAllMocks();
    const csvId = "conn-1/results.csv";
    const csvRef = {
      resourceId: csvId,
      s3Uri: "s3://bucket/results.csv",
      fileType: "CSV",
      sourceSql: "read_csv_auto('s3://bucket/results.csv', comment = '#')",
      ordinal: "__rn",
    };
    vi.mocked(resolveDataset).mockReturnValue(csvRef);
    vi.mocked(getGridSchema).mockResolvedValue({
      columns: sampleColumns,
      totalRows: 3,
      fileSizeBytes: null,
      dataset: csvRef,
    });
    vi.mocked(materializeDataset).mockResolvedValue(3);
    vi.mocked(readDatasetPage).mockResolvedValue(datasetPage(sampleRows));

    render(<DataGrid resourceId={csvId} />);

    expect(await screen.findByRole("table", { name: "Dataset rows" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/CSV files are slow to query/)).toBeInTheDocument();
  });

  test("the convert affordance stays reachable when a CSV fails to load", async () => {
    vi.clearAllMocks();
    vi.mocked(resolveDataset).mockReturnValue({
      resourceId: "conn-1/broken.csv",
      s3Uri: "s3://bucket/broken.csv",
      fileType: "CSV",
      sourceSql: "read_csv_auto('s3://bucket/broken.csv')",
      ordinal: "__rn",
    });
    vi.mocked(getGridSchema).mockRejectedValue(new Error("bad header"));

    render(<DataGrid resourceId="conn-1/broken.csv" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("bad header");
    expect(screen.getByRole("button", { name: "Convert to Parquet" })).toBeInTheDocument();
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
        expect(materializeDataset).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            filters: [
              { column: "marker_positive_cd3", filter: { kind: "boolean", value: "true" } },
            ],
          }),
          expect.any(String),
        ),
      { timeout: 3000 },
    );
  });

  test("a numeric column offers the null test and pushes it down", async () => {
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    await user.click(screen.getByRole("button", { name: "Filter by x" }));

    const operator = screen.getByRole("combobox", { name: "Operator for x" });
    const options = within(operator)
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options).toEqual(["=", "≠", ">", "≥", "<", "≤", "between", "is empty", "is not empty"]);

    await user.selectOptions(operator, "is-null");

    await waitFor(
      () =>
        expect(materializeDataset).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            filters: [{ column: "x", filter: { kind: "number", operator: "is-null", value: "" } }],
          }),
          expect.any(String),
        ),
      { timeout: 3000 },
    );

    // The value inputs disappear: the null test takes no operand.
    expect(screen.queryByRole("spinbutton", { name: "Filter value for x" })).toBeNull();
  });

  test("a numeric filter composes and Clear all filters drops every filter", async () => {
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    await user.click(screen.getByRole("button", { name: "Filter by x" }));
    await user.type(screen.getByRole("spinbutton", { name: "Filter value for x" }), "100");

    await waitFor(
      () =>
        expect(materializeDataset).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            filters: [{ column: "x", filter: { kind: "number", operator: "=", value: "100" } }],
          }),
          expect.any(String),
        ),
      { timeout: 3000 },
    );

    // Escape closes the filter popover, which otherwise traps the next click.
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Clear all filters" }));

    await waitFor(
      () =>
        expect(materializeDataset).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ filters: [] }),
          expect.any(String),
        ),
      { timeout: 3000 },
    );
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
    vi.mocked(runGridQuery).mockResolvedValue(
      queryResult({
        columns: [{ name: "count_star()", type: "BIGINT" }],
        rows: [{ "count_star()": 32804n }],
        totalRows: 1,
      }),
    );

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
    vi.mocked(runGridQuery).mockResolvedValue(
      queryResult({
        columns: [
          { name: "object", type: "BIGINT" },
          { name: "x", type: "DOUBLE" },
        ],
        rows: [{ object: 5n, x: 4099 }],
        totalRows: 1,
      }),
    );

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

  test("a query result column literally called __rn is shown to the user", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue(
      queryResult({
        columns: [
          { name: "__rn", type: "BIGINT" },
          { name: "object", type: "BIGINT" },
        ],
        rows: [{ __rn: 7, object: 5n }],
        totalRows: 1,
        ordinal: "__rn_",
      }),
    );

    renderGrid();
    await openSqlToolbar(user);

    await user.type(
      screen.getByRole("textbox", { name: "SQL query" }),
      `SELECT 7 AS "__rn", object FROM data`,
    );
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    await screen.findByRole("table", { name: "Query result" });
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    // The internal ordinal is excluded by the page projection, so a name here
    // is the user's own column and hiding it would be data loss.
    expect(headers).toEqual(["#", "__rn", "object"]);

    const firstDataRow = screen.getAllByRole("row")[1];
    expect(within(firstDataRow).getByText("7")).toBeInTheDocument();
  });

  test("the metadata lines describe the query result, with correct pluralisation", async () => {
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue(
      queryResult({
        columns: [{ name: "object", type: "BIGINT" }],
        rows: [{ object: 5n }],
        totalRows: 1,
      }),
    );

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
    vi.mocked(runGridQuery).mockResolvedValue(
      queryResult({
        columns: [{ name: "object", type: "BIGINT" }],
        rows: [],
        totalRows: 0,
      }),
    );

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
    vi.mocked(runGridQuery).mockResolvedValue(
      queryResult({
        columns: [{ name: "object", type: "BIGINT" }],
        rows: [{ object: 5n }],
        totalRows: 1,
      }),
    );

    renderGrid();
    await openSqlToolbar(user);

    await user.type(screen.getByRole("textbox", { name: "SQL query" }), "SELECT object FROM data");
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    await user.click(await screen.findByRole("button", { name: "Back to full dataset" }));
    expect(await screen.findByRole("table", { name: "Dataset rows" })).toBeInTheDocument();
  });
});

describe("DataGrid ordinal column", () => {
  test("a dataset column literally called __rn is displayed", async () => {
    vi.clearAllMocks();
    const collidingRef = { ...datasetRef, ordinal: "__rn_" };
    vi.mocked(resolveDataset).mockReturnValue(collidingRef);
    vi.mocked(getGridSchema).mockResolvedValue({
      columns: [
        { name: "__rn", type: "BIGINT" },
        { name: "x", type: "DOUBLE" },
      ],
      totalRows: 2,
      fileSizeBytes: null,
      dataset: collidingRef,
    });
    vi.mocked(materializeDataset).mockResolvedValue(2);
    vi.mocked(readDatasetPage).mockResolvedValue(
      datasetPage([
        { __rn: 10, x: 1.5 },
        { __rn: 9, x: 2.5 },
      ]),
    );

    renderGrid();
    await screen.findByText("10");

    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    // The page projection already drops the resolved ordinal (`__rn_`), so this
    // name is the file's own column and is not data loss.
    expect(headers).toEqual(["#", "__rn", "x"]);
    expect(within(screen.getAllByRole("row")[1]).getByText("10")).toBeInTheDocument();
  });
});

describe("DataGrid states", () => {
  test("an initial load failure shows a retryable error", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    vi.mocked(getGridSchema).mockRejectedValue(new Error("access denied"));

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

  test("the counter uses the documented unfiltered and filtered wording", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    const user = userEvent.setup();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    // Two rows are loaded out of the file's 593,005.
    await waitFor(() =>
      expect(screen.getByText("Showing 1–2 of 593,005 rows")).toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: "Filter by cd3" }));
    await user.click(screen.getByRole("radio", { name: "True" }));

    vi.mocked(materializeDataset).mockResolvedValue(137635);
    await waitFor(
      () =>
        expect(
          screen.getByText("Showing 1–2 of 137,635 filtered rows (of 593,005)"),
        ).toBeInTheDocument(),
      { timeout: 3000 },
    );
  });

  test("the empty state waits for the first page to actually arrive", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    vi.mocked(materializeDataset).mockResolvedValue(0);

    let resolvePage: (value: { rows: Record<string, unknown>[] }) => void = () => {};
    vi.mocked(readDatasetPage).mockReturnValueOnce(
      new Promise<{ rows: Record<string, unknown>[] }>((resolve) => {
        resolvePage = resolve;
      }) as never,
    );

    renderGrid();

    // While the first page is in flight the grid is busy, not empty.
    const table = await screen.findByRole("table", { name: "Dataset rows" });
    expect(screen.queryByText("No rows to show")).toBeNull();
    expect(screen.queryByText("This dataset is empty.")).toBeNull();
    await waitFor(() => expect(table.closest("[aria-busy]")).toHaveAttribute("aria-busy", "true"));

    resolvePage({ rows: [] });

    // …and the empty state appears only once zero rows have really arrived.
    expect(await screen.findByText("No rows to show")).toBeInTheDocument();
    expect(screen.getByText("This dataset is empty.")).toBeInTheDocument();
  });

  test("a first-materialization failure shows the load error with Retry", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    vi.mocked(materializeDataset).mockRejectedValue(new Error("materialization failed"));

    renderGrid();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this dataset: materialization failed");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    // No stale-rows banner over an empty table.
    expect(screen.queryByText(/Could not refresh this view/)).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  test("a failed page read surfaces the error instead of an unhandled rejection", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });

    await screen.findByText("83581");

    vi.mocked(readDatasetPage).mockRejectedValue(new Error("page read failed"));
    const scroller = document.querySelector(".h-full.overflow-auto") as HTMLElement;
    scroller.dispatchEvent(new Event("scroll"));

    expect(await screen.findByText(/Could not refresh this view/)).toBeInTheDocument();
    expect(screen.getByText("page read failed")).toBeInTheDocument();
    // The rows already on screen stay readable.
    expect(screen.getByText("83581")).toBeInTheDocument();
  });

  test("a failed query page read surfaces the query error", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockResolvedValue(
      queryResult({
        columns: [{ name: "object", type: "BIGINT" }],
        rows: Array.from({ length: 100 }, (_unused, index) => ({ object: BigInt(index) })),
        totalRows: 500,
      }),
    );

    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });
    await user.click(screen.getByRole("button", { name: /Query this dataset \(SQL\)/ }));
    await user.type(screen.getByRole("textbox", { name: "SQL query" }), "SELECT object FROM data");
    await user.click(screen.getByRole("button", { name: "Run Query" }));
    await screen.findByRole("table", { name: "Query result" });

    const { readQueryPage } = await import("../gridConnection");
    vi.mocked(readQueryPage).mockRejectedValue(
      new Error("Catalog Error: Table with name data2 does not exist"),
    );
    const scroller = document.querySelector(".h-full.overflow-auto") as HTMLElement;
    scroller.dispatchEvent(new Event("scroll"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(`Table "data2" does not exist`);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  test("a query error is announced once, by the banner", async () => {
    vi.clearAllMocks();
    prepareReadyGrid();
    const user = userEvent.setup();
    vi.mocked(runGridQuery).mockRejectedValue(new Error("Binder Error: boom"));

    renderGrid();
    await screen.findByRole("table", { name: "Dataset rows" });
    await user.click(screen.getByRole("button", { name: /Query this dataset \(SQL\)/ }));
    await user.type(screen.getByRole("textbox", { name: "SQL query" }), "SELECT nope FROM data");
    await user.click(screen.getByRole("button", { name: "Run Query" }));

    expect(await screen.findAllByRole("alert")).toHaveLength(1);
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
