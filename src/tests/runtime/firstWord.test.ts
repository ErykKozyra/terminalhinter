// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// The first word of a line: a command typed in full has to run, whatever else starts with the same letters.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";

import { Shell } from "../../utils/shell.js";

const aliases: Record<string, string> = { gst: "git status", lsa: "ls -lah", md: "mkdir -p", whence: "x" };
jest.unstable_mockModule("../../runtime/alias.js", () => ({
  getAliasNames: () => Object.keys(aliases).sort(),
  getAliasCommand: (name: string) => aliases[name],
  aliasExpand: (tokens: unknown) => tokens,
  isShellFunction: () => false,
  loadAliases: async () => {},
}));

const { getSuggestions } = await import("../../runtime/runtime.js");
const { isCommand } = await import("../../runtime/extras/builtins.js");
const { unpackResources } = await import("../../utils/node.js");

let bin: string;
const savedPath = process.env.PATH;
beforeAll(async () => {
  await unpackResources();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), "thint-first-"));
  fs.writeFileSync(path.join(bin, "gi"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "doc"), "only a text\n", { mode: 0o644 });
  fs.mkdirSync(path.join(bin, "dock"));
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
});
afterAll(() => {
  process.env.PATH = savedPath;
  fs.rmSync(bin, { recursive: true, force: true });
});

const first = async (word: string, shell = Shell.Zsh) => {
  const blob = await getSuggestions(word, os.tmpdir(), shell);
  return { name: blob?.suggestions[0]?.name, runsAsTyped: blob?.runsAsTyped === true };
};

test("a name typed in full comes before an alias that starts with it", async () => {
  expect(await first("ls")).toEqual({ name: "ls", runsAsTyped: false });
  expect(await first("md")).toEqual({ name: "md", runsAsTyped: false });
  expect((await first("gs")).name).toBe("gst");
});

test("a command of the shell without an entry runs as typed", async () => {
  expect((await first("alias")).runsAsTyped).toBe(true);
  expect((await first("type", Shell.Bash)).runsAsTyped).toBe(true);
  expect((await first("gc", Shell.Pwsh)).runsAsTyped).toBe(true);
  expect((await first("gi")).runsAsTyped).toBe(process.platform !== "win32");
  expect((await first("doc")).runsAsTyped).toBe(false);
  expect((await first("dock")).runsAsTyped).toBe(false);
});

const words: [string, Shell, boolean][] = [
  ["time", Shell.Zsh, true],
  ["whence", Shell.Zsh, true],
  ["funcsave", Shell.Fish, true],
  ["funcsave", Shell.Zsh, false],
  ["cls", Shell.Cmd, true],
  ["thint-no-such-command", Shell.Zsh, false],
  ["../../bin/sh", Shell.Zsh, false],
];
test.each(words)("%s in %s", async (word, shell, expected) => expect(await isCommand(word, shell)).toBe(expected));
