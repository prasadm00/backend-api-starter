import { useEffect } from "react";
import { useAppDispatch, useAppSelector } from "@/app/hooks";
import { selectToasts, toastDismissed, type Toast } from "@/features/ui/uiSlice";

function ToastItem({ toast }: { toast: Toast }) {
  const dispatch = useAppDispatch();
  useEffect(() => {
    const id = setTimeout(
      () => dispatch(toastDismissed(toast.id)),
      toast.kind === "error" ? 6000 : 3500,
    );
    return () => clearTimeout(id);
  }, [dispatch, toast.id, toast.kind]);

  return (
    <div className={`toast toast-${toast.kind}`} role={toast.kind === "error" ? "alert" : "status"}>
      <span>{toast.message}</span>
      <button
        className="icon-btn"
        aria-label="Dismiss notification"
        onClick={() => dispatch(toastDismissed(toast.id))}
      >
        ✕
      </button>
    </div>
  );
}

/** Renders toasts from the Redux `ui` slice; anything can `dispatch(toast.success(...))`. */
export function Toaster() {
  const toasts = useAppSelector(selectToasts);
  return (
    <div className="toaster" aria-live="polite">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  );
}
