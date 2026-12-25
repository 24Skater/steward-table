"use client";

/** What was not saved. It stays until dismissed, so nobody looking away misses it. */
export function SaveError({
  message,
  onDismiss,
}: {
  message: string | null;
  onDismiss: () => void;
}) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="fixed inset-x-3 bottom-20 z-50 mx-auto flex max-w-md items-start gap-3 rounded-lg bg-red-900 px-4 py-3 text-left text-sm font-medium text-red-50 shadow-xl"
    >
      <span className="min-w-0 flex-1">{message}</span>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onDismiss();
        }}
        className="shrink-0 font-semibold underline"
      >
        Dismiss
      </button>
    </div>
  );
}
