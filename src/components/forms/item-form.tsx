import { useState, useCallback } from "react";
import type { FormEvent } from "react";
import { isPLUCode } from "../../scanner/manual-entry";
import { BarcodeInput } from "./barcode-input";
import { MicRow } from "./mic-row";
import { CategoryAutocomplete } from "./category-autocomplete";
import { ScannerViewfinder } from "../scanner/scanner-viewfinder";
import { FormDoor } from "@/tutor/form-door";
import { shownBarcode } from "@/services/trip-exchange-service";
import { SaveError } from "@/components/feedback/save-error";
import { SAVE_FAILED, saveFailedWords, useSave } from "@/hooks/use-save";
import {
  ITEM_FORM,
  itemSaveCommand,
  itemStrings,
  parsePrice,
  unitTypeOf,
} from "@/tutor/form-commands";
import type { ItemFormValues } from "@/tutor/form-commands";

interface ItemFormProps {
  initialValues?: Partial<ItemFormValues>;
  onSubmit: (values: ItemFormValues) => void | Promise<void>;
  onCancel: () => void;
  submitLabel?: string;
}

export function ItemForm({
  initialValues,
  onSubmit,
  onCancel,
  submitLabel = "Save",
}: ItemFormProps) {
  // an empty box for a made-up barcode: saved empty, the item keeps the one it has
  const [barcode, setBarcode] = useState(shownBarcode(initialValues?.barcode ?? ""));
  const [name, setName] = useState(initialValues?.name ?? "");
  // "" while the box holds no number: the box is required, so no 0 is saved for him.
  const [currentPrice, setCurrentPrice] = useState<number | "">(
    initialValues?.currentPrice ?? 0
  );
  const [unitType, setUnitType] = useState(initialValues?.unitType ?? "each");
  const [category, setCategory] = useState(initialValues?.category ?? "");
  const [scannerOpen, setScannerOpen] = useState(false);

  const handleBarcodeDetected = useCallback((detectedBarcode: string) => {
    setBarcode(detectedBarcode);
    setScannerOpen(false);
  }, []);

  const { save, error } = useSave();

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (currentPrice === "") return;
    void save(() => onSubmit({ barcode, name, currentPrice, unitType, category }), { left: `${name} was not saved.` });
  }

  /** The tutor's Send says it saved unless this throws. */
  async function sendForTutor(values: ItemFormValues) {
    let why = SAVE_FAILED;
    const saved = await save(async () => {
      try {
        await onSubmit(values);
      } catch (err) {
        why = saveFailedWords(err);
        throw err;
      }
    }, { left: `${values.name} was not saved.` });
    if (!saved) throw new Error(why);
  }

  /** The tutor's value for a field; false when the field cannot take it. */
  function fill(field: string, value: string): boolean {
    switch (field) {
      case "barcode":
        setBarcode(value);
        return true;
      case "name":
        setName(value);
        return true;
      case "price": {
        const price = parsePrice(value);
        if (price === null) return false;
        setCurrentPrice(price);
        return true;
      }
      case "unitType": {
        const unit = unitTypeOf(value);
        if (unit === null) return false;
        setUnitType(unit);
        return true;
      }
      case "category":
        setCategory(value);
        return true;
      default:
        return false;
    }
  }

  const inputClass = "w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent";

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <FormDoor
        form={ITEM_FORM}
        command={itemSaveCommand(sendForTutor)}
        saysRefusalItself
        // 0 is the tutor's empty price
        values={itemStrings({ barcode, name, currentPrice: currentPrice || 0, unitType, category })}
        onFill={fill}
      />

      <div>
        <label htmlFor="item-barcode" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Barcode or PLU Code
        </label>
        <BarcodeInput
          id="item-barcode"
          value={barcode}
          onChange={setBarcode}
          onScanPress={() => setScannerOpen(true)}
          placeholder="e.g. 94011 for organic bananas"
        />
        {barcode && isPLUCode(barcode) ? (
          <p className="mt-1 text-xs text-green-600">
            PLU code detected (produce lookup)
          </p>
        ) : (
          <p className="mt-1 text-xs text-gray-400">
            For produce, enter the 4-5 digit PLU from the sticker
          </p>
        )}
      </div>

      <ScannerViewfinder
        isActive={scannerOpen}
        onBarcodeDetected={handleBarcodeDetected}
        onClose={() => setScannerOpen(false)}
      />

      <div>
        <label htmlFor="item-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Name
        </label>
        <MicRow name="Name" value={name} onChange={setName}>
          <input
            id="item-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
            required
          />
        </MicRow>
      </div>

      <div>
        <label htmlFor="item-price" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Price
        </label>
        <input
          id="item-price"
          type="number"
          step="0.01"
          min="0"
          value={currentPrice}
          onChange={(e) => {
            const price = parseFloat(e.target.value);
            setCurrentPrice(Number.isNaN(price) ? "" : price);
          }}
          className={inputClass}
          required
        />
      </div>

      <div>
        <label htmlFor="item-unit-type" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Unit Type
        </label>
        <select
          id="item-unit-type"
          value={unitType}
          onChange={(e) => setUnitType(e.target.value)}
          className={inputClass}
        >
          <option value="each">Each</option>
          <option value="per_lb">Per Pound</option>
        </select>
      </div>

      <div>
        <label htmlFor="item-category" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Category (optional)
        </label>
        <CategoryAutocomplete
          value={category}
          onChange={setCategory}
          className={inputClass}
        />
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
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
