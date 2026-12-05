export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept,deny) => { resolve = accept; reject = deny; });
  return { promise,resolve,reject };
}
