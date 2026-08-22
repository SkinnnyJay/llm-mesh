import { Readable, Writable } from "node:stream";

/**
 * Minimal stand-in for the ChildProcess surface the executor touches, for use
 * with the executor's injected `spawn`. Driving a scripted stdout is the only
 * way to reach the NDJSON parser, which is not exported.
 */
export function fakeChild(stdout: Readable, exitCode = 0): Record<string, unknown> {
  const self: Record<string, unknown> = {
    pid: 424_242,
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    stdout,
  };
  self["once"] = (event: string, listener: (code: number) => void) => {
    // The executor only awaits "exit" after stdout has closed, so answering
    // immediately is the same ordering a real child gives it.
    if (event === "exit") queueMicrotask(() => listener(exitCode));
    return self;
  };
  self["on"] = () => self;
  return self;
}

/** A stdout that emits the given NDJSON lines and then closes. */
export function scriptedStdout(lines: readonly string[]): Readable {
  return Readable.from([`${lines.join("\n")}\n`]);
}

/** A stdout that stays open, like an agent that has produced nothing yet. */
export function silentStdout(): Readable {
  return new Readable({ read() {} });
}
