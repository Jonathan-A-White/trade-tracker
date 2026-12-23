# React + TypeScript + Vite

The app's vision: [VISION.md](VISION.md).

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

<!-- toc -->

- [The forms tutor: Let the tutor do it](#the-forms-tutor-let-the-tutor-do-it)
- [Moving to a new address](#moving-to-a-new-address)
- [React Compiler](#react-compiler)
- [Expanding the ESLint configuration](#expanding-the-eslint-configuration)
- [Docs](#docs)
- [Credits](#credits)
  - [Libraries in the app](#libraries-in-the-app)
  - [Tools that build and test the app](#tools-that-build-and-test-the-app)
  - [Data](#data)
  - [Services](#services)
  - [Ideas and the tools that built the app](#ideas-and-the-tools-that-built-the-app)

<!-- /toc -->

## The forms tutor: Let the tutor do it

No form without a tutor. Each of the app's three forms has a **Let the tutor do it** button at its top: the tutor asks for one field at a time in plain words, fills the field he answers, and when every required field holds something offers **Send**, which he taps himself (the tutor never sends).

| Form | Fields | Pages | Command |
| --- | --- | --- | --- |
| `ItemForm` (`src/components/forms/item-form.tsx`) | Barcode or PLU Code, Name, Price, Unit Type (Each, Per Pound), Category | new item, item detail, add item, active trip | `item-save` |
| `StoreForm` (`src/components/forms/store-form.tsx`) | Store Name, City, State, Notes | new store, edit store, new trip | `store-save` |
| Identify Item (`src/components/forms/fix-unknown-item-modal.tsx`) | Name, Barcode or PLU, Unit Type, Category | the trip pages that fix an unknown item | `identify-item` |

- The door is `src/tutor/form-door.tsx` (`FormDoor`); the forms and commands live in `src/tutor/form-commands.ts`, the request and the factory client in `src/tutor/form-talk.ts`. The forms come from `@voice-kit/forms` (the `voice-kit` package, pinned by commit).
- Every free-text box has `@voice-kit/composer`'s `MicField` beside it, placed by `src/components/forms/mic-row.tsx` (`MicRow`): a new free-text box wraps itself in one. Numbers, barcodes, searches and secrets get none.
- Each command is a `confirm` command: its `send` is the page's own `onSubmit` (the modal's own save), so the form's Save and the door's Send run the same handler with the same values.
- The tutor is the grind `grinds/form-talk.json` (instructions `grinds/form-talk.md`, schemas `schemas/form-talk-input-1.0.schema.json` and `schemas/form-talk-answer-1.0.schema.json`, examples under `grinds/examples/form-talk/`). It is reached through the factory (`FactoryProvider` gives the forms their way to ask only while the door is licensed); with no factory the button says so and the form works as it always did.

## Moving to a new address

The app's address is https://trade.allmymind.org. The old one, https://jonathan-a-white.github.io/trade-tracker/, is retired after the move: until both phones have unpacked, the Pages workflow (`.github/workflows/deploy.yml`) keeps publishing it with `VITE_MOVED_TO=https://trade.allmymind.org`, and a build with that set shows a banner on every screen (`src/move/MovedBanner.tsx`) saying the app has moved, with **Pack up** (opens Settings > Move) and **Later** (hides it until the next launch). A build without it, such as the new address's, has no banner.

Everything the app holds is on the phone, per address, so a new address is a new empty app. **Settings > Move > Pack up this phone** (`src/settings/sections/move-section.tsx`) writes one file, `tradetracker-move-<date>.json`, that the new address unpacks (`src/move/unpack.ts`).

**The steps, on each phone** (his, then hers; the two phones share nothing but the backend's alert feed, so each packs and unpacks itself):

1. At the old address, Settings > Move > **Pack up this phone**. A file `tradetracker-move-<date>.json` lands in Downloads and the screen says what it holds and to open the new address and Unpack. Packing deletes nothing and unsubscribes the old address's push.
2. Open `https://trade.allmymind.org` in Chrome and install it (Add to Home screen). On Android, open Settings > Apps > Trade Tracker > **Supported web addresses** and switch `trade.allmymind.org` ON, so links open the installed app.
3. Home shows **Moving from the old address? Unpack** while the phone has no key yet (Settings > Move has **Unpack from a file** too, always). Tap it and pick the file. A phone that already holds something is asked before it is replaced. The app then reloads itself, and Home says what came ("Unpacked: 2 stores, 2 items, 1 trips, …").
4. Settings > Factory shows the same public key, locked: unlock it with the 12 words, then tap **Use fingerprint** to enrol the new address's fingerprint. Notify me (on Home, with Family On) is offered again: tap it, and the phone's card list is posted again.
5. The old app's icon can then be removed.

**What the pack holds** (`src/move/pack.ts`):

- every table of the database (`db.tables`, so a table added later is carried): stores, items, trips, trip lines, price history, pending lookups with their photos, the YNAB tables and My cards;
- every localStorage key the app owns, from the one list in `src/move/keys.ts` (a test fails when the source uses a `tradetracker…` or `bsv-kit.` storage key that list lacks): the theme and switches, whose phone this is, the Sort data, the factory key's copies and public half, the sealed YNAB token (carried sealed, never opened) and bsv-kit's licence.

The licence hangs off the factory key, not the address, so carrying the key carries the licence (the new address reads the same key's licence from the chain, nothing new is issued); the YNAB token is sealed under that key, so YNAB stays connected (it shows "Connected as <budget>" before the key is even unlocked, and refreshes once it is).

**What Unpack does** (`restoreFromPack` in `src/move/unpack.ts`): it refuses, in a plain sentence, a file that is not a Trade Tracker pack, one of a version it does not read, one made by a newer schema, and one packed at this same address ("This file was packed at this address"). Otherwise it empties every table and the app's own keys, writes the pack's rows and keys, drops the keys marked `perAddress` in `src/move/keys.ts` (the fingerprint's wrapped copy and credential id), unsubscribes any push subscription this address has, and returns the counts it shows. The database is replaced in one transaction, so a failure leaves the phone as it was.

**What does not move**, because the browser keeps it per address and it is set again at the new one:

- the fingerprint unlock (a passkey is bound to the hostname): Unpack drops the old credential, and the door enrols again after the 12 words open the key;
- notifications (a push subscription is bound to the origin; packing unsubscribes the old one, and the backend drops it on its next send): Notify me is offered again;
- bsv-kit's unlocked-key session (a non-extractable key in the browser's IndexedDB), so the new address asks for the 12 words once;
- the service worker's caches, which fill again from the network.

**What a phone that has unpacked but not yet enrolled the fingerprint sees** (every screen that assumes a key exists):

| Screen | It shows |
| --- | --- |
| Settings > Factory | the restored public key, "A key is kept on this device. Unlock it with your 12 words.", the 12 words box; after Unlock, **Use fingerprint** |
| Licence gate (receipt and lookup sends, `src/factory/send-hold.tsx`) | "Not sent: factory key is locked. Settings > Factory > Unlock" until the words are entered; the licence itself reads held for the restored key |
| Receipt card (`src/factory/door-words.ts`) | "Locked. Unlock with your fingerprint to read a receipt." (it names the fingerprint, which is not yet enrolled: the words are the way in until it is) |
| Home, Sort sheet (Family) | "Unlock the key" under Settings > Factory in place of the family's charges; Notify me waits for the unlocked, licensed key |
| Settings > Family | the switch asks to "Unlock the key" first |
| Settings > YNAB | "Connected as <budget>" at once; refreshing the cache or choosing a budget asks to unlock the key first |

The two-origin proof is `tests/e2e/move.spec.ts` (`npm run e2e`): the build is served once and `http://localhost:<port>` and `http://127.0.0.1:<port>` are two origins to the browser, so the file packed at one is unpacked at the other.

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```
npm warn exec The following package was not found and will be installed: tsx@4.23.15

## Docs

- [Module map](docs/module-map.md): each module's one responsibility and API, the files most stories collide on, and the refactors and shared libraries that would let stories run in parallel.
- [Best-practices audit](docs/best-practices-audit.md): every line of the factory's PWA checklist and the newer rules, pass / fail / not applicable with evidence, and the failures ranked into fix stories.

## Credits

> “If I have seen further it is by standing on the shoulders of Giants.” — Isaac Newton, letter to Robert Hooke, 1675

TradeTracker is built on other people's work, so we name every source, say what we use it for and under what licence, and say what we changed. The same list is in the app, under Settings > About > Credits and thanks (source: `src/content/credits.ts`).

A source added or removed changes its credit in the same commit, and the test (`src/content/credits-check.test.ts`) says so: it fails on a runtime dependency with no credit, a credit for a package that is no longer a dependency, and a bundled font or data file with no credit.

### Libraries in the app

- [React](https://react.dev): The user interface (react and react-dom). Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [React Router](https://reactrouter.com): Moving between screens. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [Dexie.js](https://dexie.org): Storing every trip, item and price on your phone in IndexedDB, and keeping the screens in step with it (dexie and dexie-react-hooks). Licence: [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0). Changes: None.
- [Recharts](https://recharts.org): The price and spending charts in Reports. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [Tailwind CSS](https://tailwindcss.com): All the styling (tailwindcss and its Vite plugin). Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [barcode-detector](https://github.com/Sec-ant/barcode-detector): Reading barcodes with the camera on phones that have no built-in barcode reader. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [zxing-wasm](https://github.com/Sec-ant/zxing-wasm): The barcode reading engine inside barcode-detector (a WebAssembly build of ZXing-C++). Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [ZXing-C++](https://github.com/zxing-cpp/zxing-cpp): The barcode decoder that zxing-wasm is built from. Licence: [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0). Changes: None.
- [qrcode](https://github.com/soldair/node-qrcode): Drawing this phone's key as a QR code in Settings, so Postern can scan it. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [bsv-kit](https://github.com/Jonathan-A-White/bsv-kit): The factory key, the licence check and the signed requests to the factory door. Licence: [MIT](https://opensource.org/license/mit). Changes: Our own library, pinned to a commit.
- [voice-kit](https://github.com/Jonathan-A-White/voice-kit): Lets the tutor ask for a form's fields one at a time and fill them in, and puts a hold-to-talk microphone beside each free-text box. Licence: [MIT](https://opensource.org/license/mit). Changes: Our own library, pinned to a commit.
- [pwa-kit](https://github.com/Jonathan-A-White/pwa-kit): Finds a new build and offers the Update ready bar, and shows What's new from the change list. Licence: [MIT](https://opensource.org/license/mit). Changes: Our own library, pinned to a commit.

### Tools that build and test the app

- [Vite](https://vite.dev): The build and the dev server. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [vite-plugin-pwa](https://vite-pwa-org.netlify.app): Makes the app installable and keeps it working offline. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [Workbox](https://developer.chrome.com/docs/workbox): The service worker that caches the app for offline use. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [TypeScript](https://www.typescriptlang.org): The language the app is written in. Licence: [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0). Changes: None.
- [Vitest](https://vitest.dev): Running the tests. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [Testing Library](https://testing-library.com): Testing the screens the way a person uses them. Licence: [MIT](https://opensource.org/license/mit). Changes: None.
- [fake-indexeddb](https://github.com/dumbmatter/fakeIndexedDB): A stand-in for the phone's database in tests. Licence: [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0). Changes: None.

### Data

- [Open Food Facts](https://world.openfoodfacts.org): The Trader Joe's barcodes you can add from Settings were taken from it. Licence: [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Changes: Kept only the barcode and product name, and added our own category and typical price.
- [IFPS PLU codes](https://www.ifpsglobal.com/plu-codes): The produce PLU codes you can add from Settings come from the International Federation for Produce Standards' list. Licence: [Public reference codes](https://www.ifpsglobal.com/plu-codes). Changes: Kept a common subset, and added our own category, unit and typical price.

### Services

- [Postern](https://postern.allmymind.org): The factory door: checks your licence and carries photo lookups to the factory when you use them. Nothing is sent unless you do. Licence: [Our own service](https://github.com/Jonathan-A-White). Changes: None.
- [WhatsOnChain](https://whatsonchain.com): Reads the public chain to check that your factory licence is held. Licence: [WhatsOnChain terms](https://whatsonchain.com/terms). Changes: None; read only.
- [Claude](https://www.anthropic.com/claude): Reads the package and shelf-tag photos in a lookup and answers with the item's name, category and price. Licence: [Anthropic terms](https://www.anthropic.com/legal/commercial-terms). Changes: None.

### Ideas and the tools that built the app

- [Claude Code](https://www.anthropic.com/claude-code): Wrote much of this app's code, under our direction. Licence: [Anthropic terms](https://www.anthropic.com/legal/commercial-terms). Changes: None.
- [Beads, by Steve Yegge](https://github.com/steveyegge/beads): The way our factory tracks work as small linked tasks. Licence: [MIT](https://opensource.org/license/mit). Changes: An idea we borrowed, not code we ship.
- [Gas Town, by Steve Yegge](https://github.com/steveyegge/gastown): The idea of a factory of agents with roles, which shaped how we build. Licence: [MIT](https://opensource.org/license/mit). Changes: An idea we borrowed, not code we ship.
