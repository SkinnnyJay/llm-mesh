import { Readable, Writable } from "node:stream";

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
    if (event === "exit") queueMicrotask(() => listener(exitCode));
    return self;
  };
  self["on"] = () => self;
  return self;
}

export function scriptedStdout(lines: readonly string[]): Readable {
  return Readable.from([`${lines.join("\n")}\n`]);
}

export function silentStdout(): Readable {
  return new Readable({ read() {} });
}
