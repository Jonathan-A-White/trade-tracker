import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Dexie from "dexie";
import { FactoryProvider } from "@/contexts/factory-context";
import { db } from "@/db/database";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { setYnabOn } from "@/settings/connections";
import type { PasskeyPort } from "@/services/passkey";
import { holdToRefuse, leaveThenRefuse, renderToLeave, tryAgain } from "@/test/leaving";
import { PayeeRuleRepository, RuleApprovalRepository } from "@/ynab/payee-rules";
import { ApprovedForYou } from "./ApprovedForYou";
import { SortProvider, type SortWriter } from "./sort-context";

const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};

function renderList(writer: SortWriter) {
  return renderToLeave(
    <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={noWebAuthn}>
      <SortProvider writer={writer} approveOnOpen={false}>
        <ApprovedForYou />
      </SortProvider>
    </FactoryProvider>,
  );
}

describe("Approved for you: a write that fails after leaving Home", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await new YnabRepository().saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
    await setYnabOn(true);
    await new PayeeRuleRepository().put({ key: "chewy", budgetId: "b1", payee: "Chewy", categoryId: "c1", createdAt: 1, approved: 1 });
    await new RuleApprovalRepository().put([
      { id: "t1", budgetId: "b1", ruleKey: "chewy", payee: "Chewy", amount: -43_120, date: "2026-11-10", categoryId: "c1", previousCategoryId: null, approvedAt: Date.now(), undone: false },
    ]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails after leaving: the Undo is named, and Try again makes it", async () => {
    const writer = { create: vi.fn(), restore: vi.fn(async () => {}) } satisfies SortWriter;
    const write = holdToRefuse(writer, "restore");
    const user = userEvent.setup();
    renderList(writer);
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    const words = "The approval of Chewy was not undone.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect((await db.ynabRuleApprovals.get("t1"))?.undone).toBe(true);
  });

  it("fails after leaving: Stop this rule is named, and Try again stops it", async () => {
    const write = holdToRefuse(PayeeRuleRepository.prototype, "remove");
    const user = userEvent.setup();
    renderList({ create: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "Stop this rule" }));

    const words = "The rule for Chewy was not removed.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await new PayeeRuleRepository().get("chewy")).toBeUndefined();
  });

  it("says a database failure in plain words when the Undo is refused", async () => {
    const writer = {
      create: vi.fn(),
      restore: vi.fn(async () => {
        throw new Dexie.DatabaseClosedError("DatabaseClosedError: Database has been closed");
      }),
    } satisfies SortWriter;
    const user = userEvent.setup();
    renderList(writer);
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/^Could not undo that: YNAB did not answer\.$/);
    expect(console.error).toHaveBeenCalled();
  });

  it("says a database failure in plain words only for the database: a YNAB refusal's own words stay", async () => {
    const writer = {
      create: vi.fn(),
      restore: vi.fn(async () => {
        throw new Error("YNAB did not accept these (400).");
      }),
    } satisfies SortWriter;
    const user = userEvent.setup();
    renderList(writer);
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not undo that: YNAB did not accept these (400).");
    expect(console.error).toHaveBeenCalled();
  });

  it("a refused Stop this rule while he is on Home: says so on the page", async () => {
    vi.spyOn(PayeeRuleRepository.prototype, "remove").mockRejectedValueOnce(new Error("no room"));
    const user = userEvent.setup();
    renderList({ create: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "Stop this rule" }));

    expect(await screen.findByText("Not removed. Please try again.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });
});
