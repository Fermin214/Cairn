import { useEffect, useRef, useState } from 'react';

export function useWritingUploads() {
  const pending = useRef(new Set<Promise<boolean>>());
  const [busy, setBusy] = useState(false);
  function track(task: Promise<boolean>) {
    pending.current.add(task);
    setBusy(true);
    void task.finally(() => {
      pending.current.delete(task);
      if (!pending.current.size) setBusy(false);
    });
  }
  async function finish() {
    let uploaded = true;
    while (pending.current.size) {
      const results = await Promise.all(pending.current);
      uploaded = uploaded && results.every(Boolean);
    }
    return uploaded;
  }
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (pending.current.size) event.preventDefault();
    };
    addEventListener('beforeunload', unload);
    return () => removeEventListener('beforeunload', unload);
  }, []);
  return { busy, track, finish };
}
