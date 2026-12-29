import Dexie from "dexie";
import { vault } from "bsv-kit/bsv";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create } from "qrcode";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { FactorySettings } from "@/components/factory/factory-settings";
import type { PasskeyPort } from "@/services/passkey";
import * as factoryService from "@/services/factory-service";
import { ToastProvider } from "@/contexts/toast-context";
import { endTheDay } from "@/test/end-the-day";
import { Leaving, holdToRefuse, leaveThenRefuse, tryAgain } from "@/test/leaving";

const PUBLIC_KEY = "tradetracker-factory-public";

const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};

function renderFactorySettings() {
  localStorage.setItem("tradetracker-theme", "light");
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <FactoryProvider
          checkLicence={async () => ({ state: "none", checkedAt: "2026-10-10T00:00:00.000Z" })}
          passkeyPort={noWebAuthn}
        >
          <FactorySettings />
        </FactoryProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

/** The dark modules of an SVG path made of one `M<col> <row>h1v1h-1z` square per module. */
function modulesFromPath(path: string, size: number): boolean[] {
  const dark = new Array<boolean>(size * size).fill(false);
  for (const m of path.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    dark[Number(m[2]) * size + Number(m[1])] = true;
  }
  return dark;
}

describe("FactorySettings public key", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  async function makeKeyAndGetHex(user: ReturnType<typeof userEvent.setup>): Promise<string> {
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText(/Key made/);
    return localStorage.getItem(PUBLIC_KEY)!;
  }

  it("shows the key as a QR code labelled for a screen reader, above the key text and Copy", async () => {
    const user = userEvent.setup();
    renderFactorySettings();
    const hex = await makeKeyAndGetHex(user);

    const qr = await screen.findByRole("img", { name: "This phone's key as a QR code" });
    const text = screen.getByText(hex);
    const copy = screen.getByRole("button", { name: "Copy" });
    expect(qr.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(qr.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("Licence")).toBeInTheDocument();
  });

  it("draws exactly the modules of the key, with a quiet zone of 4 and at least 192 px", async () => {
    const user = userEvent.setup();
    renderFactorySettings();
    const hex = await makeKeyAndGetHex(user);

    const qr = await screen.findByRole("img", { name: "This phone's key as a QR code" });
    const expected = create(hex, { errorCorrectionLevel: "M" }).modules;
    const path = qr.querySelector("path")!.getAttribute("d")!;
    expect(modulesFromPath(path, expected.size)).toEqual(Array.from(expected.data, Boolean));

    const extent = expected.size + 8;
    expect(qr.getAttribute("viewBox")).toBe(`-4 -4 ${extent} ${extent}`);
    expect(Number(qr.getAttribute("width"))).toBeGreaterThanOrEqual(192);
    expect(Number(qr.getAttribute("height"))).toBeGreaterThanOrEqual(192);
  });

  it("keeps the key text in a monospace font with slashed zeros", async () => {
    const user = userEvent.setup();
    renderFactorySettings();
    const hex = await makeKeyAndGetHex(user);

    const text = screen.getByText(hex);
    expect(text).toHaveClass("font-mono");
    expect(text).toHaveClass("slashed-zero");
    expect(within(text.parentElement!).getByText("Public key")).toBeInTheDocument();
  });

  it("shows no QR before there is a key", () => {
    renderFactorySettings();
    expect(screen.queryByRole("img", { name: "This phone's key as a QR code" })).toBeNull();
  });
});

describe("FactorySettings while Unlock is running", () => {
  beforeEach(() => {
    localStorage.clear();
    // a key is kept and no unlock of today: the door is locked
    localStorage.setItem(PUBLIC_KEY, "02".padEnd(66, "a"));
  });
  afterEach(() => vi.restoreAllMocks());

  it("the 12 words box refuses typing while Unlock is running, and holds its text when the unlock fails", async () => {
    let refuse!: (err: Error) => void;
    vi.spyOn(factoryService, "unlockWithWords").mockImplementation(
      () => new Promise((_, reject) => (refuse = reject)),
    );
    const user = userEvent.setup();
    renderFactorySettings();
    const box = screen.getByLabelText("12 words");
    await user.type(box, "one two");
    await user.click(screen.getByRole("button", { name: "Unlock" }));

    await user.type(box, " three");
    expect(box).toHaveValue("one two");
    expect(box).toBeDisabled();
    expect(box).toHaveClass("disabled:opacity-50");

    refuse(new Error("Those words do not open this key."));
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).toHaveValue("one two");
    expect(screen.getByText("Those words do not open this key.")).toBeInTheDocument();
  });
});

describe("FactorySettings fails after leaving", () => {
  const port: PasskeyPort = {
    isAvailable: () => true,
    create: async () => ({ credentialId: new Uint8Array([1, 2, 3, 4]).buffer, prfSupported: true }),
    getPrfSecret: async () => new Uint8Array(32).fill(7).buffer,
  };

  beforeEach(async () => {
    localStorage.clear();
    await endTheDay();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  function renderLeavable(passkeyPort: PasskeyPort = noWebAuthn) {
    return render(
      <ToastProvider>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "2026-10-10T00:00:00.000Z" })} passkeyPort={passkeyPort}>
          <Leaving>
            <FactorySettings />
          </Leaving>
        </FactoryProvider>
      </ToastProvider>,
    );
  }

  /** A key kept on the device, locked; with a fingerprint copy when asked. */
  async function seedKey(fingerprint = false) {
    const storage = factoryService.browserStorage();
    const made = await factoryService.makeKey(storage);
    await factoryService.keepPublicKey(storage, made.publicKeyHex);
    if (fingerprint) await factoryService.addFingerprint(storage, port, made.key);
    return made;
  }

  async function unlock(user: ReturnType<typeof userEvent.setup>, phrase: string) {
    await user.type(screen.getByLabelText("12 words"), phrase);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    await screen.findByText("Key unlocked for today.");
  }

  async function press(user: ReturnType<typeof userEvent.setup>, name: string) {
    const button = await screen.findByRole("button", { name });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
  }

  it("Make key: the notice says so, and Try again makes it and shows the 12 words", async () => {
    const write = holdToRefuse(factoryService, "makeKey");
    const user = userEvent.setup();
    renderLeavable();

    await press(user, "Make key");
    await leaveThenRefuse(user, write, "The key was not made. no room");

    await user.click(screen.getByRole("button", { name: "Try again" }));
    const said = await screen.findByText(/^Key made\. Write down these 12 words/);
    expect(said.textContent!.split(":")[1].trim().split(" ")).toHaveLength(12);
    expect(localStorage.getItem(PUBLIC_KEY)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/^Key made/)).not.toBeInTheDocument();
  });

  it("unlock with words: the notice says so, and Try again unlocks", async () => {
    const made = await seedKey();
    const write = holdToRefuse(factoryService, "unlockWithWords");
    const user = userEvent.setup();
    renderLeavable();

    await user.type(screen.getByLabelText("12 words"), made.phrase);
    await press(user, "Unlock");
    const words = "The key was not unlocked. no room";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(write.spy).toHaveBeenCalledTimes(2);
  });

  it("Unlock with fingerprint: the notice says so, and Try again unlocks", async () => {
    await seedKey(true);
    const write = holdToRefuse(factoryService, "unlockWithFingerprint");
    const user = userEvent.setup();
    renderLeavable(port);

    await press(user, "Unlock with fingerprint");
    await waitFor(() => expect(write.spy).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => write.refuse());
    expect(await screen.findByText(/^The key was not unlocked with your fingerprint\./)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/^The key was not unlocked/)).not.toBeInTheDocument());
  });

  it("Use fingerprint: the notice says so, and Try again sets it up", async () => {
    const made = await seedKey();
    const user = userEvent.setup();
    renderLeavable(port);
    await unlock(user, made.phrase);
    const write = holdToRefuse(factoryService, "addFingerprint");

    await press(user, "Use fingerprint");
    await waitFor(() => expect(write.spy).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => write.refuse());
    expect(await screen.findByText(/^The fingerprint was not set up\./)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/^The fingerprint was not set up/)).not.toBeInTheDocument());
    expect(factoryService.hasFingerprintCopy()).toBe(true);
  });

  it("Remove fingerprint: the notice says so, and Try again removes it", async () => {
    const made = await seedKey(true);
    const user = userEvent.setup();
    renderLeavable(port);
    await unlock(user, made.phrase);
    const write = holdToRefuse(factoryService, "removeFingerprint");

    await press(user, "Remove fingerprint");
    await press(user, "Remove");
    const words = "The fingerprint was not removed. no room";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(factoryService.hasFingerprintCopy()).toBe(false);
  });

  it("Copy: the notice says so, and Try again copies", async () => {
    await seedKey();
    const user = userEvent.setup();
    const write = holdToRefuse(navigator.clipboard, "writeText");
    renderLeavable();

    await press(user, "Copy");
    const words = "The public key was not copied.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await navigator.clipboard.readText()).toBe(localStorage.getItem(PUBLIC_KEY));
  });

  /** localStorage refuses the Backend address until `allow`. */
  function refuseBackendWrite() {
    const real = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === factoryService.FACTORY_BACKEND_KEY) throw new Error("no room");
      real.call(this, key, value);
    });
    return { allow: () => spy.mockRestore() };
  }

  it("a typed Backend address refused as he leaves: the screen still draws, a notice says so, and Try again keeps it", async () => {
    const refused = refuseBackendWrite();
    const user = userEvent.setup();
    renderLeavable();

    await user.type(screen.getByLabelText("Backend"), "x");
    // leave without a blur: the box is only taken away
    act(() => screen.getByRole("button", { name: "leave" }).click());
    expect(screen.getByText("elsewhere")).toBeInTheDocument();
    const words = "The backend address was not saved.";
    expect(await screen.findByText(words)).toBeInTheDocument();

    refused.allow();
    await tryAgain(user, words);
    expect(localStorage.getItem(factoryService.FACTORY_BACKEND_KEY)).toMatch(/x$/);
  });

  it("a typed Backend address refused while he is there is said on the page", async () => {
    refuseBackendWrite();
    const user = userEvent.setup();
    renderLeavable();

    await user.type(screen.getByLabelText("Backend"), "x");
    await user.tab();
    expect(await screen.findByText("The backend address was not saved.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });
});

describe("Factory: these places in plain words (mw-mr4xgrw.247)", () => {
  const logged = vi.fn();
  const full = () => new DOMException("QuotaExceededError: the disk is full", "QuotaExceededError");
  const webAuthn: PasskeyPort = {
    isAvailable: () => true,
    create: async () => ({ credentialId: new Uint8Array([1, 2, 3, 4]).buffer, prfSupported: true }),
    getPrfSecret: async () => new Uint8Array(32).fill(7).buffer,
  };

  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(console, "error").mockImplementation(logged);
  });
  afterEach(() => {
    logged.mockReset();
    vi.restoreAllMocks();
  });

  async function shows(words: string, err: unknown) {
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("disk is full");
    expect(logged).toHaveBeenCalledWith(err);
  }

  it("Make key", async () => {
    const err = full();
    vi.spyOn(factoryService, "makeKey").mockRejectedValueOnce(err);
    const user = userEvent.setup();
    renderFactorySettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await shows("The key was not made.", err);
  });

  it("Unlock, and the app's own refusal still says why", async () => {
    const user = userEvent.setup();
    const first = renderFactorySettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText(/Key made/);
    first.unmount();
    await endTheDay();
    renderFactorySettings();
    await user.click(await screen.findByRole("button", { name: "Unlock" }));
    expect(await screen.findByText("Type your 12 words first.")).toBeInTheDocument();

    const err = full();
    vi.spyOn(factoryService, "unlockWithWords").mockRejectedValueOnce(err);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    await shows("The key was not unlocked.", err);
  });

  it("Remove fingerprint", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={webAuthn}>
          <FactorySettings />
        </FactoryProvider>
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: "Make key" }));
    const remove = await screen.findByRole("button", { name: "Remove fingerprint" });
    const err = full();
    vi.spyOn(factoryService, "removeFingerprint").mockRejectedValueOnce(err);
    await waitFor(() => expect(remove).toBeEnabled());
    await user.click(remove);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await shows("The fingerprint was not removed.", err);
  });

  it("the notice after he leaves names what was not done, with none of the error's text", async () => {
    const user = userEvent.setup();
    let refuse!: (err: unknown) => void;
    const made = vi.spyOn(factoryService, "makeKey").mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)));
    render(
      <ToastProvider>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={noWebAuthn}>
          <Leaving>
            <FactorySettings />
          </Leaving>
        </FactoryProvider>
      </ToastProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await waitFor(() => expect(made).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => refuse(new Dexie.DatabaseClosedError("the disk is full")));
    expect(await screen.findByText("The key was not made.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("disk is full");
  });
});

describe("FactorySettings words after leaving (mw-mr4xgrw.307)", () => {
  const WORDS = /^Key made\. Write down these 12 words; they are shown only now: /;
  const prfRefused: PasskeyPort = {
    isAvailable: () => true,
    create: async () => ({ credentialId: new Uint8Array([1, 2, 3, 4]).buffer, prfSupported: true }),
    getPrfSecret: async () => null,
  };

  beforeEach(async () => {
    localStorage.clear();
    await endTheDay();
  });
  afterEach(() => vi.restoreAllMocks());

  /** The next makeKey stays open until `finish`, which lets the real one run. */
  function holdMakeKey() {
    const real = factoryService.makeKey;
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const spy = vi.spyOn(factoryService, "makeKey").mockImplementationOnce(async (storage) => {
      await gate;
      return real(storage);
    });
    return { spy, finish: () => finish() };
  }

  function renderPages(passkeyPort: PasskeyPort) {
    return render(
      <ToastProvider>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "2026-10-10T00:00:00.000Z" })} passkeyPort={passkeyPort}>
          <MemoryRouter>
            <nav>
              <Link to="/other">other page</Link>
              <Link to="/third">third page</Link>
            </nav>
            <Routes>
              <Route path="/" element={<FactorySettings />} />
              <Route path="/other" element={<p>on the other page</p>} />
              <Route path="/third" element={<p>on the third page</p>} />
            </Routes>
          </MemoryRouter>
        </FactoryProvider>
      </ToastProvider>,
    );
  }

  /** Taps Make key, goes to another page while it works, then lets it finish. */
  async function makeKeyAndLeave(user: ReturnType<typeof userEvent.setup>) {
    const held = holdMakeKey();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await waitFor(() => expect(held.spy).toHaveBeenCalled());
    await user.click(screen.getByRole("link", { name: "other page" }));
    await act(async () => held.finish());
  }

  /** The 12 words as the notice says them. */
  const wordsIn = (text: string) => text.split("only now: ")[1].split(".")[0].trim().split(" ");

  it("the notice shows all 12 words, with Dismiss and no Try again", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const user = userEvent.setup();
    renderPages(noWebAuthn);
    await makeKeyAndLeave(user);

    const said = await screen.findByText(WORDS);
    const words = wordsIn(said.textContent!);
    expect(words).toHaveLength(12);
    const notice = screen.getByRole("alert");
    expect(within(notice).getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(notice).not.toHaveTextContent("fingerprint");
    // the words are the key's own, and are neither kept nor logged
    const made = await factoryService.unlockWithWords(factoryService.browserStorage(), words.join(" "));
    expect(made.publicKeyHex).toBe(localStorage.getItem(PUBLIC_KEY));
    expect(JSON.stringify({ ...localStorage })).not.toContain(words.join(" "));
    expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain(words.join(" "));
  });

  it("the notice says the fingerprint note too", async () => {
    const user = userEvent.setup();
    renderPages(prfRefused);
    await makeKeyAndLeave(user);

    const said = await screen.findByText(WORDS);
    expect(wordsIn(said.textContent!)).toHaveLength(12);
    expect(said.textContent).toMatch(/\. The fingerprint is not set up\. \S+/);
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("the words stay until he taps Dismiss, through another page", async () => {
    const user = userEvent.setup();
    renderPages(noWebAuthn);
    await makeKeyAndLeave(user);
    const words = (await screen.findByText(WORDS)).textContent!;

    await user.click(screen.getByRole("link", { name: "third page" }));
    expect(screen.getByText("on the third page")).toBeInTheDocument();
    expect(screen.getByText(WORDS)).toHaveTextContent(words);

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(WORDS)).not.toBeInTheDocument();
  });

  it("with the page still there the words are on the page and no notice is raised", async () => {
    const user = userEvent.setup();
    renderPages(noWebAuthn);
    await user.click(screen.getByRole("button", { name: "Make key" }));

    const phrase = await screen.findByTestId("recovery-phrase");
    expect(phrase.textContent!.split(" ")).toHaveLength(12);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Factory: a key being made, closed before the words (mw-mr4xgrw.326)", () => {
  const prf = () => new Uint8Array(32).fill(7).buffer;
  const passkey = () => ({ credentialId: new Uint8Array([1, 2, 3, 4]).buffer, prfSupported: true });
  const answering: PasskeyPort = {
    isAvailable: () => true,
    create: async () => passkey(),
    getPrfSecret: async () => prf(),
  };

  beforeEach(async () => {
    localStorage.clear();
    await endTheDay();
  });
  afterEach(() => vi.restoreAllMocks());

  /** A fingerprint sheet that stands open until `answer`. */
  function openPrompt() {
    let answer: () => void = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const create = vi.fn(async () => {
      await gate;
      return passkey();
    });
    return { create, answer: () => answer(), port: { ...answering, create } };
  }

  function launch(passkeyPort: PasskeyPort) {
    localStorage.setItem("tradetracker-theme", "light");
    return render(
      <ToastProvider>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "2026-10-10T00:00:00.000Z" })} passkeyPort={passkeyPort}>
          <MemoryRouter>
            <nav>
              <Link to="/">factory page</Link>
              <Link to="/other">other page</Link>
            </nav>
            <Routes>
              <Route path="/" element={<FactorySettings />} />
              <Route path="/other" element={<p>on the other page</p>} />
            </Routes>
          </MemoryRouter>
        </FactoryProvider>
      </ToastProvider>,
    );
  }

  async function tapMakeKey(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Make key" }));
  }

  /** The words on the page open the key that is kept. */
  async function expectWordsOpenTheKeyKept() {
    const phrase = (await screen.findByTestId("recovery-phrase")).textContent!;
    expect(phrase.split(" ")).toHaveLength(12);
    const opened = await factoryService.unlockWithWords(factoryService.browserStorage(), phrase);
    expect(opened.publicKeyHex).toBe(localStorage.getItem(PUBLIC_KEY));
  }

  it("closed before the words: no key is kept, Make key is offered again and gives words that open it", async () => {
    const user = userEvent.setup();
    const sheet = openPrompt();
    const first = launch(sheet.port);
    await tapMakeKey(user);
    await waitFor(() => expect(sheet.create).toHaveBeenCalled());
    first.unmount();
    await endTheDay();

    launch(answering);
    expect(factoryService.storedPublicKeyHex()).toBeNull();
    await tapMakeKey(user);
    await expectWordsOpenTheKeyKept();
  });

  it("a second Make key while the first is open gives the one key, and the words shown open it", async () => {
    const user = userEvent.setup();
    const sheet = openPrompt();
    const made = vi.spyOn(factoryService, "makeKey");
    launch(sheet.port);
    await tapMakeKey(user);
    await waitFor(() => expect(sheet.create).toHaveBeenCalled());
    await user.click(screen.getByRole("link", { name: "other page" }));
    await user.click(screen.getByRole("link", { name: "factory page" }));
    await tapMakeKey(user);
    await act(async () => sheet.answer());

    await expectWordsOpenTheKeyKept();
    expect(made).toHaveBeenCalledTimes(1);
    expect(sheet.create).toHaveBeenCalledTimes(1);
    const shown = screen.getByTestId("recovery-phrase").textContent!;
    expect(screen.getByRole("alert")).toHaveTextContent(shown);
  });

  it("closed after the fingerprint copy was kept: after the day the key opens with the fingerprint", async () => {
    const user = userEvent.setup();
    const real = factoryService.addFingerprint;
    let copied = false;
    vi.spyOn(factoryService, "addFingerprint").mockImplementationOnce(async (...args) => {
      await real(...args);
      copied = true;
      return new Promise<void>(() => {});
    });
    const first = launch(answering);
    await tapMakeKey(user);
    await waitFor(() => expect(copied).toBe(true));
    first.unmount();
    await endTheDay();

    launch(answering);
    await user.click(screen.getByRole("button", { name: "Unlock with fingerprint" }));
    await screen.findByText("Key unlocked for today.");
    expect(screen.queryByRole("button", { name: "Make key" })).not.toBeInTheDocument();
  });

  /** localStorage refuses the writes of these keys, and takes every other. */
  function refuseWrites(...refused: string[]) {
    const real = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (refused.includes(key)) throw new DOMException("no room", "QuotaExceededError");
      real.call(this, key, value);
    });
  }

  it("the public key's write refused with a fingerprint copy kept: the words are still given", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    refuseWrites(PUBLIC_KEY);
    const user = userEvent.setup();
    const first = launch(answering);
    await tapMakeKey(user);

    const phrase = (await screen.findByTestId("recovery-phrase")).textContent!;
    expect(phrase.split(" ")).toHaveLength(12);
    expect(screen.getByText("Key unlocked for today.")).toBeInTheDocument();
    expect(screen.queryByText("The key was not made.")).not.toBeInTheDocument();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: "no room" }));
    expect(JSON.stringify(logged.mock.calls)).not.toContain(phrase);
    first.unmount();
    await endTheDay();

    launch(answering);
    await user.click(screen.getByRole("button", { name: "Unlock with fingerprint" }));
    await screen.findByText("Key unlocked for today.");
  });

  it("the public key's write refused with no fingerprint copy: no key, it is said, and the day is locked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuseWrites(PUBLIC_KEY);
    const user = userEvent.setup();
    launch(noWebAuthn);
    await tapMakeKey(user);

    expect(await screen.findByText("The key was not made.")).toBeInTheDocument();
    expect(screen.queryByTestId("recovery-phrase")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Make key" })).toBeEnabled();
    expect(factoryService.storedPublicKeyHex()).toBeNull();
    expect(await vault.indexedDbSessionStore().get()).toBeNull();
  });

  it("the fingerprint copy half refused and the public key refused: nothing that reads as a key is left", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuseWrites(PUBLIC_KEY, "tradetracker-factory-fingerprint-credential");
    const user = userEvent.setup();
    launch(answering);
    await tapMakeKey(user);

    expect(await screen.findByText("The key was not made.")).toBeInTheDocument();
    expect(factoryService.storedPublicKeyHex()).toBeNull();
  });

  it.each([
    ["without a fingerprint copy", false],
    ["with a fingerprint copy", true],
  ])("a key another tab kept while the prompt was open (%s) is never written over", async (_, withCopy) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    const sheet = openPrompt();
    launch(sheet.port);
    await tapMakeKey(user);
    await waitFor(() => expect(sheet.create).toHaveBeenCalled());

    const storage = factoryService.browserStorage();
    const other = await factoryService.makeKey(storage);
    await factoryService.keepPublicKey(storage, other.publicKeyHex);
    if (withCopy) await factoryService.addFingerprint(storage, answering, other.key);
    const before = JSON.stringify(Object.entries({ ...localStorage }).sort());
    await act(async () => sheet.answer());

    expect(await screen.findByText("A key is already stored on this device. Unlock it instead.")).toBeInTheDocument();
    expect(screen.queryByTestId("recovery-phrase")).not.toBeInTheDocument();
    expect(JSON.stringify(Object.entries({ ...localStorage }).sort())).toBe(before);
    expect(screen.getByRole("button", { name: "Unlock" })).toBeInTheDocument();
    expect(await vault.indexedDbSessionStore().get()).toBeNull();
  });
});

describe("Factory: Remove fingerprint asks first (mw-mr4xgrw.329)", () => {
  const TITLE = "Remove the fingerprint?";
  const REST = " will then be the only way to open this key. If you did not write them down, keep the fingerprint: they cannot be shown again.";
  const port: PasskeyPort = {
    isAvailable: () => true,
    create: async () => ({ credentialId: new Uint8Array([1, 2, 3, 4]).buffer, prfSupported: true }),
    getPrfSecret: async () => new Uint8Array(32).fill(7).buffer,
  };

  beforeEach(async () => {
    localStorage.clear();
    await endTheDay();
  });

  /** A fingerprint copy is kept and nobody has read the words: unlocks with the fingerprint and taps Remove fingerprint. */
  async function unlockAndTapRemove(user: ReturnType<typeof userEvent.setup>) {
    render(
      <MemoryRouter>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "2026-10-10T00:00:00.000Z" })} passkeyPort={port}>
          <FactorySettings />
        </FactoryProvider>
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: "Unlock with fingerprint" }));
    const remove = await screen.findByRole("button", { name: "Remove fingerprint" });
    await waitFor(() => expect(remove).toBeEnabled());
    await user.click(remove);
  }

  async function seedKey() {
    const storage = factoryService.browserStorage();
    const made = await factoryService.makeKey(storage);
    await factoryService.keepPublicKey(storage, made.publicKeyHex);
    await factoryService.addFingerprint(storage, port, made.key);
  }

  it("Remove fingerprint warns when the fingerprint is the only way in", async () => {
    await seedKey();
    const user = userEvent.setup();
    await unlockAndTapRemove(user);

    expect(screen.getByRole("heading", { name: TITLE })).toBeInTheDocument();
    expect(screen.getByText(`Your 12 words${REST}`)).toBeInTheDocument();
    expect(factoryService.hasFingerprintCopy()).toBe(true);

    await user.click(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("heading", { name: TITLE })).not.toBeInTheDocument();
    expect(factoryService.hasFingerprintCopy()).toBe(true);
    expect(screen.getByRole("button", { name: "Remove fingerprint" })).toBeEnabled();
  });

  it("a tap on the backdrop closes the question and deletes nothing", async () => {
    await seedKey();
    const user = userEvent.setup();
    await unlockAndTapRemove(user);

    // the backdrop has no role or words: it sits just before the question's card
    await user.click(screen.getByRole("heading", { name: TITLE }).parentElement!.previousElementSibling!);
    expect(screen.queryByRole("heading", { name: TITLE })).not.toBeInTheDocument();
    expect(factoryService.hasFingerprintCopy()).toBe(true);
  });

  it("'Remove' in the question deletes the fingerprint copy", async () => {
    await seedKey();
    const user = userEvent.setup();
    await unlockAndTapRemove(user);

    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("button", { name: "Use fingerprint" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: TITLE })).not.toBeInTheDocument();
    expect(factoryService.hasFingerprintCopy()).toBe(false);
  });

  it("a key with a passphrase copy is told the passphrase opens it too", async () => {
    const storage = factoryService.browserStorage();
    const made = await vault.generate();
    await vault.saveVault(storage, await vault.wrap(made.key, { passphrase: "correct horse" }), "tradetracker-factory-key");
    await factoryService.addFingerprint(storage, port, made.key);
    const user = userEvent.setup();
    await unlockAndTapRemove(user);

    expect(screen.getByText(`Your 12 words, or the passphrase you made it with,${REST}`)).toBeInTheDocument();
  });
});
