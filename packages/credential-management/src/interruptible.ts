/** Stop waiting when the caller's signal fires. Always observe the original promise, including late rejection. */
export function interruptible<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const detach = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void pending.then(value => {
      detach();
      if (signal.aborted) abort();
      else resolve(value);
    }, error => {
      detach();
      reject(signal.aborted ? signal.reason : error);
    });
  });
}
