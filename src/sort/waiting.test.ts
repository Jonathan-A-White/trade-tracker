import type { FamilyCard } from "@/contracts/types";
import type { FamilyAlert } from "@/family/alerts-client";
import { cardBook } from "@/family/cards";
import {
  DROPPED_KEY,
  NOT_DUPLICATE_KEY,
  dropCharge,
  isTemporaryHold,
  keepCharge,
  ownLastFours,
  readDropped,
  readKept,
  temporaryHolds,
  waitingCharges,
  type SortedRecord,
} from "./waiting";

const card = (lastFour: string, owner: string): FamilyCard => ({ id: lastFour, lastFour, owner, createdAt: 1 });

describe("ownLastFours", () => {
  const cards = [card("1234", "Jonathan"), card("5678", "Sam"), card("9876", "shared"), card("4321", "anyone"), card("1111", "jonathan")];

  it("lists this phone's person's cards and the shared ones, never the other person's", () => {
    expect(ownLastFours(cards, "Jonathan")).toEqual(["1111", "1234", "9876"]);
    expect(ownLastFours(cards, "Sam")).toEqual(["5678", "9876"]);
  });

  it("leaves out a card owned by 'anyone', which follows the backend's rule for an unlisted card", () => {
    expect(ownLastFours(cards, "Sam")).not.toContain("4321");
  });

  it("lists nothing for a phone with no person set", () => {
    expect(ownLastFours(cards, null)).toEqual([]);
  });
});

const alert = (seq: number, merchant: string, amount = "1.00", when?: string): FamilyAlert => ({
  id: String(seq).padStart(16, "0"),
  seq,
  kind: "charge",
  amount,
  merchant,
  last4: "8235",
  ...(when ? { when } : {}),
});

describe("temporary holds", () => {
  const book = cardBook([card("8235", "shared")]);

  it("keeps the $1.00 GOOGLE*GPAY TEMP card check out of Waiting", () => {
    const hold = alert(1, "GOOGLE*GPAY TEMP MOUNTAIN VIEW USA");
    expect(waitingCharges([hold], book, "Jonathan", new Set())).toEqual([]);
  });

  it("sorts a real charge from the same card as usual, even one that follows the hold", () => {
    const hold = alert(1, "GOOGLE*GPAY TEMP MOUNTAIN VIEW USA");
    const real = alert(2, "SHELL OIL 5744", "42.17");
    const waiting = waitingCharges([hold, real], book, "Jonathan", new Set());
    expect(waiting.map((c) => c.alert.id)).toEqual([real.id]);
  });

  it("a hold that settles into a real charge (the same shop without the hold word) waits to be sorted", () => {
    const hold = alert(1, "SHELL OIL 5744 PREAUTH", "75.00");
    const settled = alert(2, "SHELL OIL 5744", "41.18");
    expect(waitingCharges([hold, settled], book, null, new Set()).map((c) => c.alert.id)).toEqual([settled.id]);
  });

  it.each([
    "GOOGLE*GPAY TEMP MOUNTAIN VIEW USA",
    "GOOGLE *GPAY TEMP",
    "APPLE PAY TEMP AUTH",
    "SHELL OIL 5744 PRE-AUTH",
    "MARRIOTT AUTHORIZATION HOLD",
    "HERTZ TEMP HOLD",
    "CARD VERIFICATION",
    "ACME*TEMP 123",
  ])("recognises %s as a hold", (merchant) => {
    expect(isTemporaryHold(alert(1, merchant))).toBe(true);
  });

  it.each(["SHELL OIL 5744", "TEMPE MARKET", "TEMPORARY TATTOO CO", "AUTHENTIC PIZZA", "Trader Joe's", "TEMP-TATIONS BAKERY"])(
    "does not take %s for a hold",
    (merchant) => {
      expect(isTemporaryHold(alert(1, merchant))).toBe(false);
    },
  );

  it("lists the holds of the last two days, newest first, and drops older ones by itself", () => {
    const now = new Date("2026-11-13T12:00:00Z");
    const recent = alert(1, "GOOGLE*GPAY TEMP", "1.00", "2026-11-13T04:33:00Z");
    const older = alert(2, "GOOGLE*GPAY TEMP", "1.00", "2026-11-09T04:33:00Z");
    const real = alert(3, "SHELL OIL 5744", "42.17", "2026-11-13T05:00:00Z");
    expect(temporaryHolds([recent, older, real], now).map((a) => a.id)).toEqual([recent.id]);
  });
  describe("an alert Postern marks kind 'hold'", () => {
    const asHold = (a: FamilyAlert): FamilyAlert => ({ ...a, kind: "hold" });

    it("is drawn as a hold and stays out of Waiting", () => {
      const hold = asHold(alert(1, "GOOGLE*GPAY TEMP MOUNTAIN VIEW USA"));
      expect(temporaryHolds([hold]).map((a) => a.id)).toEqual([hold.id]);
      expect(waitingCharges([hold], book, "Jonathan", new Set())).toEqual([]);
    });

    it("is still drawn for a kind-charge alert, the same as before", () => {
      const charge = alert(1, "GOOGLE*GPAY TEMP MOUNTAIN VIEW USA");
      expect(temporaryHolds([charge]).map((a) => a.id)).toEqual([charge.id]);
      expect(waitingCharges([charge], book, "Jonathan", new Set())).toEqual([]);
    });

    it("drops off after two days, and needs an amount", () => {
      const now = new Date("2026-11-13T12:00:00Z");
      const recent = asHold(alert(1, "GOOGLE*GPAY TEMP", "1.00", "2026-11-13T04:33:00Z"));
      const older = asHold(alert(2, "GOOGLE*GPAY TEMP", "1.00", "2026-11-09T04:33:00Z"));
      const noAmount = { ...asHold(alert(3, "GOOGLE*GPAY TEMP")), amount: undefined };
      expect(temporaryHolds([recent, older, noAmount], now).map((a) => a.id)).toEqual([recent.id]);
    });
  });
});

describe("a $0.00 card-verification alert", () => {
  const book = cardBook([card("8235", "shared")]);

  it("shows in Waiting, so it can be seen and Dropped", () => {
    const zero = alert(1, "DANBURY HOSPITAL DANBURY USA", "0.00");
    const waiting = waitingCharges([zero], book, "Jonathan", new Set());
    expect(waiting.map((c) => c.alert.id)).toEqual([zero.id]);
    expect(waiting[0]?.amount).toBe(0);
  });

  it("can be dropped like any catch", () => {
    const zero = alert(1, "DANBURY HOSPITAL DANBURY USA", "$0.00");
    const dropped = new Set([zero.id]);
    expect(waitingCharges([zero], book, null, new Set(), new Set(), { dropped })).toEqual([]);
  });

  it("still leaves out an alert with no amount or a negative one", () => {
    const none = { ...alert(1, "SHOP"), amount: undefined };
    const negative = alert(2, "SHOP", "-5.00");
    const junk = alert(3, "SHOP", "n/a");
    const empty = alert(4, "SHOP", "");
    const dollar = alert(5, "SHOP", "$");
    expect(waitingCharges([none, negative, junk, empty, dollar], book, null, new Set())).toEqual([]);
  });

  it("a $0.00 temporary hold is drawn as a hold", () => {
    const hold = alert(1, "CARD VERIFICATION", "0.00");
    expect(temporaryHolds([hold]).map((a) => a.id)).toEqual([hold.id]);
    expect(waitingCharges([hold], book, null, new Set())).toEqual([]);
  });
});

describe("a possible duplicate hold", () => {
  const book = cardBook([card("8235", "shared"), card("1234", "Jonathan")]);
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 21, 19, 33 + minutes)).toISOString();
  const charge = (seq: number, minutes: number, extra: Partial<FamilyAlert> = {}): FamilyAlert => ({
    ...alert(seq, "DANBURY HOSPITAL DANBURY USA", "100.00", at(minutes)),
    ...extra,
  });
  const marked = (alerts: FamilyAlert[], records: SortedRecord[] = [], dropped = new Set<string>(), kept = new Set<string>()) =>
    waitingCharges(alerts, book, null, new Set(), new Set(records.map((r) => r.id)), { dropped, kept, sortedRecords: records })
      .filter((c) => c.duplicate)
      .map((c) => c.alert.seq)
      .sort();
  const sortedTwin = (minutes: number, extra: Partial<SortedRecord> = {}): SortedRecord => ({
    id: "sorted-1",
    amount: 100,
    merchant: "DANBURY HOSPITAL DANBURY USA",
    by: "Jonathan",
    at: Date.now(),
    last4: "8235",
    happened: Date.parse(at(minutes)),
    ...extra,
  });

  it("marks the later of two waiting catches on the same card, merchant and amount, 10 minutes apart or less", () => {
    expect(marked([charge(1, 0), charge(2, 10)])).toEqual([2]);
    expect(marked([charge(1, 0), charge(2, 0)])).toEqual([2]);
    expect(marked([charge(1, 0), charge(2, 3)])).toEqual([2]);
  });

  it("does not mark them 11 minutes apart, or for another amount, merchant or card", () => {
    expect(marked([charge(1, 0), charge(2, 11)])).toEqual([]);
    expect(marked([charge(1, 0), charge(2, 3, { amount: "100.01" })])).toEqual([]);
    expect(marked([charge(1, 0), charge(2, 3, { merchant: "NORWALK HOS DANBURY USA" })])).toEqual([]);
    expect(marked([charge(1, 0), charge(2, 3, { last4: "1234" })])).toEqual([]);
  });

  it("goes by the merchant without regard to case and spaces, and never marks a catch with no time or no card", () => {
    expect(marked([charge(1, 0), charge(2, 3, { merchant: "  danbury hospital danbury usa " })])).toEqual([2]);
    expect(marked([charge(1, 0), { ...charge(2, 3), when: undefined }])).toEqual([]);
    expect(marked([charge(1, 0, { last4: undefined }), charge(2, 3, { last4: undefined })])).toEqual([]);
  });

  it("marks a catch whose twin is already sorted, within 10 minutes", () => {
    expect(marked([charge(2, 0)], [sortedTwin(0)])).toEqual([2]);
    expect(marked([charge(2, 10)], [sortedTwin(0)])).toEqual([2]);
    expect(marked([charge(2, 0)], [sortedTwin(7)])).toEqual([2]);
  });

  it("does not mark a catch whose sorted twin is further apart or differs in amount, merchant or card", () => {
    expect(marked([charge(2, 11)], [sortedTwin(0)])).toEqual([]);
    expect(marked([charge(2, 0)], [sortedTwin(0, { amount: 99 })])).toEqual([]);
    expect(marked([charge(2, 0)], [sortedTwin(0, { merchant: "NORWALK HOS DANBURY USA" })])).toEqual([]);
    expect(marked([charge(2, 0)], [sortedTwin(0, { last4: "1234" })])).toEqual([]);
    expect(marked([charge(2, 0)], [{ ...sortedTwin(0), last4: undefined, happened: undefined }])).toEqual([]);
  });

  it("the Nov 21 Danbury trio: the one sorted, the two waiting are marked, the $0.01 at 7:37 is not their duplicate", () => {
    const first = charge(1, 0);
    const second = charge(2, 0);
    const third = charge(3, 0);
    const penny = alert(4, "NORWALK HOS DANBURY USA", "0.01", at(4));
    const records = [sortedTwin(0, { id: first.id })];
    const waiting = waitingCharges([first, second, third, penny], book, null, new Set(), new Set([first.id]), { sortedRecords: records });
    expect(waiting.map((c) => [c.alert.seq, c.duplicate])).toEqual([
      [4, false],
      [3, true],
      [2, true],
    ]);
  });

  it("Drop takes a catch off the list, and its twin is no longer a duplicate of it", () => {
    expect(waitingCharges([charge(1, 0), charge(2, 3)], book, null, new Set(), new Set(), { dropped: new Set([charge(1, 0).id]) }).map((c) => [c.alert.seq, c.duplicate])).toEqual([[2, false]]);
  });

  it("Keep clears the mark but leaves the catch on the list", () => {
    const keptId = charge(2, 3).id;
    const waiting = waitingCharges([charge(1, 0), charge(2, 3)], book, null, new Set(), new Set(), { kept: new Set([keptId]) });
    expect(waiting.map((c) => [c.alert.seq, c.duplicate])).toEqual([
      [2, false],
      [1, false],
    ]);
  });

  describe("what this phone keeps", () => {
    beforeEach(() => localStorage.clear());

    it("keeps a dropped catch and a kept one on the phone, once each", () => {
      dropCharge("a");
      dropCharge("a");
      keepCharge("b");
      expect([...readDropped()]).toEqual(["a"]);
      expect([...readKept()]).toEqual(["b"]);
      expect(JSON.parse(localStorage.getItem(DROPPED_KEY) ?? "[]")).toEqual(["a"]);
      expect(JSON.parse(localStorage.getItem(NOT_DUPLICATE_KEY) ?? "[]")).toEqual(["b"]);
    });
  });
});
