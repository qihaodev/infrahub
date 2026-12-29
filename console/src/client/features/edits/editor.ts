import { useEffect, useState } from 'react';

// Keep the initial snapshot local to the dialog, independent of cache refreshes.
export function useDraft<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [open] = useState(() => load);
  const [draft, setDraft] = useState<T>();
  const [error, setError] = useState<Error>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    queueMicrotask(() => {
      if (signal.aborted) return;
      void open(signal).then(
        (value) => !signal.aborted && setDraft(value),
        (reason: Error) => !signal.aborted && setError(reason),
      );
    });
    return () => controller.abort();
  }, [open]);
  return { draft, setDraft, error };
}
