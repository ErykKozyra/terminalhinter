// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// Where the list goes. One terminal gets what the shell prints, another one what thint makes of it: next to the list
// the two must show the same, the command line on all its rows, and once the list is closed nothing may be left of it.

import { jest } from "@jest/globals";
import xterm from "@xterm/headless";

import type { SuggestionManager } from "../../ui/suggestionManager.js";
import { Shell } from "../../utils/shell.js";

type Listener = (data: string) => void;
const shell = { output: (() => {}) as Listener };
jest.unstable_mockModule("node-pty", () => ({
  default: {
    spawn: (_file: string, _args: string[], options: { cols: number; rows: number }) => ({
      pid: 1,
      cols: options.cols,
      rows: options.rows,
      process: "bash",
      onData: (listener: Listener) => (shell.output = listener),
      onExit: () => {},
      write: () => {},
      resize: () => {},
    }),
  },
}));
jest.unstable_mockModule("../../utils/shellEnv.js", () => ({ createShellEnvFile: () => undefined, readShellEnvFile: () => {}, commandEnv: () => process.env }));
const { ISTerm } = await import("../../isterm/pty.js");
const { SuggestionRenderer } = await import("../../ui/suggestionRenderer.js");
const { IstermPromptStart, IstermPromptEnd } = await import("../../utils/ansi.js");

const cols = 30;
const rows = 16;
const entry = "#".repeat(10);
const screenRows = ({ buffer: { active } }: xterm.Terminal) =>
  Array.from({ length: rows }, (_, y) => active.getLine(active.baseY + y)?.translateToString(true) ?? "");

const session = async () => {
  const options = { cols, rows, allowProposedApi: true };
  const plain = new xterm.Terminal(options);
  const screen = new xterm.Terminal(options);
  const term = new ISTerm({ shell: Shell.Bash, shellTarget: "bash", cols, rows, underTest: false, login: false });
  const list = { open: false, height: 5 };
  const suggestions = {
    render: (_direction: string, cursorX: number, room: number) =>
      list.open
        ? Array.from({ length: Math.min(room, list.height) }, () => ({ startX: Math.min(cursorX, cols - entry.length), length: entry.length, data: entry }))
        : [],
    showsOnEmptyLine: () => false,
    suspend: async () => {},
  } as unknown as SuggestionManager;
  const renderer = new SuggestionRenderer(term, suggestions, (data) => screen.write(data));
  let drawn = () => {};
  term.onData((data) => {
    renderer.renderPtyData(data, false);
    drawn();
  });

  let text = "";
  const print = async (data: string) => {
    plain.write(data);
    await new Promise<void>((resolve) => {
      drawn = resolve;
      shell.output(data);
    });
  };
  // a line editor that writes each key on its own (bash) and one that writes the whole line again (zsh, fish)
  const column = () => (2 + text.length) % cols;
  const type = async (letters: string) => {
    for (const letter of letters) {
      text += letter;
      await print(column() === 0 ? `${letter} \r` : letter);
    }
  };
  const erase = async (count = 1) => {
    for (let i = 0; i < count && text.length > 0; i++) {
      const wrapped = column() === 0;
      text = text.slice(0, -1);
      await print(wrapped ? `\u001b[A\u001b[${cols - 1}C\u001b[K` : "\b\u001b[K");
    }
  };
  const rewrite = async (next: string) => {
    const up = Math.floor((2 + text.length) / cols);
    text = next;
    await print(`${up > 0 ? `\u001b[${up}A` : ""}\r\u001b[2C\u001b[J${next}${column() === 0 ? " \r" : ""}`);
  };
  const prompt = async () => {
    text = "";
    await print(`${IstermPromptStart}% ${IstermPromptEnd}`);
  };
  const run = async (output: string) => {
    term.clearCommand();
    list.open = false;
    await print(`\r\n${output}`);
    await prompt();
  };
  const toggle = (open: boolean) => {
    list.open = open;
    renderer.renderSuggestionUpdate(false);
  };

  const check = async () => {
    await Promise.all([plain, screen].map((t) => new Promise<void>((resolve) => t.write("", resolve))));
    const [expected, actual] = [screenRows(plain), screenRows(screen)];
    const cursor = plain.buffer.active.cursorY;
    const covered = actual.map((row, y) => (row.includes(entry) ? y : -1)).filter((y) => y >= 0);
    // the list is in one piece, right under the row with the cursor or right above the first row of the line
    const first = cursor - Math.floor((2 + text.length) / cols);
    const place =
      covered.length === 0 ? "none" : covered[0] === cursor + 1 ? "below" : covered.at(-1) === first - 1 ? "above" : `rows ${covered}, line ${first}-${cursor}`;
    expect(["none", "below", "above"]).toContain(place);
    expect(covered).toEqual(covered.map((_, i) => covered[0] + i));
    expect(actual.map((row, y) => (covered.includes(y) ? "" : row))).toEqual(expected.map((row, y) => (covered.includes(y) ? "" : row)));
    expect([screen.buffer.active.cursorX, screen.buffer.active.cursorY]).toEqual([plain.buffer.active.cursorX, cursor]);
    return place;
  };
  return { list, print, type, erase, rewrite, prompt, run, toggle, check };
};

const words = (length: number) => "ls a-long-name-of-a-file and-one-more-of-them and-then-some ".repeat(3).slice(0, length);

test("above a line of three rows at the bottom of the window", async () => {
  const s = await session();
  await s.print("1\r\n".repeat(rows));
  await s.prompt();
  s.toggle(true);
  for (const letter of words(70)) {
    await s.type(letter);
    expect(await s.check()).toBe("above");
  }
  for (let i = 0; i < 65; i++) {
    await s.erase();
    expect(await s.check()).toBe("above");
  }
  s.toggle(false);
  expect(await s.check()).toBe("none");
});

test("under a line that gets one more row, and one less", async () => {
  const s = await session();
  await s.prompt();
  s.toggle(true);
  for (const letter of words(34)) {
    await s.type(letter);
    expect(await s.check()).toBe("below");
  }
  for (let i = 0; i < 10; i++) {
    await s.erase();
    expect(await s.check()).toBe("below");
  }
  await s.run("done\r\n");
  expect(await s.check()).toBe("none");
});

// the same numbers in every run
const random = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

test.each([1, 2, 3, 4, 5, 6])("after any keys, output and opening or closing of the list (%i)", async (seed) => {
  const next = random(seed);
  const s = await session();
  await s.print("start\r\n".repeat(Math.floor(next() * rows * 1.5)));
  await s.prompt();
  for (let step = 0; step < 80; step++) {
    const dice = next();
    if (dice < 0.4) await s.type(words(Math.ceil(next() * 25)));
    else if (dice < 0.6) await s.erase(Math.ceil(next() * 25));
    else if (dice < 0.75) await s.rewrite(words(Math.ceil(next() * 80)));
    else if (dice < 0.93) {
      s.list.height = 1 + Math.floor(next() * 9);
      s.toggle(next() < 0.7);
    } else await s.run(words(40).slice(0, Math.floor(next() * 40)) + "\r\n".repeat(1 + Math.floor(next() * 4)));
    await s.check();
  }
});
