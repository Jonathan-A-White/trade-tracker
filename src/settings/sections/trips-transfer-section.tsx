import { useState, useRef } from "react";
import { firstErrors } from "@/core/file-errors";
import { SaveError } from "@/components/feedback/save-error";
import { localDay } from "@/core/local-day";
import { EXPORT_FAILED, useSave, useSayIfLeft } from "@/hooks/use-save";
import { exportTripsData, downloadAsFile } from "@/services/export-service";
import { validateTripsImportData, importTripsData, type TripsImportResult } from "@/services/import-service";
import {
  AddedSummary,
  ConfirmModal,
  ErrorNote,
  OUTLINE_BUTTON_CLASS,
  SectionCard,
  SectionNote,
  SuccessNote,
} from "../parts";

export function TripsTransferSection() {
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<TripsImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [pendingData, setPendingData] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const { save: tryExport, error: exportError } = useSave();
  const sayIfLeft = useSayIfLeft();

  function handleExport() {
    void tryExport(
      async () => {
        const json = await exportTripsData();
        const timestamp = localDay(new Date());
        downloadAsFile(json, `tradetracker-trips-${timestamp}.json`, "application/json");
      },
      { failed: EXPORT_FAILED, left: "The trips were not exported." },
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
        const validation = validateTripsImportData(parsed);
        if (!validation.valid) {
          setError(`Invalid file: ${firstErrors(validation.errors)}`);
          return;
        }
        setPendingData(text);
        setShowConfirm(true);
      } catch {
        setError("Could not parse file. Make sure it is a valid JSON trips export.");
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
      const imported = await importTripsData(data);
      setResult(imported);
      setPendingData(null);
    } catch (err) {
      console.error(err);
      // the import is one transaction, so a refusal leaves the phone as it was
      if (!sayIfLeft(err, "The trips were not imported.", () => importTripsData(data))) {
        setError("The trips were not imported. Nothing on this phone was changed.");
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
      <SectionCard title="Export / Import Trips">
        <SectionNote>
          Export all trip data (trips, stores, and price history) as a JSON file, or import from a
          previously exported file. Importing adds the trips, stores and items this phone lacks, and
          overwrites nothing you already have.
        </SectionNote>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={handleExport}
            className={`flex-1 ${OUTLINE_BUTTON_CLASS}`}
          >
            Export Trips
          </button>
          <label className={`flex-1 text-center ${OUTLINE_BUTTON_CLASS}`}>
            {importing ? "Importing..." : "Import Trips"}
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
              noun="trip"
              skippedTail="already imported"
            />
            {result.mended && (
              <p>
                {result.mended === 1
                  ? "1 line already on this phone got its item back."
                  : `${result.mended} lines already on this phone got their item back.`}
              </p>
            )}
          </SuccessNote>
        )}
      </SectionCard>

      {showConfirm && (
        <ConfirmModal
          title="Import Trips?"
          message="Trips, stores and items this phone lacks will be added, and nothing you already have will be overwritten."
          confirmLabel="Import"
          confirmClass="bg-blue-600 hover:bg-blue-700"
          onCancel={handleCancelImport}
          onConfirm={handleConfirmImport}
        />
      )}
    </>
  );
}
