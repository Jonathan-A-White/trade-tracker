import Dexie from "dexie";
import { YnabError, YnabRefusedError } from "@/ynab/api";
import { ownWords } from "./own-words";

const PLAIN = "This phone could not do that.";

describe("ownWords", () => {
  it.each([
    ["a Dexie error", new Dexie.DatabaseClosedError("Database has been closed")],
    ["a Dexie quota error", new Dexie.QuotaExceededError("QuotaExceededError")],
    ["a DOMException", new DOMException("The transaction was aborted.", "AbortError")],
    ["a TypeError", new TypeError("Cannot read properties of undefined")],
    ["a RangeError", new RangeError("Invalid time value")],
    ["a ReferenceError", new ReferenceError("x is not defined")],
    ["a SyntaxError", new SyntaxError("Unexpected token")],
    ["a string", "boom"],
    ["nothing", undefined],
    ["an Error with no words", new Error("")],
  ])("gives the plain words for %s", (_name, err) => {
    expect(ownWords(err, PLAIN)).toBe(PLAIN);
  });

  it("gives the app's own words", () => {
    expect(ownWords(new Error("No budget is connected."), PLAIN)).toBe("No budget is connected.");
  });

  it("gives the words of the app's own error classes", () => {
    expect(ownWords(new YnabRefusedError(), PLAIN)).toBe("YNAB did not accept this token.");
    expect(ownWords(new YnabError("Could not reach YNAB. Check the connection and try again."), PLAIN)).toBe(
      "Could not reach YNAB. Check the connection and try again.",
    );
  });
});
