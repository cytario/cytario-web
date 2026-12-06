import { Icon, Input, Popover, PopoverContent, PopoverTrigger } from "@cytario/design";
import { useId, useState } from "react";

import type { GridFilter, NumericFilterOperator } from "./gridQuery";
import { NUMERIC_FILTER_OPERATORS } from "./gridQuery";

interface ColumnFilterMenuProps {
  columnLabel: string;
  filterKind: GridFilter["kind"];
  filter: GridFilter | undefined;
  onChange: (filter: GridFilter | undefined) => void;
}

const OPERATOR_LABELS: Record<NumericFilterOperator, string> = {
  "=": "=",
  "!=": "≠",
  ">": ">",
  ">=": "≥",
  "<": "<",
  "<=": "≤",
  between: "between",
  "is-null": "is empty",
  "is-not-null": "is not empty",
};

/** Operators that take no value, so their inputs are not rendered. */
const NULL_OPERATORS = new Set<NumericFilterOperator>(["is-null", "is-not-null"]);

const BOOLEAN_OPTIONS = [
  { value: "true", label: "True" },
  { value: "false", label: "False" },
  { value: "any", label: "Any" },
] as const;

const isEmptyFilter = (filter: GridFilter | undefined): boolean => {
  if (!filter) return true;
  if (filter.kind === "text") return filter.value.trim() === "";
  if (filter.kind === "boolean") return filter.value === "any";
  if (filter.operator === "is-null" || filter.operator === "is-not-null") return false;
  if (filter.operator === "between") {
    // A range constrains only once both bounds are entered.
    return filter.value.trim() === "" || (filter.upperValue ?? "").trim() === "";
  }
  return filter.value.trim() === "";
};

const selectClass = `
  w-full rounded-md border border-border bg-background px-2 py-1 text-sm
  focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
`;

/** One filter control per column, in the header. Boolean columns get a
 *  tri-state choice so "any" (no filter) stays reachable. */
export function ColumnFilterMenu({
  columnLabel,
  filterKind,
  filter,
  onChange,
}: ColumnFilterMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const operatorId = useId();
  const isActive = !isEmptyFilter(filter);

  const setFilter = (next: GridFilter | undefined) => {
    onChange(isEmptyFilter(next) ? undefined : next);
  };

  const numericFilter = filter?.kind === "number" ? filter : undefined;
  const operator = numericFilter?.operator ?? "=";

  return (
    <Popover isOpen={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger className="group" aria-label={`Filter by ${columnLabel}`}>
        <span
          aria-hidden="true"
          className={`
            relative inline-flex size-7 items-center justify-center rounded-md
            text-muted-foreground transition-colors
            group-hover:text-foreground group-focus-visible:text-foreground
          `}
        >
          <Icon icon="Funnel" size="sm" />
          {isActive && (
            <span className="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-primary" />
          )}
        </span>
      </PopoverTrigger>
      <PopoverContent
        placement="bottom start"
        offset={4}
        className="w-60 max-w-[calc(100vw-2rem)] p-3"
      >
        <div className="flex flex-col gap-2 font-normal">
          <p className="text-sm font-medium">{columnLabel}</p>

          {filterKind === "text" && (
            <Input
              size="sm"
              aria-label={`Filter by ${columnLabel}`}
              placeholder="Contains…"
              value={filter?.kind === "text" ? filter.value : ""}
              onChange={(value) => setFilter({ kind: "text", value })}
            />
          )}

          {filterKind === "boolean" && (
            <div className="flex flex-col gap-1">
              {BOOLEAN_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <input
                    type="radio"
                    name={`${operatorId}-boolean`}
                    value={option.value}
                    checked={(filter?.kind === "boolean" ? filter.value : "any") === option.value}
                    onChange={() => setFilter({ kind: "boolean", value: option.value })}
                    className="accent-primary"
                  />
                  {option.label}
                </label>
              ))}
            </div>
          )}

          {filterKind === "number" && (
            <div className="flex flex-col gap-2">
              <label htmlFor={operatorId} className="sr-only">
                Operator for {columnLabel}
              </label>
              <select
                id={operatorId}
                className={selectClass}
                aria-label={`Operator for ${columnLabel}`}
                value={operator}
                onChange={(event) =>
                  setFilter({
                    kind: "number",
                    operator: event.target.value as NumericFilterOperator,
                    value: numericFilter?.value ?? "",
                    upperValue: numericFilter?.upperValue,
                  })
                }
              >
                {NUMERIC_FILTER_OPERATORS.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {OPERATOR_LABELS[candidate]}
                  </option>
                ))}
              </select>
              {!NULL_OPERATORS.has(operator) && (
                <Input
                  size="sm"
                  type="number"
                  aria-label={`Filter value for ${columnLabel}`}
                  placeholder="Value"
                  value={numericFilter?.value ?? ""}
                  onChange={(value) => {
                    if (value.trim() === "" && operator !== "between") {
                      setFilter(undefined);
                      return;
                    }
                    setFilter({
                      kind: "number",
                      operator,
                      value,
                      upperValue: numericFilter?.upperValue,
                    });
                  }}
                />
              )}
              {operator === "between" && (
                <Input
                  size="sm"
                  type="number"
                  aria-label={`Upper bound for ${columnLabel}`}
                  placeholder="Upper bound"
                  value={numericFilter?.upperValue ?? ""}
                  onChange={(value) =>
                    setFilter({
                      kind: "number",
                      operator,
                      value: numericFilter?.value ?? "",
                      upperValue: value,
                    })
                  }
                />
              )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
