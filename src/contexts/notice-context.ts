import { createContext } from "react";

/** A save that failed where no page is left to say so. */
export interface Notice {
  message: string;
  /** Makes the same write again; the notice goes when it resolves. */
  retry: () => Promise<void>;
}

/** Shows a notice that stays, over whatever page he is on, until he saves or dismisses it (drawn by ToastProvider). */
export const NoticeContext = createContext<(notice: Notice) => void>((notice) => console.error(notice.message));
