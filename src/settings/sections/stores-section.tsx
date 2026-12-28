import { ScreenLinkCard } from "../parts";

/** The way to the Stores screen: add, correct or delete a store. */
export function StoresSection() {
  return (
    <ScreenLinkCard
      rowKey="stores"
      to="/stores"
      title="Stores"
      note="The shops you buy at: add one, correct its name or delete it."
    />
  );
}
