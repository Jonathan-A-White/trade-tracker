// What the screen may say of a caught error. A generic piece: no app imports, so that it can be lifted into pwa-kit.
import Dexie from "dexie";

/** The errors the language throws: the code broke, so their text is technical. */
const LANGUAGE_ERRORS = [TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError];

/** What a screen says when the phone itself failed and the place has no better words. */
export const PHONE_FAILED = "This phone could not do that.";

/**
 * Whether the phone itself failed: its database refused (Dexie's errors and DOMException) or the code threw one of the language's
 * own. Anything else is a refusal somebody worded (a service's, the app's own) or nothing at all.
 */
export function isPhoneFailure(err: unknown): boolean {
  return err instanceof Dexie.DexieError || err instanceof DOMException || LANGUAGE_ERRORS.some((kind) => err instanceof kind);
}

/**
 * The error's own text when it was written for the person (a plain Error the app throws, or one of its own error classes), else
 * `plain`, the words of the place that caught it. A phone failure's text is technical, so it is never given: it reads as `phone`,
 * for a place whose `plain` blames someone else, or as `plain` when none is given. A thing that is no Error, or has no text, says
 * nothing. It does not log: the caller's catch does.
 */
export function ownWords(err: unknown, plain: string, phone: string = plain): string {
  if (isPhoneFailure(err)) return phone;
  if (!(err instanceof Error) || !err.message) return plain;
  return err.message;
}
