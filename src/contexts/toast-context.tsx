import { createContext, useState, useCallback, useRef, useEffect } from "react";
import type { ReactNode } from "react";
import { NoticeContext, NoticeSays, type Notice } from "./notice-context";

export type ToastVariant = "success" | "error" | "info" | "warning";

interface Toast {
  id: number;
  message: string;
  variant: ToastVariant;
}

interface ToastContextValue {
  showToast: (message: string, variant?: ToastVariant) => void;
}

export const ToastContext = createContext<ToastContextValue | null>(null);

const MAX_TOASTS = 3;
const AUTO_DISMISS_MS = 3000;

const variantStyles: Record<ToastVariant, string> = {
  success: "bg-green-600 text-white",
  error: "bg-red-600 text-white",
  info: "bg-blue-600 text-white",
  warning: "bg-yellow-500 text-black",
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(0);
  // notices have no timer and no limit: each goes only by his tap
  const [notices, setNotices] = useState<(Notice & { id: number })[]>([]);
  // the 3 s dismissals still pending; a provider that goes (a test ends) clears them
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach(clearTimeout);
      pending.clear();
    };
  }, []);

  const removeToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback(
    (message: string, variant: ToastVariant = "info") => {
      const id = nextId.current++;
      setToasts((prev) => {
        const updated = [...prev, { id, message, variant }];
        if (updated.length > MAX_TOASTS) {
          return updated.slice(updated.length - MAX_TOASTS);
        }
        return updated;
      });

      const timer = setTimeout(() => {
        timers.current.delete(timer);
        removeToast(id);
      }, AUTO_DISMISS_MS);
      timers.current.add(timer);
    },
    [removeToast],
  );

  const showNotice = useCallback((notice: Notice) => {
    const id = nextId.current++;
    setNotices((prev) => [...prev, { ...notice, id }]);
  }, []);

  const removeNotice = useCallback((id: number) => {
    setNotices((prev) => prev.filter((n) => n.id !== id));
  }, []);

  return (
    <ToastContext value={{ showToast }}>
      <NoticeContext value={showNotice}>{children}</NoticeContext>
      {/* above the camera screens, so a notice is seen on whatever he is on */}
      <div className="fixed bottom-[calc(var(--tt-nav-h)+1rem)] right-4 z-[70] flex flex-col gap-2">
        {notices.map((notice) => (
          <NoticeItem key={notice.id} notice={notice} onDone={() => removeNotice(notice.id)} />
        ))}
        {toasts.map((toast) => (
          <ToastItem
            key={toast.id}
            toast={toast}
            onDismiss={() => removeToast(toast.id)}
          />
        ))}
      </div>
    </ToastContext>
  );
}

function ToastItem({
  toast,
  onDismiss,
}: {
  toast: Toast;
  onDismiss: () => void;
}) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <div
      role="alert"
      className={`
        rounded-lg px-4 py-3 shadow-lg transition-all duration-300 min-w-64 max-w-sm
        flex items-center justify-between
        ${variantStyles[toast.variant]}
        ${visible ? "translate-y-0 opacity-100" : "translate-y-2 opacity-0"}
      `}
    >
      <span className="text-sm font-medium">{toast.message}</span>
      <button
        onClick={onDismiss}
        className="ml-3 shrink-0 opacity-70 hover:opacity-100 transition-opacity"
        aria-label="Dismiss"
      >
        ✕
      </button>
    </div>
  );
}

function NoticeItem({ notice, onDone }: { notice: Notice; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const [said, setSaid] = useState<string | null>(null);

  async function retry() {
    setBusy(true);
    setRefused(false);
    try {
      const made = await notice.retry?.();
      if (made instanceof NoticeSays) {
        setSaid(made.words);
        setBusy(false);
      } else {
        onDone();
      }
    } catch (err) {
      console.error(notice.message, err);
      setRefused(true);
      setBusy(false);
    }
  }

  const button = "min-h-12 rounded-lg border border-white/70 px-4 text-sm font-semibold cursor-pointer disabled:opacity-50";
  return (
    <div role="alert" className="min-w-64 max-w-sm rounded-lg bg-red-600 px-4 py-3 text-white shadow-lg">
      <p className="text-sm font-medium">{said ?? notice.message}</p>
      {refused && <p className="text-sm">That failed again.</p>}
      <div className="mt-2 flex gap-2">
        {notice.retry && said === null && (
          <button type="button" disabled={busy} onClick={() => void retry()} className={button}>
            Try again
          </button>
        )}
        <button type="button" disabled={busy} onClick={onDone} className={button}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
