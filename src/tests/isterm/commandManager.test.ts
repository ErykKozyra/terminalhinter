// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import xterm from "@xterm/headless";

import { CommandManager } from "../../isterm/commandManager.js";
import { Shell } from "../../utils/shell.js";

const write = async (terminal: xterm.Terminal, data: string) => {
  await new Promise<void>((resolve) => terminal.write(data, resolve));
};

test("clears the public command snapshot as soon as a new prompt starts", async () => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 80 });
  const manager = new CommandManager(terminal, Shell.Bash);

  manager.handlePromptStart();
  await write(terminal, "> ");
  manager.handlePromptEnd();
  await write(terminal, "abc");
  manager.termSync();
  expect(manager.getState().commandText).toBe("abc");
  const commandVersion = manager.getStateVersion();

  manager.handlePromptStart();

  expect(manager.getState().commandText).toBeUndefined();
  expect(manager.getStateVersion()).toBeGreaterThan(commandVersion);
});

test("does not track commands in the alternate buffer", async () => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 80 });
  const manager = new CommandManager(terminal, Shell.Bash);

  manager.handlePromptStart();
  await write(terminal, "> ");
  manager.handlePromptEnd();
  await write(terminal, "abc");
  manager.termSync();
  expect(manager.getState().commandText).toBe("abc");
  const normalBufferVersion = manager.getStateVersion();

  await write(terminal, "\u001B[?1049h");
  await write(terminal, "alternate command");
  manager.handlePromptStart();
  manager.handlePromptEnd();
  manager.termSync();

  expect(terminal.buffer.active.type).toBe("alternate");
  expect(manager.getState()).toEqual({});
  expect(manager.getStateVersion()).toBeGreaterThan(normalBufferVersion);
  const alternateBufferVersion = manager.getStateVersion();

  manager.clearActiveCommand();

  await write(terminal, "\u001B[?1049l");
  manager.termSync();

  expect(manager.getState().commandText).toBe("abc");
  expect(manager.getStateVersion()).toBeGreaterThan(alternateBufferVersion);
});

test("keeps typed text before the cursor even when a highlighter paints it in a dull color", async () => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 80 });
  const manager = new CommandManager(terminal, Shell.Zsh);

  manager.handlePromptStart();
  await write(terminal, "> ");
  manager.handlePromptEnd();
  // zsh-syntax-highlighting style output: a yellow builtin, then the argument in palette white (7)
  await write(terminal, "\u001B[33mcd\u001B[0m \u001B[37mwebsites/\u001B[0m");
  manager.termSync();

  expect(manager.getState().commandText).toBe("cd websites/");
});

test("still treats dull text after the cursor as an autosuggestion", async () => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 80 });
  const manager = new CommandManager(terminal, Shell.Zsh);

  manager.handlePromptStart();
  await write(terminal, "> ");
  manager.handlePromptEnd();
  // zsh-autosuggestions style: typed "cd w", ghost "ebsites/" in palette 8, cursor moved back after "w"
  await write(terminal, "cd w\u001B[90mebsites/\u001B[0m\u001B[8D");
  manager.termSync();

  expect(manager.getState().commandText).toBe("cd w");
});

test.each([
  ["with two spaces at the end of the prompt", "~/shop >  ", "git st"],
  ["with one", "~/shop > ", "git st"],
])("the command starts at the cursor when the prompt has a part on the right, %s", async (_name, prompt, typed) => {
  const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 60 });
  const manager = new CommandManager(terminal, Shell.Zsh);
  manager.handlePromptStart();
  await write(terminal, `${prompt}\u001b[s\u001b[1;50H12:00:00 ok\u001b[u`);
  manager.handlePromptEnd();
  await write(terminal, typed);
  manager.termSync();
  expect(manager.getState().commandText).toBe(typed);
});

describe("a line longer than the window", () => {
  const start = async (typed: string) => {
    const terminal = new xterm.Terminal({ allowProposedApi: true, rows: 10, cols: 20 });
    const manager = new CommandManager(terminal, Shell.Zsh);
    manager.handlePromptStart();
    await write(terminal, "> ");
    manager.handlePromptEnd();
    await write(terminal, typed);
    manager.termSync();
    return { terminal, manager };
  };

  test.each([
    ["wrapped by the terminal", "git add one two three four", 1],
    ["moved to the next row by the shell", "git add one two th\r\nree four", 1],
    ["with a space at the edge that the shell did not draw", "git add one two t\r\nhree four", 1],
    ["on three rows", "git add one two three four five six seven eight", 2],
    ["not longer at all", "git add one two", 0],
  ])("%s", async (_name, typed, rowsAbove) => {
    const { manager } = await start(typed);
    expect(manager.getRowsAboveCursor()).toBe(rowsAbove);
    expect(manager.getState()).toEqual(expect.objectContaining({ hasOutput: false, cursorTerminated: true }));
    expect(manager.getState().commandText?.replaceAll(" ", "")).toBe(typed.replace("\r\n", "").replaceAll(" ", ""));
  });

  test.each([
    ["after an operator", "echo one &&\r\ngit che", 1, "git che"],
    ["after a backslash", "git push \\\r\n  --for", 1, "--for"],
    ["in a loop, moved to the right by fish", "for f in a b; do\r\n        git ad", 1, "git ad"],
    ["after a pipe, the third row", "ls |\r\nsort |\r\nhea", 2, "hea"],
  ])("with line breaks in it, %s", async (_name, typed, rowsAbove, end) => {
    const { manager } = await start(typed);
    expect(manager.getRowsAboveCursor()).toBe(rowsAbove);
    expect(manager.getState().hasOutput).toBe(false);
    expect(manager.getState().commandText?.endsWith(end)).toBe(true);
  });

  test("a wide character that does not fit at the edge leaves no space in the name", async () => {
    const { manager } = await start("cat abcdefghijklm\u65e5\u672c");
    expect(manager.getState().commandText).toBe("cat abcdefghijklm\u65e5\u672c");
  });

  test("another program under the line is not a part of it, and the line is read again when it is gone", async () => {
    const { terminal, manager } = await start("git st");
    // fzf --height: room for its rows, then what it found and its own prompt
    await write(terminal, "\r\n\n\n\n\u001b[3A  git status --short\r\n  1/6 ------------\r\n> git st");
    manager.termSync();
    expect(manager.getState()).toEqual(expect.objectContaining({ hasOutput: true, commandText: "git st" }));
    expect(manager.getRowsAboveCursor()).toBe(0);

    await write(terminal, "\r\u001b[3A\u001b[J> git status --short");
    manager.termSync();
    expect(manager.getState()).toEqual(expect.objectContaining({ hasOutput: false, commandText: "git status --short" }));
  });

  test("nor is it with a prompt on the right side", async () => {
    const { terminal, manager } = await start("ls\u001b[1;15H12:00\u001b[1;5H");
    expect(manager.getState().hasOutput).toBe(false);
    await write(terminal, "\r\n> ");
    manager.termSync();
    expect(manager.getState().hasOutput).toBe(true);
  });
});
