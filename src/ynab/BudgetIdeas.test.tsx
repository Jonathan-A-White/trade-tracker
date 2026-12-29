import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Dexie from "dexie";
import { useState, type ReactNode } from "react";
import { FactoryProvider } from "@/contexts/factory-context";
import { ToastProvider } from "@/contexts/toast-context";
import { db } from "@/db/database";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import type { PasskeyPort } from "@/services/passkey";
import { setYnabOn } from "@/settings/connections";
import { Leaving, holdToRefuse, leaveThenRefuse, tryAgain } from "@/test/leaving";
import { SortProvider, type SortSeams } from "@/sort/sort-context";
import type { SortChargeAsk } from "@/sort/suggest";
import { BudgetIdeas } from "./BudgetIdeas";
import { CHARGES_KEY, DISMISSED_KEY, isDismissed, monthsBefore, readDismissed, readKinds, type IdeaCharge } from "./budget-ideas";
import { YnabError, YnabRefusedError, createYnabClient } from "./api";
import { fakeYnab, groupOf } from "./fake-ynab";
import { REVISIONS_KEY, readReasons, readRevisions, type IdeaReplyAnswer, type IdeaReplyAsk } from "./budget-idea-reply";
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

async function draw(seams: SortSeams = { suggest: null }, Around: (props: { children: ReactNode }) => ReactNode = Leaving) {
  await new YnabRepository().saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
  await new YnabRepository().applyCategories([groupOf("g1", "Everyday", [["f1", "Stuff I Forgot to Budget For"]])], 1);
  await setYnabOn(true);
  render(
    <ToastProvider>
      <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={noWebAuthn}>
        <SortProvider writer={null} refreshBalances={async () => {}} pollMs={60_000} {...seams}>
          <Around>
            <BudgetIdeas />
          </Around>
        </SortProvider>
      </FactoryProvider>
    </ToastProvider>,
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

describe("Budget ideas: phone failed, not YNAB (mw-mr4xgrw.250)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const PHONE = "Could not add it in YNAB (this phone could not do that).";

  it.each([
    ["the database refuses", new Dexie.DatabaseClosedError("DatabaseClosedError: Database has been closed"), PHONE],
    ["a DOMException is thrown", new DOMException("The transaction was aborted.", "AbortError"), PHONE],
    ["a TypeError is thrown", new TypeError("Cannot read properties of undefined"), PHONE],
    ["YNAB refuses in its own words", new YnabRefusedError(), "Could not add it in YNAB (YNAB did not accept this token.)."],
    ["YNAB was never reached", new YnabError("Could not reach YNAB."), "Could not add it in YNAB (Could not reach YNAB.)."],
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

/** A YNAB with the one group the ideas go in, and the client that talks to it. */
function ynabWithGroup() {
  const ynab = fakeYnab("tok", [{ id: "b1", name: "Our Budget", categoryGroups: [groupOf("g1", "Everyday", [["f1", "Stuff I Forgot to Budget For"]])], accounts: [], payees: [] }]);
  const client = createYnabClient("tok", ynab.fetch);
  const posts = () => ynab.requests.filter((r) => r.method === "POST");
  const made = () => ynab.budgets[0]!.categoryGroups[0]!.categories.filter((c) => c.name === "Yearly extras");
  return { ynab, client, posts, made };
}

/** The idea 'Yearly extras' drawn over that YNAB, and its card. */
async function drawIdea(seams: SortSeams) {
  keepCharges(["Aa", "Bb", "Cc", "Dd"]);
  await draw({ suggest: null, ...seams });
  return screen.findByRole("listitem", { name: "Yearly extras" });
}

const NOT_ADDED = "The budget idea Yearly extras was not added to YNAB.";
const NOT_ANSWERED = "Your reply about the budget idea Yearly extras got no answer.";

describe("Budget ideas: an idea fails after leaving (mw-mr4xgrw.226)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Add: the notice names the idea, Try again makes the category, the notice goes", async () => {
    const { client, made } = ynabWithGroup();
    const user = userEvent.setup();
    const idea = await drawIdea({ ynabClient: async () => client });
    const write = holdToRefuse(client, "createCategory");
    await user.click(within(idea).getByRole("button", { name: "Add" }));
    await leaveThenRefuse(user, write, NOT_ADDED);
    expect(made()).toHaveLength(0);

    await tryAgain(user, NOT_ADDED);
    expect(made()).toHaveLength(1);
    expect(isDismissed(readDismissed(), "yearly:catch-all")).toBe(true);
  });

  it("reply: the notice names the idea, Try again sends the same words, the notice goes", async () => {
    let no: (err: Error) => void = () => {};
    const replyIdea = vi
      .fn<IdeaReplyAsk>()
      .mockImplementationOnce(() => new Promise((_, reject) => (no = reject)))
      .mockResolvedValue({ outcome: "retire", say: "Gone." });
    const user = userEvent.setup();
    const idea = await drawIdea({ replyIdea });
    await user.click(within(idea).getByRole("button", { name: "Reply" }));
    await user.type(within(idea).getByLabelText("Your reply to Yearly extras"), "These are gifts");
    await user.click(within(idea).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(replyIdea).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => no(new Error("no answer")));
    expect(await screen.findByText(NOT_ANSWERED)).toBeInTheDocument();

    await tryAgain(user, NOT_ANSWERED);
    expect(replyIdea).toHaveBeenCalledTimes(2);
    expect(replyIdea.mock.calls[1]![0]).toEqual(replyIdea.mock.calls[0]![0]);
    expect(isDismissed(readDismissed(), "yearly:catch-all")).toBe(true);
  });

  it("while he is on the page a refused Add reads as before and no notice shows", async () => {
    const { client } = ynabWithGroup();
    holdToRefuse(client, "createCategory").spy.mockReset().mockRejectedValue(new Error("YNAB is down."));
    const idea = await drawIdea({ ynabClient: async () => client });
    await userEvent.setup().click(within(idea).getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not add it in YNAB (YNAB is down.).");
    expect(screen.queryByText(NOT_ADDED)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("while he is on the page a refused reply reads as before and no notice shows", async () => {
    const idea = await drawIdea({ replyIdea: async () => Promise.reject(new Error("no answer")) });
    const user = userEvent.setup();
    await user.click(within(idea).getByRole("button", { name: "Reply" }));
    await user.type(within(idea).getByLabelText("Your reply to Yearly extras"), "No");
    await user.click(within(idea).getByRole("button", { name: "Send" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No answer yet; try again");
    expect(screen.queryByText(NOT_ANSWERED)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });
});

describe("Budget ideas: an idea already made is not made twice (mw-mr4xgrw.226)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** createCategory makes the category in YNAB, and its answer is lost: `lose` says when. */
  function loseTheAnswer(client: ReturnType<typeof createYnabClient>) {
    const real = client.createCategory.bind(client);
    let lose: () => void = () => {};
    const spy = vi.spyOn(client, "createCategory").mockImplementationOnce(async (...args) => {
      await real(...args);
      return new Promise((_, reject) => (lose = () => reject(new Error("The network was lost."))));
    });
    return { spy, lose: () => lose() };
  }

  it("Try again finds it by name in the group, creates nothing and ends as added", async () => {
    const { client, posts, made } = ynabWithGroup();
    const user = userEvent.setup();
    const idea = await drawIdea({ ynabClient: async () => client });
    const write = loseTheAnswer(client);
    await user.click(within(idea).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(made()).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => write.lose());
    expect(await screen.findByText(NOT_ADDED)).toBeInTheDocument();

    await tryAgain(user, NOT_ADDED);
    expect(posts()).toHaveLength(1);
    expect(made()).toHaveLength(1);
    expect(isDismissed(readDismissed(), "yearly:catch-all")).toBe(true);
  });

  it("Add tapped again on the page finds it too, and says it was added", async () => {
    const { client, posts, made } = ynabWithGroup();
    const user = userEvent.setup();
    const idea = await drawIdea({ ynabClient: async () => client });
    const write = loseTheAnswer(client);
    await user.click(within(idea).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(made()).toHaveLength(1));
    await act(async () => write.lose());
    await screen.findByRole("alert");

    await user.click(within(idea).getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Added Yearly extras to YNAB in the group Everyday");
    expect(posts()).toHaveLength(1);
    expect(made()).toHaveLength(1);
  });
});

const DISMISSED_REFUSED = "Not saved. Please try again.";

/** localStorage refuses `key` (a full phone) until the returned spy is restored; every other key is kept. */
function refuseKey(key: string) {
  const real = Storage.prototype.setItem;
  return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
    if (k === key) throw new DOMException("no room", "QuotaExceededError");
    real.call(this, k, v);
  });
}

/** Home left and drawn again, with the app's notices staying above it. */
function AwayAndBack({ children }: { children: ReactNode }) {
  const [here, setHere] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setHere((was) => !was)}>
        {here ? "leave" : "come back"}
      </button>
      {here ? children : <p>elsewhere</p>}
    </>
  );
}

async function sendWords(user: ReturnType<typeof userEvent.setup>, idea: HTMLElement, words: string) {
  await user.click(within(idea).getByRole("button", { name: "Reply" }));
  await user.type(within(idea).getByLabelText("Your reply to Yearly extras"), words);
  await user.click(within(idea).getByRole("button", { name: "Send" }));
}

const card = () => screen.queryByRole("listitem", { name: "Yearly extras" });

describe("Budget ideas: not now refused (mw-mr4xgrw.284)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["Not now", "Never"])("%s: the card stays and says it was not saved, and a tap that is kept takes it away", async (button) => {
    const user = userEvent.setup();
    const idea = await drawIdea({});
    const full = refuseKey(DISMISSED_KEY);
    await user.click(within(idea).getByRole("button", { name: button }));
    expect(await within(idea).findByRole("alert")).toHaveTextContent(DISMISSED_REFUSED);
    expect(card()).toBeInTheDocument();
    expect(isDismissed(readDismissed(), "yearly:catch-all")).toBe(false);

    full.mockRestore();
    await user.click(within(idea).getByRole("button", { name: button }));
    await waitFor(() => expect(card()).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(isDismissed(readDismissed(), "yearly:catch-all")).toBe(true);
  });
});

describe("Budget ideas: added but not noted (mw-mr4xgrw.284)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ADDED = "Added Yearly extras to YNAB in the group Everyday";
  const UNNOTED = "This phone could not note that, so the idea may show again.";
  const NOT_NOTED = `Yearly extras was added to YNAB. ${UNNOTED}`;

  it("says it was added, and Add tapped again creates nothing", async () => {
    const { client, posts, made } = ynabWithGroup();
    // the lists are not read again, so the card stays
    vi.spyOn(client, "accounts").mockRejectedValue(new YnabError("Could not reach YNAB."));
    const user = userEvent.setup();
    const idea = await drawIdea({ ynabClient: async () => client });
    refuseKey(DISMISSED_KEY);
    await user.click(within(idea).getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("status")).toHaveTextContent(ADDED);
    expect(screen.getByRole("status")).toHaveTextContent(UNNOTED);
    expect(document.body).not.toHaveTextContent(/Could not add|was not added/);

    await waitFor(() => expect(within(idea).getByRole("button", { name: "Add" })).toBeEnabled());
    await user.click(within(idea).getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("status")).toHaveTextContent(ADDED);
    expect(posts()).toHaveLength(1);
    expect(made()).toHaveLength(1);
  });

  it("still says so when the lists are read again and the card goes", async () => {
    const { client } = ynabWithGroup();
    const idea = await drawIdea({ ynabClient: async () => client });
    refuseKey(DISMISSED_KEY);
    await userEvent.setup().click(within(idea).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(card()).not.toBeInTheDocument());
    expect(await screen.findByRole("status")).toHaveTextContent(`${ADDED}, with a target of`);
    expect(screen.getByRole("status")).toHaveTextContent(UNNOTED);
  });

  it("after he leaves, the notice says it was added and Try again notes it", async () => {
    const { client, posts } = ynabWithGroup();
    const user = userEvent.setup();
    const idea = await drawIdea({ ynabClient: async () => client });
    let go: () => void = () => {};
    const real = client.createCategory.bind(client);
    const spy = vi.spyOn(client, "createCategory").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (go = resolve));
      return real(...args);
    });
    const full = refuseKey(DISMISSED_KEY);
    await user.click(within(idea).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => go());
    expect(await screen.findByText(NOT_NOTED)).toBeInTheDocument();
    expect(screen.queryByText(NOT_ADDED)).not.toBeInTheDocument();

    full.mockRestore();
    await tryAgain(user, NOT_NOTED);
    expect(posts()).toHaveLength(1);
    expect(isDismissed(readDismissed(), "yearly:catch-all")).toBe(true);
  });

  it("the not-added notice's Try again that adds it and cannot note it says it was added", async () => {
    const { client, made } = ynabWithGroup();
    const user = userEvent.setup();
    const idea = await drawIdea({ ynabClient: async () => client });
    const write = holdToRefuse(client, "createCategory");
    await user.click(within(idea).getByRole("button", { name: "Add" }));
    await leaveThenRefuse(user, write, NOT_ADDED);
    refuseKey(DISMISSED_KEY);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(NOT_NOTED)).toBeInTheDocument();
    expect(screen.queryByText(NOT_ADDED)).not.toBeInTheDocument();
    expect(made()).toHaveLength(1);
  });
});

describe("Budget ideas: a reply's answer the phone cannot keep (mw-mr4xgrw.284)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const REVISE: IdeaReplyAnswer = { outcome: "revise", say: "Now $100.", amount: 100, remember: "Gifts are bigger." };

  it("the card stays, says it was not saved and keeps his words", async () => {
    const user = userEvent.setup();
    const idea = await drawIdea({ replyIdea: async () => ({ outcome: "retire", say: "Gone." }) });
    refuseKey(DISMISSED_KEY);
    await sendWords(user, idea, "These are gifts");
    expect(await within(idea).findByRole("alert")).toHaveTextContent(DISMISSED_REFUSED);
    expect(within(idea).getByLabelText("Your reply to Yearly extras")).toHaveValue("These are gifts");
    expect(card()).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("No answer yet");
  });

  it("after he leaves, the notice says so and Try again keeps the answer once, without asking again", async () => {
    let answer: (a: IdeaReplyAnswer) => void = () => {};
    const replyIdea = vi.fn<IdeaReplyAsk>(() => new Promise((resolve) => (answer = resolve)));
    const user = userEvent.setup();
    const idea = await drawIdea({ replyIdea });
    await sendWords(user, idea, "Make it 100");
    await waitFor(() => expect(replyIdea).toHaveBeenCalled());
    const full = refuseKey(REVISIONS_KEY);
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => answer(REVISE));
    const words = "The answer to your reply about the budget idea Yearly extras was not saved.";
    expect(await screen.findByText(words)).toBeInTheDocument();

    full.mockRestore();
    await tryAgain(user, words);
    expect(replyIdea).toHaveBeenCalledTimes(1);
    expect(readRevisions()["yearly:catch-all"]).toEqual({ amount: 100 });
    expect(readReasons()).toHaveLength(1);
  });
});

describe("Budget ideas: answer after leaving (mw-mr4xgrw.285)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const EXPLAIN: IdeaReplyAnswer = { outcome: "explain", say: "It counts four small shops." };
  const RETIRE: IdeaReplyAnswer = { outcome: "retire", say: "Gone." };
  const SENTENCE = { explain: EXPLAIN.say, retire: 'Gone. Your reason, kept for later ideas: "Why"' };

  async function answerAway(answer: IdeaReplyAnswer, when: "first send" | "Try again") {
    let go: () => void = () => {};
    const replyIdea = vi.fn<IdeaReplyAsk>().mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          go = () => (when === "first send" ? resolve(answer) : reject(new Error("no answer")));
        }),
    );
    replyIdea.mockResolvedValue(answer);
    const user = userEvent.setup();
    keepCharges(["Aa", "Bb", "Cc", "Dd"]);
    await draw({ suggest: null, replyIdea }, AwayAndBack);
    const idea = await screen.findByRole("listitem", { name: "Yearly extras" });
    await sendWords(user, idea, "Why");
    await waitFor(() => expect(replyIdea).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => go());
    if (when === "Try again") {
      expect(await screen.findByText(NOT_ANSWERED)).toBeInTheDocument();
      await tryAgain(user, NOT_ANSWERED);
    }
    return { user, replyIdea };
  }

  const comeBack = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "come back" }));
  const leave = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "leave" }));

  it.each(["first send", "Try again"] as const)("an explanation on the %s is under its card when Home is drawn again, each time", async (when) => {
    const { user } = await answerAway(EXPLAIN, when);
    await comeBack(user);
    expect(await screen.findByText(SENTENCE.explain)).toBeInTheDocument();
    await leave(user);
    await comeBack(user);
    expect(await screen.findByText(SENTENCE.explain)).toBeInTheDocument();
  });

  it.each(["first send", "Try again"] as const)("a farewell on the %s shows when Home is drawn again, once", async (when) => {
    const { user } = await answerAway(RETIRE, when);
    await comeBack(user);
    expect(await screen.findByText(SENTENCE.retire)).toBeInTheDocument();
    await leave(user);
    await comeBack(user);
    await screen.findByRole("button", { name: "leave" });
    await act(async () => new Promise((r) => setTimeout(r, 100)));
    expect(screen.queryByText(SENTENCE.retire)).not.toBeInTheDocument();
    expect(card()).not.toBeInTheDocument();
  });

  it("an answer that lands after Home is drawn again shows on it", async () => {
    let answer: (a: IdeaReplyAnswer) => void = () => {};
    const user = userEvent.setup();
    keepCharges(["Aa", "Bb", "Cc", "Dd"]);
    await draw({ suggest: null, replyIdea: () => new Promise((resolve) => (answer = resolve)) }, AwayAndBack);
    await sendWords(user, await screen.findByRole("listitem", { name: "Yearly extras" }), "Why");
    await leave(user);
    await comeBack(user);
    await screen.findByRole("listitem", { name: "Yearly extras" });
    await act(async () => answer(RETIRE));
    expect(await screen.findByText(SENTENCE.retire)).toBeInTheDocument();
    expect(card()).not.toBeInTheDocument();
  });

  it.each(["Not now", "Reply"])("the explanation goes once the idea is answered or replied to again (%s)", async (how) => {
    const { user, replyIdea } = await answerAway(EXPLAIN, "first send");
    await comeBack(user);
    expect(await screen.findByText(SENTENCE.explain)).toBeInTheDocument();
    const idea = card()!;
    if (how === "Reply") {
      replyIdea.mockImplementation(() => new Promise(() => {}));
      await sendWords(user, idea, "And?");
    } else {
      await user.click(within(idea).getByRole("button", { name: how }));
    }
    expect(screen.queryByText(SENTENCE.explain)).not.toBeInTheDocument();
    await leave(user);
    await comeBack(user);
    await act(async () => new Promise((r) => setTimeout(r, 100)));
    expect(screen.queryByText(SENTENCE.explain)).not.toBeInTheDocument();
  });
});

describe("Budget ideas: notice words (mw-mr4xgrw.286)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Try again of a reply that gets no answer again says 'That failed again.'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let no: (err: Error) => void = () => {};
    const replyIdea = vi
      .fn<IdeaReplyAsk>()
      .mockImplementationOnce(() => new Promise((_, reject) => (no = reject)))
      .mockRejectedValue(new Error("no answer"));
    const user = userEvent.setup();
    const idea = await drawIdea({ replyIdea });
    await sendWords(user, idea, "Why");
    await waitFor(() => expect(replyIdea).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => no(new Error("no answer")));
    await screen.findByText(NOT_ANSWERED);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("That failed again.")).toBeInTheDocument();
    expect(screen.getByRole("alert")).not.toHaveTextContent(/saved/);
  });
});
