import { useId } from "react";

interface SqlInputProps {
  value: string;
  onChange: (value: string) => void;
  onRun: () => void;
  /** Disabled while a query is in flight, so a second Run cannot race. */
  isRunning: boolean;
  hasError: boolean;
  errorMessageId?: string;
  placeholder?: string;
}

export function SqlInput({
  value,
  onChange,
  onRun,
  isRunning,
  hasError,
  errorMessageId,
  placeholder = "SELECT COUNT(*) FROM data WHERE marker_positive_cd3 = true",
}: SqlInputProps) {
  const labelId = useId();

  return (
    <div className="flex flex-col gap-2">
      <label id={labelId} htmlFor={`${labelId}-input`} className="text-sm font-medium">
        SQL query
      </label>
      <textarea
        id={`${labelId}-input`}
        aria-labelledby={labelId}
        aria-invalid={hasError || undefined}
        aria-describedby={errorMessageId}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        rows={4}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            if (!isRunning) onRun();
          }
        }}
        className="
          w-full resize-y rounded-md border border-border bg-background px-3 py-2
          font-mono text-sm text-foreground
          placeholder:text-muted-foreground
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
          aria-invalid:border-destructive
        "
      />
    </div>
  );
}
