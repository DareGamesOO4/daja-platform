// Only share reads whose SQL has not started. A later visitor may already have
// observed a committed edit even if an older request is still in flight.
export function batchCatalogReads<T>() {
  const waiting = new Map<string, Promise<T>>();
  return (key: string, read: () => Promise<T>): Promise<T> => {
    const existing = waiting.get(key);
    if (existing) return existing;
    const batch = new Promise<T>((resolve, reject) => {
      setImmediate(() => {
        waiting.delete(key);
        void Promise.resolve().then(read).then(resolve, reject);
      });
    });
    waiting.set(key, batch);
    return batch;
  };
}
