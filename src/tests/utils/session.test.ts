// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// The loop around the shell: what goes to the terminal, what goes to the shell, and how a session ends.

import { EventEmitter } from "node:events";
import { jest } from "@jest/globals";
import { Command } from "commander";

import { Shell } from "../../utils/shell.js";

type Listener<T> = (event: T) => void;
const shell = {
  output: (() => {}) as Listener<string>,
  exit: (() => {}) as Listener<{ exitCode: number }>,
  keys: "",
  sizes: [] as string[],
  signals: [] as unknown[],
};
jest.unstable_mockModule("node-pty", () => ({
  default: {
    spawn: (_file: string, _args: string[], options: { cols: number; rows: number }) => ({
      pid: 1,
      cols: options.cols,
      rows: options.rows,
      process: "bash",
      onData: (listener: Listener<string>) => (shell.output = listener),
      onExit: (listener: Listener<{ exitCode: number }>) => (shell.exit = listener),
      write: (data: string) => (shell.keys += data),
      resize: (cols: number, rows: number) => shell.sizes.push(`${cols}x${rows}`),
      kill: (signal: unknown) => shell.signals.push(signal),
    }),
  },
}));
let whileStarting = () => {};
jest.unstable_mockModule("which", () => ({ default: async () => (whileStarting(), "/bin/bash") }));
jest.unstable_mockModule("../../utils/shellEnv.js", () => ({ createShellEnvFile: () => undefined, readShellEnvFile: () => {}, commandEnv: () => process.env }));
const recordFailure = jest.fn();
jest.unstable_mockModule("../../utils/failure.js", () => ({ recordFailure }));
const listRow = "THE-LIST";
jest.unstable_mockModule("../../ui/suggestionManager.js", () => ({
  getMaxLines: () => 5,
  SuggestionManager: class {
    initialize() {}
    invalidate() {}
    noteInput() {}
    exec = async () => true;
    suspend = async () => {};
    update = () => false;
    consumeRefreshRequest = () => false;
    showsOnEmptyLine = () => false;
    render = () => [{ startX: 0, length: listRow.length, data: listRow }];
  },
}));
const { render } = await import("../../ui/ui-root.js");
const { IstermPromptStart, IstermPromptEnd } = await import("../../utils/ansi.js");

const question = "\u001b[6n";
const answer = "\u001b[7;5R";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Terminal extends EventEmitter {
  isTTY = true;
  isRaw = false;
  columns = 80;
  rows = 24;
  shown = "";
  setRawMode() {}
  write(data: string) {
    this.shown += data;
    return true;
  }
}
const real = { stdin: process.stdin, stdout: process.stdout };
let terminal: Terminal;
let keyboard: Terminal;
let exit: ReturnType<typeof jest.spyOn>;

const start = async () => {
  await render(new Command(), Shell.Bash, false, false);
  shell.output(`${IstermPromptStart}$ ${IstermPromptEnd}`);
  await wait(20);
  terminal.shown = "";
};
const type = async (keys: string) => {
  keyboard.emit("data", Buffer.from(keys));
  await wait(20);
};
const questions = () => terminal.shown.split(question).length - 1;

beforeEach(() => {
  Object.assign(shell, { keys: "", sizes: [], signals: [] });
  recordFailure.mockClear();
  terminal = new Terminal();
  keyboard = new Terminal();
  Object.defineProperty(process, "stdout", { value: terminal, configurable: true });
  Object.defineProperty(process, "stdin", { value: keyboard, configurable: true });
  exit = jest.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});
afterEach(() => {
  exit.mockRestore();
  Object.defineProperty(process, "stdout", { value: real.stdout, configurable: true });
  Object.defineProperty(process, "stdin", { value: real.stdin, configurable: true });
  for (const event of ["uncaughtException", "unhandledRejection", "SIGHUP", "SIGTERM"]) process.removeAllListeners(event);
});

const notOnWindows = process.platform === "win32" ? test.skip : test;

notOnWindows("Enter never asks the terminal where the cursor is, the key after it does", async () => {
  await start();
  await type("e");
  expect(questions()).toBe(1);
  await type(answer);
  await wait(300);
  await type("\r");
  expect(questions()).toBe(1);
  await type("l");
  expect(questions()).toBe(2);
  expect(shell.keys).toBe("e\rl");
});

notOnWindows("the end of a session waits for an answer that is still on its way", async () => {
  await start();
  await type("exit\r");
  shell.exit({ exitCode: 3 });
  await wait(30);
  expect(exit).not.toHaveBeenCalled();
  await type(answer);
  expect(exit).toHaveBeenCalledWith(3);
});

test("with nothing on its way the session ends at once, and with no answer soon after", async () => {
  await start();
  shell.exit({ exitCode: 0 });
  expect(exit).toHaveBeenCalledWith(0);
  exit.mockClear();

  await start();
  await type("exit\r");
  shell.exit({ exitCode: 4 });
  await wait(400);
  expect(exit).toHaveBeenCalledWith(4);
});

test("after an error the session goes on without the list", async () => {
  await start();
  await type("g");
  shell.output("g");
  await wait(20);
  expect(terminal.shown).toContain(listRow);

  process.emit("uncaughtException", new Error("something broke"));
  expect(recordFailure).toHaveBeenCalledTimes(1);
  terminal.shown = "";
  // the answer to the question asked with the g, and a key
  await type(`${answer}i`);
  expect(shell.keys).toBe("gi");
  shell.output("i");
  Object.assign(terminal, { columns: 100, rows: 30 });
  terminal.emit("resize");
  await wait(250);
  expect(shell.sizes).toEqual(["100x30"]);
  expect(terminal.shown).toBe("i");
  // an answer to a program of the shell passes
  await type(answer);
  expect(shell.keys).toBe(`gi${answer}`);
});

test("a window that was closed is not an error of the list", async () => {
  // as in src/index.ts, for commands like thint theme --list | head
  terminal.on("error", (e) => {
    throw e;
  });
  await start();
  jest.useFakeTimers(); // the two seconds the shell gets to save its history
  terminal.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }));
  jest.useRealTimers();
  expect(shell.signals).toEqual(["SIGHUP"]);
  expect(recordFailure).not.toHaveBeenCalled();
});

test("a window that gets its real size while the shell starts", async () => {
  whileStarting = () => Object.assign(terminal, { columns: 132, rows: 40 });
  await start();
  whileStarting = () => {};
  expect(shell.sizes).toEqual(["132x40"]);
  await wait(250); // the window is drawn again, before the next test has the real one back
});
