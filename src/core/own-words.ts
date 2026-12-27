// What the screen may say of a caught error. A generic piece: no app imports, so that it can be lifted into pwa-kit.
import Dexie from "dexie";

/** The errors the language throws: the code broke, so their text is technical. */
const LANGUAGE_ERRORS = [TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError];

/**
 * The error's own text when it was written for the person (a plain Error the app throws, or one of its own error classes), else
 * `plain`, the words of the place that caught it. The database's errors (Dexie's and DOMException) and the language's own are
 * technical, and a thing that is no Error, or has no text, says nothing. It does not log: the caller's catch does.
 */
export function ownWords(err: unknown, plain: string): string {
  if (!(err instanceof Error) || !err.message) return plain;
  if (err instanceof Dexie.DexieError || err instanceof DOMException) return plain;
  if (LANGUAGE_ERRORS.some((kind) => err instanceof kind)) return plain;
  return err.message;
}
