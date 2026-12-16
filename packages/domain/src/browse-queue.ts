/** Turns pushed values into an async iterator that holds at most `limit` of them. */
export interface BrowseQueue<T> {
  /** True once the browse has ended. */
  readonly done: boolean;
  push(value: T): void;
  /** Ends the browse, resolving every pending `next()`. Runs `release` once. */
  finish(): void;
  iterator(): AsyncIterator<T>;
}

export function createBrowseQueue<T>(limit: number, release: () => void): BrowseQueue<T> {
  const queue: T[] = [];
  const waiters: Array<(result: IteratorResult<T>) => void> = [];
  let done = false;
  const ended = (): IteratorResult<T> => ({ value: undefined as unknown as T, done: true });

  const finish = (): void => {
    if (done) return;
    done = true;
    release();
    for (const resolve of waiters.splice(0)) resolve(ended());
  };

  return {
    get done() {
      return done;
    },
    finish,
    push(value) {
      if (done) return;
      const waiter = waiters.shift();
      if (waiter !== undefined) {
        waiter({ value, done: false });
      } else if (queue.length < limit) {
        // Discovery input is untrusted. A stalled consumer must not let
        // announcements allocate unbounded process memory.
        queue.push(value);
      }
    },
    iterator: () => ({
      async next() {
        const queued = queue.shift();
        if (queued !== undefined) return { value: queued, done: false };
        if (done) return ended();
        return new Promise<IteratorResult<T>>((resolve) => {
          waiters.push(resolve);
        });
      },
      async return() {
        finish();
        return ended();
      },
    }),
  };
}
