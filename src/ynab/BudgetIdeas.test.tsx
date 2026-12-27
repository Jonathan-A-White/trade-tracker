import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Dexie from "dexie";
import { FactoryProvider } from "@/contexts/factory-context";
import { db } from "@/db/database";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import type { PasskeyPort } from "@/services/passkey";
import { setYnabOn } from "@/settings/connections";
import { SortProvider, type SortSeams } from "@/sort/sort-context";
import type { SortChargeAsk } from "@/sort/suggest";
import { BudgetIdeas } from "./BudgetIdeas";
import { CHARGES_KEY, monthsBefore, readKinds, type IdeaCharge } from "./budget-ideas";
import { YnabRefusedError } from "./api";
import { groupOf } from "./fake-ynab";
import { day } from "./tally";

const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};

const LONG_NAME = "SQ *THE VERY LONG HARDWARE AND GARDEN SUPPLY COMPANY 1234 MAIN STREET SPRINGFIELD";

/** Charges of one month a while ago, one payee each, the n-th costing 10 + n dollars: too small alone, so the yearly catch-all folds them. */
function keepCharges(payees: string[]) {
  const date = monthsBefore(day(Date.now()), 2);
  const charges: IdeaCharge[] = payees.map((payee, i) => ({ id: `t${i}`, date, payee, amount: 10 + i }));
  localStorage.setItem(CHARGES_KEY, JSON.stringify({ budgetId: "b1", readAt: Date.now(), charges }));
}

async function draw(seams: SortSeams = { suggest: null }) {
  await new YnabRepository().saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
  await new YnabRepository().applyCategories([groupOf("g1", "Everyday", [["f1", "Stuff I Forgot to Budget For"]])], 1);
  await setYnabOn(true);
  render(
    <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={noWebAuthn}>
      <SortProvider writer={null} refreshBalances={async () => {}} pollMs={60_000} {...seams}>
        <BudgetIdeas />
      </SortProvider>
    </FactoryProvider>,
  );
}

async function drawCard() {
  await draw();
  return screen.findByRole("listitem", { name: "Yearly extras" });
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
});

describe("Budget ideas: the sentence names a few payees", () => {
  it("names the 3 payees that cost the most and says how many more, for an idea of 12 payees", async () => {
    // costs 10..21 dollars in the order written: the dearest three are Payee 12, Payee 11 and Payee 10
    keepCharges(Array.from({ length: 12 }, (_, i) => `Payee ${String(i + 1).padStart(2, "0")}`));
    const idea = await drawCard();
    expect(idea).toHaveTextContent("12 charges, $186.00 in the last year went to Stuff I Forgot to Budget For: Payee 10, Payee 11, Payee 12, and 9 more.");
    // the others are not in the sentence, only behind "The charges behind it"
    const sentence = screen.getByText(/went to Stuff I Forgot to Budget For/);
    expect(sentence).not.toHaveTextContent("Payee 01");
    expect(within(idea).getByText("The charges behind it")).toBeInTheDocument();
    expect(within(idea).getByText(/Payee 01/)).toBeInTheDocument();
  });

  it("says 'and 1 more' for four payees", async () => {
    keepCharges(["Aa", "Bb", "Cc", "Dd"]);
    const idea = await drawCard();
    expect(idea).toHaveTextContent("Stuff I Forgot to Budget For: Bb, Cc, Dd, and 1 more.");
  });

  it("lists three payees or fewer as it always has, alphabetically, with no 'more'", async () => {
    keepCharges(["Zed Co", "Aardvark Ltd", "Mid Shop", "Zed Co"]);
    const idea = await drawCard();
    expect(idea).toHaveTextContent("4 charges, $46.00 in the last year went to Stuff I Forgot to Budget For: Aardvark Ltd, Mid Shop, Zed Co.");
    expect(idea).not.toHaveTextContent("more");
  });

  it("cuts a payee name over 40 characters with an ellipsis in the sentence, and keeps it whole under 'The charges behind it'", async () => {
    keepCharges(["Aa", LONG_NAME, "Cc"]);
    const idea = await drawCard();
    const sentence = screen.getByText(/went to Stuff I Forgot to Budget For/);
    expect(sentence).toHaveTextContent(`Stuff I Forgot to Budget For: Aa, Cc, ${LONG_NAME.slice(0, 39)}….`);
    expect(sentence).not.toHaveTextContent(LONG_NAME);
    // the whole name, with its date, is one tap away
    const behind = within(idea.querySelector("details")!).getByText((_, el) => el?.tagName === "SPAN" && el.textContent?.endsWith(` · ${LONG_NAME}`) === true);
    expect(behind).toBeInTheDocument();
  });
});

describe("Budget ideas: each payee is asked what it is for (mw-mr4xgrw.84)", () => {
  /** An answer after a moment, cut when the signal aborts, as the mill's wait is. */
  const later = (signal?: AbortSignal, ms = 20) =>
    new Promise<{ category: string; why: string }>((resolve, reject) => {
      const timer = setTimeout(() => resolve({ category: "Pet care", why: "Pets." }), ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  const pause = () => new Promise((r) => setTimeout(r, 100));

  it("writes the kind of all three payees, asked one at a time", async () => {
    keepCharges(["Aa", "Bb", "Cc"]);
    let waiting = 0;
    let most = 0;
    const suggest = vi.fn<SortChargeAsk>(async (_request, signal) => {
      most = Math.max(most, ++waiting);
      try {
        return await later(signal);
      } finally {
        waiting--;
      }
    });
    await draw({ suggest });
    await waitFor(() => expect([...readKinds().keys()].sort()).toEqual(["aa", "bb", "cc"]));
    expect([...readKinds().values()]).toEqual(["Pet care", "Pet care", "Pet care"]);
    expect(most).toBe(1);
  });

  it("asks no more than 8 payees in one visit, and writes a kind for each of them", async () => {
    keepCharges(Array.from({ length: 11 }, (_, i) => `Payee ${String(i + 1).padStart(2, "0")}`));
    const suggest = vi.fn<SortChargeAsk>((_request, signal) => later(signal, 5));
    await draw({ suggest });
    await waitFor(() => expect(readKinds().size).toBe(8), { timeout: 3000 });
    await pause();
    expect(suggest).toHaveBeenCalledTimes(8);
  });

  it("does not ask again, in the same visit, for a payee whose request failed or timed out", async () => {
    keepCharges(["Aa", "Bb", "Cc"]);
    const asked: string[] = [];
    // the dearest is asked first: Cc fails, Bb never answers in time, Aa answers
    const suggest = vi.fn<SortChargeAsk>(async (request, signal) => {
      asked.push(request.merchant);
      if (request.merchant === "Cc") throw new Error("The factory could not answer this one.");
      return later(signal, request.merchant === "Bb" ? 10_000 : 20);
    });
    await draw({ suggest, suggestTimeoutMs: 100 });
    await waitFor(() => expect([...readKinds().keys()]).toEqual(["aa"]));
    await pause();
    expect(asked).toEqual(["Cc", "Bb", "Aa"]);
  });
});

describe("Budget ideas: Add with a database failure in plain words (mw-mr4xgrw.209)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["the database refuses", new Dexie.DatabaseClosedError("DatabaseClosedError: Database has been closed"), "Could not add it in YNAB (YNAB did not answer)."],
    ["YNAB refuses in its own words", new YnabRefusedError(), "Could not add it in YNAB (YNAB did not accept this token.)."],
  ])("when %s", async (_name, refusal, words) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    keepCharges(["Aa", "Bb", "Cc", "Dd"]);
    await draw({
      suggest: null,
      ynabClient: async () => {
        throw refusal;
      },
    });
    const idea = await screen.findByRole("listitem", { name: "Yearly extras" });
    await userEvent.setup().click(within(idea).getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(document.body).not.toHaveTextContent("Database");
    expect(console.error).toHaveBeenCalled();
  });
});
