export type Disposer = () => Promise<void> | void;

export interface Disposers {
  add(dispose: Disposer): void;
  /** Runs every disposer newest first, then throws the first failure. */
  disposeAll(): Promise<void>;
}

export function createDisposers(): Disposers {
  const stack: Disposer[] = [];
  return {
    add(dispose) {
      stack.push(dispose);
    },
    async disposeAll() {
      const errors: unknown[] = [];
      for (let dispose = stack.pop(); dispose !== undefined; dispose = stack.pop()) {
        try {
          await dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw errors[0];
    },
  };
}
