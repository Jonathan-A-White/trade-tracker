import { useState } from "react";
import type { FormEvent } from "react";
import { US_STATES } from "@/core/tax/us-states";
import { MicRow } from "./mic-row";
import { FormDoor } from "@/tutor/form-door";
import { SaveError } from "@/components/feedback/save-error";
import { SAVE_FAILED, useSave } from "@/hooks/use-save";
import { STORE_FORM, storeSaveCommand, storeStrings } from "@/tutor/form-commands";
import type { StoreFormValues } from "@/tutor/form-commands";

interface StoreFormProps {
  initialValues?: Partial<StoreFormValues>;
  onSubmit: (values: StoreFormValues) => void | Promise<void>;
  onCancel: () => void;
}

const notSaved = (name: string) => `The store ${name} was not saved.`;

export function StoreForm({ initialValues, onSubmit, onCancel }: StoreFormProps) {
  const [name, setName] = useState(initialValues?.name ?? "");
  const [city, setCity] = useState(initialValues?.city ?? "");
  const [state, setState] = useState(initialValues?.state ?? "");
  const [notes, setNotes] = useState(initialValues?.notes ?? "");

  const { save, error } = useSave();

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void save(() => onSubmit({ name, city, state, notes }), { left: notSaved(name) });
  }

  /** The tutor's Send says it saved unless this throws. */
  async function sendForTutor(values: StoreFormValues) {
    if (!(await save(() => onSubmit(values), { left: notSaved(values.name) }))) throw new Error(SAVE_FAILED);
  }

  /** The tutor's value for a field; false when the field cannot take it. */
  function fill(field: string, value: string): boolean {
    switch (field) {
      case "name":
        setName(value);
        return true;
      case "city":
        setCity(value);
        return true;
      case "state":
        if (!US_STATES.some(({ code }) => code === value)) return false;
        setState(value);
        return true;
      case "notes":
        setNotes(value);
        return true;
      default:
        return false;
    }
  }

  const inputClass =
    "w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent";

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <FormDoor
        form={STORE_FORM}
        command={storeSaveCommand(sendForTutor)}
        saysRefusalItself
        values={storeStrings({ name, city, state, notes })}
        onFill={fill}
      />

      <div>
        <label htmlFor="store-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Store Name
        </label>
        <MicRow name="Store Name" value={name} onChange={setName}>
          <input
            id="store-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
            required
          />
        </MicRow>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="store-city" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            City
          </label>
          <MicRow name="City" value={city} onChange={setCity}>
            <input
              id="store-city"
              type="text"
              value={city}
              onChange={(e) => setCity(e.target.value)}
              placeholder="e.g. Danbury"
              className={inputClass}
            />
          </MicRow>
        </div>
        <div>
          <label htmlFor="store-state" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            State
          </label>
          <select
            id="store-state"
            value={state}
            onChange={(e) => setState(e.target.value)}
            className={inputClass}
          >
            <option value="">Select...</option>
            {US_STATES.map(({ code, name }) => (
              <option key={code} value={code}>
                {code} - {name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div>
        <label htmlFor="store-notes" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Notes (optional)
        </label>
        <MicRow name="Notes" value={notes} onChange={setNotes}>
          <textarea
            id="store-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={3}
            className={`${inputClass} resize-none`}
          />
        </MicRow>
      </div>

      <SaveError error={error} />

      <div className="flex gap-3 pt-2">
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
        >
          Cancel
        </button>
        <button
          type="submit"
          className="flex-1 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 transition-colors cursor-pointer"
        >
          Save
        </button>
      </div>
    </form>
  );
}
