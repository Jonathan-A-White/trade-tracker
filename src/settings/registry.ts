import { rowsInOrder } from "pwa-kit/settings";
import type { SettingsGroup, SettingsRow, SettingsSection } from "pwa-kit/settings";

// Every setting the Settings screen has, declared once (pwa-kit/settings). The screen draws exactly these rows, the search finds them by
// name, hint and help, and a link (link(key, SETTINGS_PATH)) opens the screen at one. A new setting is a row here plus the block or
// field that draws it inside a <SettingRow settingKey>; src/pages/settings-page.test.tsx fails when a row is drawn twice or not at all.

/** The blocks of the screen, each a section of the kit. */
export type SectionId =
  | "appearance"
  | "factory"
  | "ynab"
  | "family"
  | "storage"
  | "move"
  | "backup"
  | "stores"
  | "plu-codes"
  | "tj-barcodes"
  | "tj-receipt"
  | "items-transfer"
  | "trips-transfer"
  | "ai-trip"
  | "danger-zone"
  | "about";

export type GroupId = "display" | "factory" | "connections" | "data" | "about";

/** The route the screen is mounted at (a link to a row is `${SETTINGS_PATH}?setting=<key>`). */
export const SETTINGS_PATH = "/settings";

/** In the order the screen draws them. */
export const SECTIONS: readonly SettingsSection<SectionId>[] = [
  { id: "appearance", title: "Appearance" },
  { id: "factory", title: "Factory" },
  { id: "ynab", title: "YNAB" },
  { id: "family", title: "Family" },
  { id: "storage", title: "Storage Usage" },
  { id: "move", title: "Move" },
  { id: "backup", title: "Backup and CSV" },
  { id: "stores", title: "Stores" },
  { id: "plu-codes", title: "Produce PLU Codes" },
  { id: "tj-barcodes", title: "Trader Joe's Barcodes" },
  { id: "tj-receipt", title: "TJ's Receipt (03/14/2026)" },
  { id: "items-transfer", title: "Export / Import Items" },
  { id: "trips-transfer", title: "Export / Import Trips" },
  { id: "ai-trip", title: "Import Trip from AI" },
  { id: "danger-zone", title: "Danger Zone" },
  { id: "about", title: "About" },
];

/** Each group holds sections that sit next to each other in SECTIONS. */
export const GROUPS: readonly SettingsGroup<SectionId, GroupId>[] = [
  { id: "display", title: "Display", hint: "Dark or light mode.", sections: ["appearance"] },
  { id: "factory", title: "Factory", hint: "This phone's key, licence and backend.", sections: ["factory"] },
  { id: "connections", title: "Connections", hint: "Other services this app can work with, each off until you turn it on.", sections: ["ynab", "family"] },
  {
    id: "data",
    title: "Your data",
    hint: "Storage, moving, price lists, backups, imports and clearing.",
    sections: ["storage", "move", "backup", "stores", "plu-codes", "tj-barcodes", "tj-receipt", "items-transfer", "trips-transfer", "ai-trip", "danger-zone"],
  },
  { id: "about", title: "About", hint: "Version and credits.", sections: ["about"] },
];

/** A row whose key is its section's id is drawn around the whole block; any other is a field inside a block. */
export const ROWS: readonly SettingsRow<SectionId>[] = rowsInOrder<SectionId, SettingsRow<SectionId>>(SECTIONS, [
  {
    key: "appearance",
    section: "appearance",
    label: "Appearance",
    hint: "Dark or light mode.",
    help: "Switch the app between dark mode and light mode. The choice is kept on this device.",
  },
  {
    key: "factory",
    section: "factory",
    label: "Factory",
    hint: "Make, unlock and check this phone's key and licence.",
    help: "The key is made and kept on this device only. Unlock it with your fingerprint or your 12 words. The licence says whether the factory will answer this phone.",
  },
  {
    key: "backend",
    section: "factory",
    label: "Backend",
    hint: "The address of the factory this phone sends lookups to.",
    help: "Leave it as it is unless you run your own backend. It is kept on this device.",
  },
  {
    key: "ynab",
    section: "ynab",
    label: "YNAB",
    hint: "Connect your YNAB budget so this app can fit around it.",
    help: "Off until you turn it on. It needs a Personal Access Token from YNAB (app.ynab.com > Account Settings > Developer Settings > New Token); the token is kept sealed under your key on this device, and the budget's categories, accounts and payees are copied here.",
  },
  {
    key: "ideas-spend",
    section: "ynab",
    label: "Budget ideas: dollars a year",
    hint: "A kind of spend is proposed as a category once it passes this many dollars over the last twelve months.",
    help: "Budget ideas looks at what went to Stuff I Forgot to Budget For. A group is proposed when it passes this many dollars over twelve months, or the number of charges below. Default 150.",
  },
  {
    key: "ideas-charges",
    section: "ynab",
    label: "Budget ideas: charges",
    hint: "...or once it has this many charges.",
    help: "A group is proposed when it passes the dollars above over twelve months, or this many charges. Default 3.",
  },
  {
    key: "ideas-reasons",
    section: "ynab",
    label: "Budget ideas: your reasons",
    hint: "The reasons you gave when you replied to a Budget idea.",
    help: "A reply that gives a reason is kept here and read with your next reply. A payee a reason rules out is not proposed again. Remove a reason to let its ideas come back.",
  },
  {
    key: "short-mode",
    section: "ynab",
    label: "When a category is short",
    hint: "Strict holds back a charge its category cannot cover; Cleanup mode lets it through with a warning.",
    help: "Strict (the default) keeps the books in real dollars: on the Sort sheet Done is off and says which category is short, and a payee rule does not approve the charge, it waits in Clean up with the shortfall. Cleanup mode lets it through: Done warns that the category will be short and records the charge, and a payee rule approves it and says on Home how far over budget the category went.",
  },
  {
    key: "family",
    section: "family",
    label: "Family",
    hint: "Share one mail address so the family's card alerts come here.",
    help: "Off until you turn it on. It gives the family one alert address on the backend, with the Gmail filter that forwards your bank's alerts to it, Gmail's confirmation link when it arrives, and the cards you tell it about: whose each is and which YNAB account it maps to.",
  },
  {
    key: "storage",
    section: "storage",
    label: "Storage Usage",
    hint: "How much space the app uses on this device.",
  },
  {
    key: "move",
    section: "move",
    label: "Move",
    hint: "Pack up this phone into one file to carry it to a new address.",
    help: "Writes one file with everything this phone holds: the stores, items, trips, prices and pending photos, the factory key, the licence and YNAB. Nothing is deleted. The fingerprint unlock and notifications are per address and are set again at the new one.",
  },
  {
    key: "backup",
    section: "backup",
    label: "Backup and CSV",
    hint: "Back up stores, items, trips and prices to one file, restore it, or export CSV files.",
  },
  {
    key: "stores",
    section: "stores",
    label: "Stores",
    hint: "The shops you buy at: add one, correct its name or delete it.",
  },
  {
    key: "plu-codes",
    section: "plu-codes",
    label: "Produce PLU Codes",
    hint: "Load common fruit and vegetable PLU codes with approximate prices.",
    help: "Existing items are not overwritten.",
  },
  {
    key: "tj-barcodes",
    section: "tj-barcodes",
    label: "Trader Joe's Barcodes",
    hint: "Load popular Trader Joe's product barcodes with approximate prices.",
    help: "Existing items are not overwritten.",
  },
  {
    key: "tj-receipt",
    section: "tj-receipt",
    label: "TJ's Receipt (03/14/2026)",
    hint: "Load the items from the Trader Joe's Danbury receipt with prices as purchased.",
    help: "Items with placeholder barcodes (TJR prefix) can be updated by scanning the actual product. Existing items are not overwritten.",
  },
  {
    key: "items-transfer",
    section: "items-transfer",
    label: "Export / Import Items",
    hint: "Save all items to a JSON file, or add items from one.",
    help: "Importing adds items without overwriting existing ones, and leaves out an item whose barcode is already on this phone.",
  },
  {
    key: "trips-transfer",
    section: "trips-transfer",
    label: "Export / Import Trips",
    hint: "Save all trips, stores and price history to a JSON file, or add them from one.",
    help: "Importing adds the trips, stores and items this phone lacks, and overwrites nothing you already have.",
  },
  {
    key: "ai-trip",
    section: "ai-trip",
    label: "Import Trip from AI",
    hint: "Import a trip JSON made by AI from an Export for AI and a receipt.",
    help: "Creates a new completed trip with all its items. It needs a factory licence.",
  },
  {
    key: "danger-zone",
    section: "danger-zone",
    label: "Danger Zone",
    hint: "Clear all data on this device.",
    help: "Permanently deletes all stores, items, trips, price history, waiting lookups, family cards and purchases not yet sent to YNAB. It cannot be undone.",
  },
  {
    key: "about",
    section: "about",
    label: "About",
    hint: "The app's version, where it keeps data, and credits.",
  },
]);
