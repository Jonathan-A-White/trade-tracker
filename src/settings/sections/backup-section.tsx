import type { MouseEvent } from "react";
import { Link, useNavigate } from "react-router";
import { link } from "pwa-kit/settings";
import { SETTINGS_PATH } from "../registry";
import { CARD_CLASS, SectionNote } from "../parts";

/** The way to the Data screen: the full backup, its restore and the CSV files. */
export function BackupSection() {
  const navigate = useNavigate();

  // Settings is one long page, so this screen's history entry is first made to name this row: Back then lands here, not at the top.
  async function open(event: MouseEvent) {
    event.preventDefault();
    await navigate(link("backup", SETTINGS_PATH), { replace: true });
    await navigate("/export");
  }

  return (
    <Link to="/export" onClick={(event) => void open(event)} className={`flex items-center gap-3 ${CARD_CLASS}`}>
      <div className="flex-1 min-w-0 space-y-1">
        <h2 className="text-sm font-medium text-gray-700 dark:text-gray-300">Backup and CSV</h2>
        <SectionNote>Back up stores, items, trips and prices to one file, restore it, or export CSV files.</SectionNote>
      </div>
      <span aria-hidden="true" className="text-xl text-gray-400 dark:text-gray-500">
        ›
      </span>
    </Link>
  );
}
