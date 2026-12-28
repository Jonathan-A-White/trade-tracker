import { ScreenLinkCard } from "../parts";

/** The way to the Data screen: the full backup, its restore and the CSV files. */
export function BackupSection() {
  return (
    <ScreenLinkCard
      rowKey="backup"
      to="/export"
      title="Backup and CSV"
      note="Back up stores, items, trips and prices to one file, restore it, or export CSV files."
    />
  );
}
