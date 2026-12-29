import Dexie from "dexie";
import { describeUnlockError } from "./passkey";

describe("describeUnlockError: these places in plain words (mw-mr4xgrw.247)", () => {
  it.each([
    ["a database error", new Dexie.DatabaseClosedError("closed under us")],
    ["a browser error", new DOMException("closed under us", "SecurityError")],
    ["a TypeError", new TypeError("closed under us")],
    ["no Error at all", "closed under us"],
  ])("%s shows plain words", (_, err) => {
    expect(describeUnlockError(err)).toBe("The fingerprint did not work.");
  });

  it("the app's own refusals and the two the phone words are kept, while any other failure reads plain", () => {
    expect(describeUnlockError(new TypeError("closed under us"))).toBe("The fingerprint did not work.");
    expect(describeUnlockError(new Error("No fingerprint is set up on this device."))).toBe("No fingerprint is set up on this device.");
    expect(describeUnlockError(new DOMException("x See: https://www.w3.org/x", "NotAllowedError"))).toBe(
      "Fingerprint cancelled. Tap the button to try again.",
    );
    expect(describeUnlockError(new DOMException("x", "NotSupportedError"))).toBe(
      "This browser cannot use a fingerprint here; use your 12 words instead.",
    );
  });
});
