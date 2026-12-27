// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// The virtual terminal between the shell and the screen, with a shell made of the text the test sends.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { jest } from "@jest/globals";

import { Shell } from "../../utils/shell.js";

type Listener = (data: string) => void;
const shell = { output: (() => {}) as Listener, written: [] as string[], name: "" };
jest.unstable_mockModule("node-pty", () => ({
  default: {
    spawn: (_file: string, _args: string[], options: { cols: number; rows: number; name: string }) => {
      shell.name = options.name;
      return {
        pid: 1,
        cols: options.cols,
        rows: options.rows,
        process: "bash",
        onData: (listener: Listener) => (shell.output = listener),
        onExit: () => {},
        write: (data: string) => shell.written.push(data),
        resize: () => {},
      };
    },
  },
}));
// no folder in the temp directory for each of these terminals
jest.unstable_mockModule("../../utils/shellEnv.js", () => ({ createShellEnvFile: () => undefined, readShellEnvFile: () => {}, commandEnv: () => process.env }));
const { ISTerm, startFolder } = await import("../../isterm/pty.js");
const { IstermPromptStart, IstermPromptEnd } = await import("../../utils/ansi.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const start = async (rows = 10) => {
  shell.written = [];
  const term = new ISTerm({ shell: Shell.Bash, shellTarget: "bash", cols: 40, rows, underTest: false, login: false });
  const shown: string[] = [];
  term.onData((data) => shown.push(data));
  const print = async (data: string) => {
    shell.output(data);
    await settle();
  };
  return { term, shown, print };
};
const prompt = `${IstermPromptStart}% ${IstermPromptEnd}`;

describe("colors under the list come back as the program gave them", () => {
  test.each([
    ["one of the 16 of the theme", "31", "\u001b[31m"],
    ["a bright one", "94", "\u001b[94m"],
    ["a background of the theme", "42", "\u001b[42m"],
    ["a bright background", "103", "\u001b[103m"],
    ["one of the 256", "38;5;214", "\u001b[38;5;214m"],
    ["one of the first 16 by its number", "38;5;1", "\u001b[38;5;1m"],
    ["an exact color", "38;2;1;2;3", "\u001b[38;2;1;2;3m"],
    ["an exact dark background", "48;2;0;0;10", "\u001b[48;2;0;0;10m"],
  ])("%s", async (_name, code, expected) => {
    const { term, print } = await start();
    await print(`\u001b[${code}mword\u001b[0m`);
    const row = term.getViewportPatch();
    expect(row.slice(0, row.indexOf("word"))).toContain(expected);
  });
});

describe("a window cleared with Cmd+K", () => {
  // the prompt is on the sixth row and `git ` is typed after it
  const session = async () => {
    const all = await start();
    await all.print("one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n");
    await all.print(`${prompt}git `);
    expect(all.term.getCursorState().cursorY).toBe(5);
    return all;
  };

  test("the prompt is where the terminal says it is", async () => {
    const { term } = await session();
    const moved = jest.fn();
    expect(term.askCursorPosition()).toBe("\u001b[6n");
    expect(term.consumeCursorPositionQuery("\u001b[1;7R", moved)).toBe(false);
    await settle();
    expect(moved).toHaveBeenCalledTimes(1);
    expect(term.getCursorState()).toEqual(expect.objectContaining({ cursorY: 0, cursorX: 6 }));
    expect(term.getCommandState().commandText).toBe("git ");
    expect(term.getViewportPatch()).not.toContain("five");
  });

  test("nothing happens when it did not move", async () => {
    const { term } = await session();
    const moved = jest.fn();
    term.askCursorPosition();
    expect(term.consumeCursorPositionQuery("\u001b[6;7R", moved)).toBe(false);
    await settle();
    expect(moved).not.toHaveBeenCalled();
    expect(term.getCursorState().cursorY).toBe(5);
  });

  test("the answer to a question of a program goes to the program", async () => {
    const { term, print } = await session();
    const moved = jest.fn();
    await print("\u001b[6n");
    term.askCursorPosition();
    expect(term.consumeCursorPositionQuery("\u001b[1;7R", moved)).toBe(true);
    expect(term.consumeCursorPositionQuery("\u001b[1;7R", moved)).toBe(false);
    expect(term.consumeCursorPositionQuery("\u001b[1;7R", moved)).toBe(false);
    await settle();
    expect(moved).toHaveBeenCalledTimes(1);
  });

  test("an answer that comes after the line was run is too late", async () => {
    const { term } = await session();
    const moved = jest.fn();
    term.askCursorPosition();
    term.clearCommand();
    term.consumeCursorPositionQuery("\u001b[1;7R", moved);
    await settle();
    expect(moved).not.toHaveBeenCalled();
    expect(term.getCursorState().cursorY).toBe(5);
  });

  test("a program on the whole screen is left alone", async () => {
    const { term, print } = await session();
    const moved = jest.fn();
    await print("\u001b[?1049h\u001b[5;5H");
    term.askCursorPosition();
    term.consumeCursorPositionQuery("\u001b[1;1R", moved);
    await settle();
    expect(moved).not.toHaveBeenCalled();
    expect(term.getCursorState().cursorY).toBe(4);
  });
});

test("without the list, output goes straight through, and what was still waiting comes first", async () => {
  const { term, shown, print } = await start();
  await print("before ");
  const plain: string[] = [];
  shell.output("waiting ");
  term.bypass((data) => plain.push(data));
  shell.output("after ");
  await settle();
  expect(shown.join("")).toBe("before ");
  expect(plain.join("")).toBe("waiting after ");
});

test("keys written at once reach the shell in one piece, in order", async () => {
  const { term } = await start();
  for (const key of "git status") term.write(key);
  expect(shell.written).toEqual([]);
  await settle();
  expect(shell.written).toEqual(["git status"]);
});

test("a line with wide characters is read as it is", async () => {
  const { term, print } = await start();
  await print(`${prompt}cd 日本語/`);
  expect(term.getCommandState().commandText).toBe("cd 日本語/");
});

describe("the terminal around thint", () => {
  const names = ["TERM", "TMUX", "STY"] as const;
  const before = names.map((name) => process.env[name]);
  beforeEach(() => names.forEach((name) => delete process.env[name]));
  afterAll(() =>
    names.forEach((name, i) => {
      if (before[i] == null) delete process.env[name];
      else process.env[name] = before[i];
    }),
  );

  test("a prompt that names the tmux window leaves the name off the line", async () => {
    process.env.TMUX = "/tmp/tmux-501/default,1,0";
    const { term, shown, print } = await start();
    await print(`\u001bk~/shop\u001b\\${prompt}`);
    await print("\u001b");
    await print(`k~/shop\u001b\\git st`);
    expect(term.getCommandState().commandText).toBe("git st");
    expect(term.getCursorState()).toEqual(expect.objectContaining({ cursorX: 8, cursorY: 0 }));
    // tmux gets it as it came
    expect(shown.join("")).toContain("\u001bk~/shop\u001b\\");
  });

  test("the shell hears its name", async () => {
    process.env.TERM = "tmux-256color";
    await start();
    expect(shell.name).toBe(process.platform === "win32" ? "xterm-256color" : "tmux-256color");
    delete process.env.TERM;
    await start();
    expect(shell.name).toBe("xterm-256color");
  });
});

(process.platform === "win32" ? test.skip : test)("the shell starts in the folder as it was named, behind a link too", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "thint-folder-"));
  const before = process.cwd();
  try {
    fs.mkdirSync(path.join(root, "real"));
    fs.symlinkSync("real", path.join(root, "link"));
    process.chdir(path.join(root, "real"));
    expect(startFolder(path.join(root, "link"))).toBe(path.join(root, "link"));
    // PWD left over from somewhere else
    for (const other of [root, path.join(root, "gone"), "real", undefined]) expect(startFolder(other)).toBe(process.cwd());
  } finally {
    process.chdir(before);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
