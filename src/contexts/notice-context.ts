import { createContext } from "react";

/** A save that failed, or words he must read, where no page is left to say so. */
export interface Notice {
  message: string;
  /**
   * Makes the same write again; the notice goes when it resolves, unless it resolves with a NoticeSays. Left out when there is
   * nothing to try again: the notice then has Dismiss alone.
   */
  retry?: () => Promise<unknown>;
}

/** What a Try again resolves with when it made something he must still read: the notice then shows these words until Dismiss. */
export class NoticeSays {
  readonly words: string;

  constructor(words: string) {
    this.words = words;
  }
}

/** Shows a notice that stays, over whatever page he is on, until he saves or dismisses it (drawn by ToastProvider). */
export const NoticeContext = createContext<(notice: Notice) => void>((notice) => console.error(notice.message));
