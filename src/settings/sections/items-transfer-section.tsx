import { useState, useRef } from "react";
import { firstErrors } from "@/core/file-errors";
import { SaveError } from "@/components/feedback/save-error";
import { localDay } from "@/core/local-day";
import { EXPORT_FAILED, useSave, useSayIfLeft } from "@/hooks/use-save";
import { exportItemsData, downloadAsFile } from "@/services/export-service";
import { validateItemsImportData, importItemsData, type ItemsImportResult } from "@/services/import-service";
import {
  AddedSummary,
  ConfirmModal,
  ErrorNote,
  OUTLINE_BUTTON_CLASS,
  SectionCard,
  SectionNote,
  SuccessNote,
} from "../parts";

export function ItemsTransferSection() {
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ItemsImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [pendingData, setPendingData] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const { save: tryExport, error: exportError } = useSave();
  const sayIfLeft = useSayIfLeft();

  function handleExport() {
    void tryExport(
      async () => {
        const json = await exportItemsData();
        const timestamp = localDay(new Date());
        downloadAsFile(json, `tradetracker-items-${timestamp}.json`, "application/json");
      },
      { failed: EXPORT_FAILED, left: "The items were not exported." },
    );
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    setError(null);
    setResult(null);
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      const text = event.target?.result as string;
      try {
        const parsed = JSON.parse(text);
        const validation = validateItemsImportData(parsed);
        if (!validation.valid) {
          setError(`Invalid file: ${firstErrors(validation.errors)}`);
          return;
        }
        setPendingData(text);
        setShowConfirm(true);
      } catch {
        setError("Could not parse file. Make sure it is a valid JSON items export.");
      }
    };
    reader.readAsText(file);
  }

  async function handleConfirmImport() {
    const data = pendingData;
    if (!data) return;
    setImporting(true);
    setShowConfirm(false);
    try {
      const imported = await importItemsData(data);
      setResult(imported);
      setPendingData(null);
    } catch (err) {
      console.error(err);
      // the import is one transaction, so a refusal leaves the phone as it was
      if (!sayIfLeft(err, "The items were not imported.", () => importItemsData(data))) {
        setError("Not imported. Nothing on this phone was changed.");
      }
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function handleCancelImport() {
    setShowConfirm(false);
    setPendingData(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  return (
    <>
      <SectionCard title="Export / Import Items">
        <SectionNote>
          Export all items as a JSON file, or import items from a previously exported file.
          Importing adds items without overwriting existing ones, and leaves out an item whose barcode is already
          on this phone.
        </SectionNote>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={handleExport}
            className={`flex-1 ${OUTLINE_BUTTON_CLASS}`}
          >
            Export Items
          </button>
          <label className={`flex-1 text-center ${OUTLINE_BUTTON_CLASS}`}>
            {importing ? "Importing..." : "Import Items"}
            <input
              ref={fileRef}
              type="file"
              accept=".json"
              onChange={handleFileSelect}
              disabled={importing}
              className="hidden"
            />
          </label>
        </div>
        <SaveError error={exportError} />
        {error && <ErrorNote>{error}</ErrorNote>}
        {result && (
          <SuccessNote>
            <AddedSummary
              added={result.added}
              skipped={result.skipped}
              noun="item"
              skippedTail="already in library"
            />
            {result.leftOut.map((item, index) => (
              <p key={index}>
                Left out "{item.name}": "{item.holderName}" already has its barcode.
              </p>
            ))}
          </SuccessNote>
        )}
      </SectionCard>

      {showConfirm && (
        <ConfirmModal
          title="Import Items?"
          message="Items this phone lacks are added to your library. Items already here are skipped, and an item whose barcode is already on this phone is left out."
          confirmLabel="Import"
          confirmClass="bg-blue-600 hover:bg-blue-700"
          onCancel={handleCancelImport}
          onConfirm={handleConfirmImport}
        />
      )}
    </>
  );
}
