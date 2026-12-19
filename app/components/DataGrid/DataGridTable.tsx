import { Button, Checkbox, Icon, TruncatedText } from "@cytario/design";
import {
  columnVisibilityFeature,
  createColumnHelper,
  flexRender,
  rowSortingFeature,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { ColumnFilterMenu } from "./ColumnFilterMenu";
import { formatCellValue, isWktPolygon } from "./formatCellValue";
import type { ParquetColumn } from "./getParquetSchema";
import {
  isBooleanColumnType,
  isFilterableColumnType,
  isNumericColumnType,
  isSortableColumnType,
} from "./gridQuery";
import type { GridFilter, GridSort } from "./gridQuery";
import { GeometrySvg } from "../GeometrySvg";
import { wktToGeometry } from "~/utils/geometry";

const features = tableFeatures({ columnVisibilityFeature, rowSortingFeature });

export const ROW_HEIGHT = 48;
const OVERSCAN = 10;

type GridRow = Record<string, unknown>;

interface DataGridTableProps {
  columns: ParquetColumn[];
  rows: GridRow[];
  ariaLabel: string;
  sort?: GridSort | null;
  onSort?: (columnId: string) => void;
  filters?: Record<string, GridFilter>;
  onFilterChange?: (columnId: string, filter: GridFilter | undefined) => void;
  hasMore?: boolean;
  onLoadMore?: () => void;
  isStale?: boolean;
  /** Internal display-order column; its value is the row's stable identity. */
  ordinal?: string;
  /** Scroll resets to the top whenever this key changes, before rows swap. */
  scrollResetKey: string;
}

const columnLabel = (name: string) => name.replace(/^marker_positive_/, "");

const RENAMED_HASH_COLUMN = "column:#";

/** File column behind a table column id (see the `#` disambiguation). */
const findColumn = (columns: ParquetColumn[], columnId: string) => {
  const name = columnId === RENAMED_HASH_COLUMN ? "#" : columnId;
  return columns.find((column) => column.name === name);
};

const filterKindFor = (column: ParquetColumn): GridFilter["kind"] | null => {
  if (!isFilterableColumnType(column.type)) return null;
  if (isBooleanColumnType(column.type)) return "boolean";
  if (isNumericColumnType(column.type)) return "number";
  return "text";
};

const renderValue = (value: unknown, columnType: string) => {
  if (value === null || value === undefined) {
    return <span className="text-muted-foreground italic">null</span>;
  }
  if (typeof value === "boolean") {
    return <Checkbox isSelected={value} isDisabled aria-label={value ? "true" : "false"} />;
  }
  if (isWktPolygon(value)) {
    return <GeometrySvg geometry={wktToGeometry(value)} />;
  }
  return <TruncatedText>{formatCellValue(value, columnType)}</TruncatedText>;
};

export function DataGridTable({
  columns,
  rows,
  ariaLabel,
  sort = null,
  onSort,
  filters,
  onFilterChange,
  hasMore = false,
  onLoadMore,
  isStale = false,
  ordinal,
  scrollResetKey,
}: DataGridTableProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const columnHelper = useMemo(() => createColumnHelper<typeof features, GridRow>(), []);

  const tableColumns = useMemo(
    () => [
      columnHelper.display({
        id: "#",
        header: "#",
        cell: (info) =>
          ordinal === undefined
            ? info.row.index + 1
            : (info.row.original[ordinal] ?? info.row.index + 1),
      }),
      ...columns.map((column) =>
        columnHelper.accessor((row) => row[column.name], {
          // A file column may literally be called "#"; the display rank keeps
          // that id, so the data column is disambiguated.
          id: column.name === "#" ? "column:#" : column.name,
          header: columnLabel(column.name),
          cell: (info) => renderValue(info.getValue(), column.type),
        }),
      ),
    ],
    [columns, columnHelper, ordinal],
  );

  const table = useTable({
    features,
    data: rows,
    columns: tableColumns,
    // The ordinal is unique within a generation and survives appended pages and
    // a replaced page one; an index collides across both.
    getRowId: (row, index) =>
      ordinal === undefined ? String(index) : String(row[ordinal] ?? index),
    state: { sorting: sort ? [{ id: sort.columnId, desc: sort.direction === "desc" }] : [] },
    enableSortingRemoval: false,
    manualSorting: true,
  });

  const { rows: tableRows } = table.getRowModel();
  const gridTemplateColumns = `64px repeat(${Math.max(tableColumns.length - 1, 1)}, minmax(72px, 1fr))`;

  // Virtualized: only the visible window becomes DOM, so loading dozens of
  // additional pages cannot accumulate tens of thousands of cells.
  const virtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => containerRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  const virtualItems = virtualizer.getVirtualItems();

  useEffect(() => {
    const container = containerRef.current;
    if (container) container.scrollTop = 0;
  }, [scrollResetKey]);

  const handleScroll = useCallback(() => {
    const container = containerRef.current;
    if (!container || !hasMore || !onLoadMore) return;
    const remaining = container.scrollHeight - container.scrollTop - container.clientHeight;
    if (remaining < 200) onLoadMore();
  }, [hasMore, onLoadMore]);

  const spacer = (column: ParquetColumn | undefined) =>
    column && !isSortableColumnType(column.type) ? "not sortable" : undefined;

  return (
    <div
      ref={containerRef}
      onScroll={handleScroll}
      className="h-full overflow-auto"
      aria-busy={isStale || undefined}
    >
      <table className="min-w-full border-collapse text-sm" aria-label={ariaLabel}>
        <thead className="bg-muted sticky top-0 z-10">
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id} className="grid" style={{ gridTemplateColumns }}>
              {headerGroup.headers.map((header) => {
                const column = findColumn(columns, header.id);
                const sorted = header.column.getIsSorted();
                const label = column ? columnLabel(column.name) : header.id;
                const sortable =
                  header.id !== "#" &&
                  Boolean(onSort) &&
                  column !== undefined &&
                  isSortableColumnType(column.type);
                const filterKind = column ? filterKindFor(column) : null;

                return (
                  <th
                    key={header.id}
                    scope="col"
                    aria-sort={
                      sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined
                    }
                    className={`border-b border-border px-3 py-2 font-semibold ${
                      column && isNumericColumnType(column.type) ? "text-right" : "text-left"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      {sortable ? (
                        <button
                          type="button"
                          onClick={() => onSort?.(column?.name ?? header.id)}
                          className="
                            flex min-w-0 items-center gap-1 rounded-sm text-left
                            hover:text-muted-foreground
                            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
                          "
                        >
                          <span className="min-w-0 truncate" title={header.id}>
                            {label}
                          </span>
                          <Icon
                            icon={sorted === "desc" ? "ArrowDown" : "ArrowUp"}
                            size="xs"
                            className={
                              sorted ? "text-muted-foreground" : "text-muted-foreground opacity-40"
                            }
                          />
                        </button>
                      ) : (
                        <span
                          className="min-w-0 truncate text-muted-foreground"
                          title={spacer(column) ? `${header.id} — ${spacer(column)}` : header.id}
                        >
                          {label}
                        </span>
                      )}
                      {filterKind && onFilterChange && (
                        <ColumnFilterMenu
                          columnLabel={label}
                          filterKind={filterKind}
                          filter={filters?.[column?.name ?? header.id]}
                          onChange={(filter) => onFilterChange(column?.name ?? header.id, filter)}
                        />
                      )}
                    </div>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody
          className={isStale ? "opacity-60 transition-opacity" : "transition-opacity"}
          style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}
        >
          {virtualItems.map((virtualRow) => {
            const row = tableRows[virtualRow.index];
            if (!row) return null;
            return (
              <tr
                key={row.id}
                className="hover:bg-accent absolute grid w-full"
                style={{
                  gridTemplateColumns,
                  height: `${virtualRow.size}px`,
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {row.getVisibleCells().map((cell) => {
                  const column = findColumn(columns, cell.column.id);
                  const isNumeric = column ? isNumericColumnType(column.type) : false;
                  return (
                    <td
                      key={cell.id}
                      className={`flex items-center overflow-hidden border-b border-border px-3 ${
                        isNumeric ? "justify-end tabular-nums" : ""
                      } ${cell.column.id === "#" ? "text-muted-foreground tabular-nums" : ""}`}
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      {hasMore && onLoadMore && (
        <div className="flex justify-center p-2">
          <Button variant="ghost" size="sm" onPress={onLoadMore}>
            Load more rows
          </Button>
        </div>
      )}
    </div>
  );
}
