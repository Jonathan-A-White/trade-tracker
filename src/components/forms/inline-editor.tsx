import { useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { SaveError } from "@/components/feedback/save-error";
import { useSave } from "@/hooks/use-save";

interface InlineEditorProps {
  label: string;
  value: number;
  onSave: (v: number) => void | Promise<void>;
  onCancel: () => void;
  /** the app's notice when the save is refused after he has left the page; it names what was not saved */
  notSaved?: string;
  inputType?: "currency" | "decimal" | "integer";
}

/** What is wanted of a box that holds no number, or one below 0. */
const WANTED = {
  currency: "Type a price",
  decimal: "Type a weight",
  integer: "Type a quantity",
};

export function InlineEditor({
  label,
  value,
  onSave,
  onCancel,
  inputType = "currency",
  notSaved = `The new ${label.toLowerCase()} was not saved.`,
}: InlineEditorProps) {
  const inputId = useId();
  const wantedId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [localValue, setLocalValue] = useState(String(value));
  const [refused, setRefused] = useState(false);
  const { save, error } = useSave();

  function getStep() {
    switch (inputType) {
      case "currency":
        return "0.01";
      case "decimal":
        return "0.01";
      case "integer":
        return "1";
    }
  }

  /** NaN when the box holds no number. */
  function parseValue(raw: string): number {
    return inputType === "integer" ? parseInt(raw, 10) : parseFloat(raw);
  }

  function refuse() {
    setRefused(true);
    inputRef.current?.focus();
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = parseValue(localValue);
    // Checked here, not with min="0" on the input, which would speak in the browser's bubble.
    if (Number.isNaN(parsed) || parsed < 0) {
      refuse();
      return;
    }
    void save(() => onSave(parsed), { left: notSaved });
  }

  return (
    <div>
      <form onSubmit={handleSubmit} className="flex items-center gap-2">
        <label htmlFor={inputId} className="text-sm font-medium text-gray-700 dark:text-gray-300 shrink-0">
          {label}
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="number"
          step={getStep()}
          value={localValue}
          onChange={(e) => {
            setLocalValue(e.target.value);
            setRefused(false);
          }}
          // Text the browser cannot read stops the submit before handleSubmit: say our line, not its bubble.
          // Its other complaints (a part of a quantity) stay its own.
          onInvalid={(e) => {
            if (!e.currentTarget.validity.badInput) return;
            e.preventDefault();
            refuse();
          }}
          aria-invalid={refused || undefined}
          aria-describedby={refused ? wantedId : undefined}
          autoFocus
          className="w-24 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-2 py-1 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
        />
        <button
          type="submit"
          className="rounded bg-blue-600 px-3 py-1 text-sm font-medium text-white hover:bg-blue-700 transition-colors cursor-pointer"
        >
          Save
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded border border-gray-300 dark:border-gray-600 px-3 py-1 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
        >
          Cancel
        </button>
      </form>
      {refused && (
        <p id={wantedId} role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
          {WANTED[inputType]}
        </p>
      )}
      <SaveError error={error} className="mt-2" />
    </div>
  );
}
