// What the screen says of a file's rows. A generic piece: no app imports, so that it can be lifted into pwa-kit.

const SHOWN = 3;

/** A file's errors as one line: the first three, and how many more there are. */
export function firstErrors(errors: string[], separator = ", "): string {
  const shown = errors.slice(0, SHOWN).join(separator);
  const more = errors.length - SHOWN;
  return more > 0 ? `${shown}${separator}and ${more} more` : shown;
}

/** The one line that says how many values a restore of the phone's own copy could not read; `count` is 1 or more. */
export function leftOutLine(count: number): string {
  return count === 1
    ? "1 value in the file could not be read and was left out."
    : `${count} values in the file could not be read and were left out.`;
}
