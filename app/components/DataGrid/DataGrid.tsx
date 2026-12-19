import { Banner, Button, Icon } from "@cytario/design";
import { filesize } from "filesize";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useTransition,
} from "react";

import { DataGridTable } from "./DataGridTable";
import { formatCellValue } from "./formatCellValue";
import type { ParquetColumn } from "./getParquetSchema";
import {
  getGridSchema,
  materializeDataset,
  readDatasetPage,
  readQueryPage,
  resolveDataset,
  runGridQuery,
} from "./gridConnection";
import type { DatasetRef } from "./gridConnection";
import {
  classifyStatement,
  describeQueryError,
  nextSort,
  normalizeFilters,
  queryStateKey,
} from "./gridQuery";
import type { GridFilter, GridSort } from "./gridQuery";
import { SqlInput } from "./SqlInput";
import { LoaderView } from "../Loader/LoaderView";
import { useModal } from "~/hooks/useModal";
import { getFileType } from "~/utils/fileType";
import { parseResourceId } from "~/utils/resourceId";

const PAGE_SIZE = 100;
const FILTER_DEBOUNCE_MS = 350;

interface DatasetState {
  columns: ParquetColumn[];
  totalRows: number;
  filteredRows: number;
  fileSizeBytes: number | null;
  rows: Record<string, unknown>[];
  /** Collision-free display-order ordinal for this file. */
  ordinal: string;
}

interface QueryState {
  columns: ParquetColumn[];
  rows: Record<string, unknown>[];
  totalRows: number;
  /** Display-order ordinal this result was materialized with. */
  ordinal: string;
  loadedPages: number;
  /** Set when the result is a single scalar — shown as a summary line. */
  scalarResult: string | null;
}

type GridState = {
  status: "loading" | "ready" | "loadError";
  loadError: string | null;
  refetchError: string | null;
  dataset: DatasetState | null;
  query: QueryState | null;
  queryError: { message: string; detail: string } | null;
  isQueryRunning: boolean;
  /** A materialize + first-page read is in flight; no rows have arrived yet. */
  isPageLoading: boolean;
  announcement: string;
};

type GridAction =
  | { type: "loadStart" }
  | { type: "loadError"; message: string }
  | {
      type: "datasetLoaded";
      columns: ParquetColumn[];
      totalRows: number;
      fileSizeBytes: number | null;
      ordinal: string;
    }
  | { type: "pageLoaded"; rows: Record<string, unknown>[]; filteredRows: number; replace: boolean }
  | { type: "pageLoadStart" }
  | { type: "refetchError"; message: string }
  | { type: "clearRefetchError" }
  | { type: "announce"; message: string }
  | { type: "queryStart" }
  | { type: "queryFailed"; message: string; detail: string }
  | {
      type: "queryLoaded";
      columns: ParquetColumn[];
      rows: Record<string, unknown>[];
      totalRows: number;
      ordinal: string;
      scalarResult: string | null;
    }
  | { type: "queryPageLoaded"; rows: Record<string, unknown>[] }
  | { type: "exitQuery" };

const initialState: GridState = {
  status: "loading",
  loadError: null,
  refetchError: null,
  dataset: null,
  query: null,
  queryError: null,
  isQueryRunning: false,
  isPageLoading: true,
  announcement: "",
};

/** A new `GridAction` becomes a compile error rather than a silent no-op. */
function assertNever(action: never): never {
  throw new Error(`Unhandled grid action: ${JSON.stringify(action)}`);
}

function gridReducer(state: GridState, action: GridAction): GridState {
  switch (action.type) {
    case "loadStart":
      return { ...state, status: "loading", loadError: null, isPageLoading: true };
    case "loadError":
      return { ...state, status: "loadError", loadError: action.message, isPageLoading: false };
    case "datasetLoaded":
      return {
        ...state,
        status: "ready",
        loadError: null,
        // The schema is known; its first page is not.
        isPageLoading: true,
        dataset: {
          columns: action.columns,
          totalRows: action.totalRows,
          filteredRows: action.totalRows,
          fileSizeBytes: action.fileSizeBytes,
          ordinal: action.ordinal,
          rows: [],
        },
      };
    case "pageLoadStart":
      return { ...state, isPageLoading: true };
    case "pageLoaded":
      if (!state.dataset) return state;
      return {
        ...state,
        refetchError: null,
        isPageLoading: false,
        dataset: {
          ...state.dataset,
          rows: action.replace ? action.rows : [...state.dataset.rows, ...action.rows],
          filteredRows: action.filteredRows,
        },
      };
    case "refetchError":
      return { ...state, refetchError: action.message, isPageLoading: false };
    case "clearRefetchError":
      return { ...state, refetchError: null };
    case "announce":
      return { ...state, announcement: action.message };
    case "queryStart":
      return { ...state, isQueryRunning: true, queryError: null };
    case "queryFailed":
      return {
        ...state,
        isQueryRunning: false,
        queryError: { message: action.message, detail: action.detail },
      };
    case "queryLoaded":
      return {
        ...state,
        isQueryRunning: false,
        queryError: null,
        query: {
          columns: action.columns,
          rows: action.rows,
          totalRows: action.totalRows,
          ordinal: action.ordinal,
          loadedPages: 1,
          scalarResult: action.scalarResult,
        },
      };
    case "queryPageLoaded":
      if (!state.query) return state;
      return {
        ...state,
        query: {
          ...state.query,
          rows: [...state.query.rows, ...action.rows],
          loadedPages: state.query.loadedPages + 1,
        },
      };
    case "exitQuery":
      return { ...state, query: null, queryError: null };
    default:
      return assertNever(action);
  }
}

const isComplexType = (type: string) =>
  /^(STRUCT|LIST|MAP|UNION)/i.test(type.trim()) || type.trim().endsWith("[]");

/**
 * A single value renders as a summary line instead of a one-cell table. The
 * value is deliberately ungrouped (`Result: 32804`, not `32,804`): it is the
 * raw result a reader copies or compares, not a row counter.
 */
function scalarResult(columns: ParquetColumn[], rows: Record<string, unknown>[]) {
  if (columns.length !== 1 || rows.length !== 1) return null;
  const [column] = columns;
  if (isComplexType(column.type)) return null;
  const value = rows[0][column.name];
  if (value === null || value === undefined) return "(no value)";
  return formatCellValue(value, column.type);
}

const formatCount = (value: number) => value.toLocaleString("en-US");

const pluralRows = (value: number) => `${formatCount(value)} ${value === 1 ? "row" : "rows"}`;

function rangeLabel(filteredRows: number, loadedRows: number, totalRows: number) {
  if (filteredRows === 0) return `No matching rows (of ${formatCount(totalRows)})`;
  const shown = Math.min(loadedRows, filteredRows);
  const isFiltered = filteredRows !== totalRows;
  return isFiltered
    ? `Showing 1–${formatCount(shown)} of ${formatCount(filteredRows)} filtered rows (of ${formatCount(totalRows)})`
    : `Showing 1–${formatCount(shown)} of ${formatCount(totalRows)} rows`;
}

export const DataGrid = ({ resourceId }: { resourceId: string }) => {
  const [state, dispatch] = useReducer(gridReducer, initialState);
  const [sort, setSort] = useState<GridSort | null>(null);
  const [pendingFilters, setPendingFilters] = useState<Record<string, GridFilter>>({});
  const [appliedFilters, setAppliedFilters] = useState<Record<string, GridFilter>>({});
  const [queryText, setQueryText] = useState("");
  const [isSqlOpen, setIsSqlOpen] = useState(false);
  const [isPending, startTransition] = useTransition();

  const { openModal } = useModal();
  const isCsv = getFileType(resourceId) === "CSV";

  const datasetRef = useRef<DatasetRef | null>(null);
  const epochRef = useRef(0);
  // Two scroll events can land before the first page resolves; without a guard
  // both read the same offset and append the page twice.
  const isFetchingMoreRef = useRef(false);
  // The scroll handler is re-created whenever `loadMore` changes — which it
  // does on every page append — so the offset it reads comes from a ref kept in
  // sync after each render rather than from a captured render value.
  const loadedRowCountRef = useRef(0);
  const activeFilterCount = Object.keys(appliedFilters).length;

  // Typing in a filter menu is debounced; sorting applies on click. Comparing
  // the serialized value (not identity) makes clearing every filter a real
  // change — `{}` is a new object each time.
  const filtersKey = JSON.stringify(pendingFilters);
  const appliedFiltersKey = JSON.stringify(appliedFilters);
  useEffect(() => {
    if (filtersKey === appliedFiltersKey) return;
    const timeout = setTimeout(
      () => setAppliedFilters(JSON.parse(filtersKey) as Record<string, GridFilter>),
      FILTER_DEBOUNCE_MS,
    );
    return () => clearTimeout(timeout);
  }, [filtersKey, appliedFiltersKey]);

  const stateKey = useMemo(() => queryStateKey(sort, appliedFilters), [sort, appliedFilters]);

  const loadDataset = useCallback(async () => {
    const epoch = ++epochRef.current;
    const dataset = datasetRef.current;
    if (!dataset) return;

    dispatch({ type: "pageLoadStart" });
    try {
      const filteredRows = await materializeDataset(
        dataset,
        { filters: normalizeFilters(appliedFilters), sort, createView: true },
        stateKey,
      );
      if (epoch !== epochRef.current) return;

      const page = await readDatasetPage(dataset, 0, PAGE_SIZE);
      if (epoch !== epochRef.current) return;

      startTransition(() => {
        dispatch({ type: "pageLoaded", rows: page.rows, filteredRows, replace: true });
      });

      const sorted = sort
        ? `Sorted by ${sort.columnId}, ${sort.direction === "asc" ? "ascending" : "descending"}. `
        : "";
      const filtered =
        Object.keys(appliedFilters).length > 0
          ? `Filtered to ${formatCount(filteredRows)} rows.`
          : `${formatCount(filteredRows)} rows.`;
      dispatch({ type: "announce", message: `${sorted}${filtered}` });
    } catch (error) {
      if (epoch !== epochRef.current) return;
      const message = error instanceof Error ? error.message : "Failed to read the dataset";
      // With no rows on screen there is nothing to call stale: a first-page
      // failure is a load failure, whatever triggered it.
      if (loadedRowCountRef.current > 0) dispatch({ type: "refetchError", message });
      else dispatch({ type: "loadError", message });
    }
  }, [appliedFilters, sort, stateKey]);

  const openDataset = useCallback(async () => {
    dispatch({ type: "loadStart" });
    try {
      const initial = resolveDataset(resourceId);
      // `getGridSchema` DESCRIBEs the source expression, which serves both
      // Parquet and CSV; `getParquetTopLevelSchema` rejects CSV outright.
      const gridSchema = await getGridSchema(initial);
      datasetRef.current = gridSchema.dataset;
      dispatch({
        type: "datasetLoaded",
        columns: gridSchema.columns,
        totalRows: gridSchema.totalRows,
        fileSizeBytes: gridSchema.fileSizeBytes,
        ordinal: gridSchema.dataset.ordinal,
      });
    } catch (error) {
      datasetRef.current = null;
      dispatch({
        type: "loadError",
        message: error instanceof Error ? error.message : "Failed to fetch data",
      });
    }
  }, [resourceId]);

  useEffect(() => {
    void openDataset();
  }, [openDataset]);

  const isReady = state.status === "ready";
  useEffect(() => {
    if (!isReady || !datasetRef.current) return;
    void loadDataset();
  }, [isReady, loadDataset]);

  const renderedRowCount = state.query?.rows.length ?? state.dataset?.rows.length ?? 0;
  useEffect(() => {
    loadedRowCountRef.current = renderedRowCount;
  }, [renderedRowCount]);

  const loadMore = useCallback(async () => {
    const dataset = datasetRef.current;
    if (!dataset || isFetchingMoreRef.current) return;

    const query = state.query;
    if (query) {
      if (query.rows.length >= query.totalRows) return;
      isFetchingMoreRef.current = true;
      const epoch = epochRef.current;
      try {
        const page = await readQueryPage(dataset, query.rows.length, PAGE_SIZE, query.ordinal);
        if (epoch !== epochRef.current) return;
        dispatch({ type: "queryPageLoaded", rows: page.rows });
      } catch (error) {
        if (epoch !== epochRef.current) return;
        const detail = error instanceof Error ? error.message : String(error);
        dispatch({
          type: "queryFailed",
          message: describeQueryError(detail, state.dataset?.columns ?? []),
          detail,
        });
      } finally {
        isFetchingMoreRef.current = false;
      }
      return;
    }

    const loaded = loadedRowCountRef.current;
    // Before the first page lands there is no offset to page from: a scroll
    // here would read offset 0 alongside the initial read.
    if (!state.dataset || state.isPageLoading || loaded >= state.dataset.filteredRows) return;
    isFetchingMoreRef.current = true;
    const epoch = epochRef.current;
    try {
      const page = await readDatasetPage(dataset, loaded, PAGE_SIZE);
      if (epoch !== epochRef.current) return;
      dispatch({
        type: "pageLoaded",
        rows: page.rows,
        filteredRows: state.dataset.filteredRows,
        replace: false,
      });
    } catch (error) {
      if (epoch !== epochRef.current) return;
      dispatch({
        type: "refetchError",
        message: error instanceof Error ? error.message : "Failed to read the next page",
      });
    } finally {
      isFetchingMoreRef.current = false;
    }
  }, [state.dataset, state.query, state.isPageLoading]);

  const runQuery = useCallback(async () => {
    const dataset = datasetRef.current;
    if (!dataset || state.isQueryRunning) return;

    const classification = classifyStatement(queryText);
    if (!classification.ok) {
      dispatch({
        type: "queryFailed",
        message: classification.reason,
        detail: classification.reason,
      });
      return;
    }

    const epoch = ++epochRef.current;
    dispatch({ type: "queryStart" });

    try {
      const result = await runGridQuery(dataset, classification.sql, PAGE_SIZE);
      if (epoch !== epochRef.current) return;

      const scalar = scalarResult(result.columns, result.rows);
      startTransition(() => {
        dispatch({
          type: "queryLoaded",
          columns: result.columns,
          rows: result.rows,
          totalRows: result.totalRows,
          ordinal: result.ordinal,
          scalarResult: scalar,
        });
      });
      dispatch({
        type: "announce",
        message: `Query returned ${formatCount(result.totalRows)} rows.`,
      });
    } catch (error) {
      if (epoch !== epochRef.current) return;
      const detail = error instanceof Error ? error.message : String(error);
      dispatch({
        type: "queryFailed",
        message: describeQueryError(detail, state.dataset?.columns ?? []),
        detail,
      });
    }
  }, [queryText, state.isQueryRunning, state.dataset]);

  const handleSort = useCallback((columnId: string) => {
    setSort((current) => nextSort(current, columnId));
  }, []);

  const handleFilterChange = useCallback((columnId: string, filter: GridFilter | undefined) => {
    setPendingFilters((current) => {
      const next = { ...current };
      if (filter) next[columnId] = filter;
      else delete next[columnId];
      return next;
    });
  }, []);

  const clearAllFilters = useCallback(() => {
    setPendingFilters({});
  }, []);

  if (state.status === "loading") {
    return <LoaderView label="Loading data…" />;
  }

  if (state.status === "loadError" || !state.dataset) {
    return (
      <div className="flex h-full flex-col">
        {isCsv && (
          <header className="flex items-center justify-between gap-2 border-b border-warning-border bg-warning-surface p-4 text-warning-surface-foreground">
            <span className="text-sm">
              CSV files are slow to query. Convert to Parquet for better performance.
            </span>
            <Button onPress={() => openModal("convert-overlay", { source: resourceId })}>
              Convert to Parquet
            </Button>
          </header>
        )}
        <div className="flex flex-col items-start gap-3 p-4" role="alert">
          <p className="text-destructive">Could not load this dataset: {state.loadError}</p>
          <Button variant="secondary" iconLeft="RotateCw" onPress={() => void openDataset()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const { fileName } = parseResourceId(resourceId);
  const query = state.query;
  const isQueryMode = query !== null;
  // No name-based filtering here: the page projection already excludes the
  // internal ordinal, so filtering `__rn` would only hide a file's own column
  // of that name.
  const visibleColumns = query ? query.columns : state.dataset.columns;
  const visibleRows = query ? query.rows : state.dataset.rows;
  const visibleTotal = query ? query.totalRows : state.dataset.filteredRows;
  // The first page has not arrived yet: rendering the empty state here would
  // claim "this dataset is empty" for the whole materialization of a big file.
  const isFirstPagePending = state.isPageLoading && !isQueryMode;
  const isEmptyResult = visibleRows.length === 0 && !isPending && !isFirstPagePending;
  // A single value is a summary, not a one-cell table with a rank column.
  const isScalarResult = query !== null && query.scalarResult !== null;

  return (
    <div className="flex h-full flex-col">
      {isCsv && (
        <header className="flex items-center justify-between gap-2 border-b border-warning-border bg-warning-surface p-4 text-warning-surface-foreground">
          <span className="text-sm">
            CSV files are slow to query. Convert to Parquet for better performance.
          </span>
          <Button onPress={() => openModal("convert-overlay", { source: resourceId })}>
            Convert to Parquet
          </Button>
        </header>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
        <div className="flex flex-col">
          <h2 className="text-sm font-semibold">{fileName}</h2>
          <p className="text-xs text-muted-foreground">
            {isQueryMode
              ? `${pluralRows(query.totalRows)} · ${visibleColumns.length} ${
                  visibleColumns.length === 1 ? "column" : "columns"
                } in the query result`
              : `${pluralRows(state.dataset.totalRows)} · ${visibleColumns.length} columns${
                  state.dataset.fileSizeBytes ? ` · ${filesize(state.dataset.fileSizeBytes)}` : ""
                }`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <p className="text-xs text-muted-foreground">
            {isQueryMode
              ? pluralRows(visibleTotal)
              : rangeLabel(
                  state.dataset.filteredRows,
                  state.dataset.rows.length,
                  state.dataset.totalRows,
                )}
          </p>
          {!isQueryMode && Object.keys(pendingFilters).length > 0 && (
            <Button variant="ghost" size="sm" iconLeft="FilterX" onPress={clearAllFilters}>
              Clear all filters
            </Button>
          )}
          {!isQueryMode && sort && (
            <Button variant="ghost" size="sm" iconLeft="X" onPress={() => setSort(null)}>
              Clear sorting
            </Button>
          )}
        </div>
      </div>

      <p role="status" aria-live="polite" className="sr-only">
        {state.announcement}
      </p>

      {state.refetchError && (
        <Banner
          variant="warning"
          title="Could not refresh this view"
          className="m-2"
          dismissible
          onDismiss={() => dispatch({ type: "clearRefetchError" })}
        >
          <p className="text-sm">{state.refetchError}</p>
          <p className="text-sm">The rows below are stale.</p>
          <Button variant="secondary" size="sm" onPress={() => void loadDataset()} className="mt-2">
            Retry
          </Button>
        </Banner>
      )}

      {query && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted px-4 py-2">
          <p className="text-sm">
            {query.scalarResult === null && `Query result: ${pluralRows(query.totalRows)}`}
          </p>
          <Button
            variant="secondary"
            size="sm"
            iconLeft="RotateCcw"
            onPress={() => dispatch({ type: "exitQuery" })}
          >
            Back to full dataset
          </Button>
        </div>
      )}

      {state.queryError && (
        <div
          role="alert"
          className="m-2 rounded-md border border-destructive-border bg-destructive-surface p-3"
        >
          <p className="font-medium text-destructive-surface-foreground">
            {state.queryError.message}
          </p>
          {state.queryError.detail !== state.queryError.message && (
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs text-muted-foreground">
              {state.queryError.detail}
            </pre>
          )}
          <Button
            variant="secondary"
            size="sm"
            iconLeft="RefreshCw"
            onPress={() => void runQuery()}
            className="mt-2"
          >
            Retry
          </Button>
        </div>
      )}

      <div className="min-h-0 flex-1">
        {isScalarResult ? (
          <p className="p-4 text-2xl font-semibold tabular-nums">Result: {query.scalarResult}</p>
        ) : isEmptyResult ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-muted-foreground">
            <Icon icon="SearchX" size="lg" />
            <p className="font-medium">
              {isQueryMode ? "The query returned no rows" : "No rows to show"}
            </p>
            <p className="text-sm">
              {isQueryMode
                ? "Broaden the query and run it again."
                : activeFilterCount > 0
                  ? "No rows match the current filters."
                  : "This dataset is empty."}
            </p>
          </div>
        ) : (
          <DataGridTable
            columns={visibleColumns}
            rows={visibleRows}
            ariaLabel={isQueryMode ? "Query result" : "Dataset rows"}
            sort={isQueryMode ? null : sort}
            onSort={isQueryMode ? undefined : handleSort}
            filters={isQueryMode ? undefined : pendingFilters}
            onFilterChange={isQueryMode ? undefined : handleFilterChange}
            hasMore={visibleRows.length < visibleTotal}
            onLoadMore={() => void loadMore()}
            isStale={isPending || state.isQueryRunning || state.isPageLoading}
            ordinal={isQueryMode ? query.ordinal : state.dataset.ordinal}
            scrollResetKey={isQueryMode ? `query-${query.totalRows}` : stateKey}
          />
        )}
      </div>

      <section className="border-t border-border">
        <button
          type="button"
          aria-expanded={isSqlOpen}
          onClick={() => setIsSqlOpen((open) => !open)}
          className="
            flex w-full items-center justify-between gap-2 px-4 py-2 text-sm font-medium
            hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
          "
        >
          Query this dataset (SQL)
          <Icon icon={isSqlOpen ? "ChevronDown" : "ChevronRight"} size="sm" />
        </button>
        {isSqlOpen && (
          <div className="flex flex-col gap-2 px-4 pb-4">
            <SqlInput
              value={queryText}
              onChange={setQueryText}
              onRun={() => void runQuery()}
              isRunning={state.isQueryRunning}
              hasError={state.queryError !== null}
              errorMessageId={state.queryError ? "grid-query-error" : undefined}
            />
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                onPress={() => void runQuery()}
                isDisabled={state.isQueryRunning || queryText.trim() === ""}
              >
                {state.isQueryRunning ? "Running…" : "Run Query"}
              </Button>
              <p className="text-xs text-muted-foreground">
                The loaded file is available as <code className="font-mono">data</code>.
              </p>
            </div>
            {state.queryError && (
              <p id="grid-query-error" className="text-sm text-destructive">
                {state.queryError.message}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
