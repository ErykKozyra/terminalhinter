// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { calculateReplacement, applyReplacement, sharedReplacement } from "../../runtime/replacement.js";
import { Suggestion } from "../../runtime/model.js";
import { CommandToken, parseCommand } from "../../runtime/parser.js";
import { Shell } from "../../utils/shell.js";

const makeSuggestion = (overrides: Partial<Suggestion> & { name: string }): Suggestion => ({
  allNames: [overrides.name],
  icon: "📦",
  priority: 50,
  ...overrides,
});

const makeToken = (overrides: Partial<CommandToken> & { token: string }): CommandToken => ({
  tokenLength: overrides.token.length,
  complete: false,
  isOption: false,
  ...overrides,
});

describe("calculateReplacement", () => {
  test("partial prefix appends remaining suffix", () => {
    expect(calculateReplacement(makeToken({ token: "sta" }), makeSuggestion({ name: "status" }))).toEqual({ backspaceCount: 0, insertText: "tus " });
  });
  test("full match returns undefined", () => {
    expect(calculateReplacement(makeToken({ token: "status" }), makeSuggestion({ name: "status" }))).toBeUndefined();
  });
  test("no token inserts full suggestion", () => {
    expect(calculateReplacement(undefined, makeSuggestion({ name: "status" }))).toEqual({ backspaceCount: 0, insertText: "status " });
  });
  test("complete token inserts full suggestion", () => {
    expect(calculateReplacement(makeToken({ token: "add", complete: true }), makeSuggestion({ name: "status" }))).toEqual({
      backspaceCount: 0,
      insertText: "status ",
    });
  });
  test("insertValue backspaces token and inserts custom value", () => {
    expect(calculateReplacement(makeToken({ token: "sta" }), makeSuggestion({ name: "status", insertValue: "status --short" }))).toEqual({
      backspaceCount: 3,
      insertText: "status --short",
    });
  });
  test("divergent text backspaces entire token", () => {
    expect(calculateReplacement(makeToken({ token: "comit", tokenLength: 5 }), makeSuggestion({ name: "commit" }))).toEqual({
      backspaceCount: 5,
      insertText: "commit ",
    });
  });
  test("unrelated text backspaces entire token", () => {
    expect(calculateReplacement(makeToken({ token: "xyz" }), makeSuggestion({ name: "status" }))).toEqual({ backspaceCount: 3, insertText: "status " });
  });
  test("path with insertValue backspaces token", () => {
    expect(
      calculateReplacement(makeToken({ token: "src/run", tokenLength: 7 }), makeSuggestion({ name: "runtime", insertValue: "src/runtime/", type: "folder" })),
    ).toEqual({ backspaceCount: 7, insertText: "src/runtime/" });
  });
  test("empty suggestion returns undefined", () => {
    expect(calculateReplacement(undefined, makeSuggestion({ name: "" }))).toBeUndefined();
  });
  test("wide-char prefix appends remainder", () => {
    expect(calculateReplacement(makeToken({ token: "你", tokenLength: 2 }), makeSuggestion({ name: "你好" }))).toEqual({
      backspaceCount: 0,
      insertText: "好 ",
    });
  });
  test("wide-char divergent uses display width for backspace", () => {
    expect(calculateReplacement(makeToken({ token: "你", tokenLength: 2 }), makeSuggestion({ name: "世界" }))).toEqual({
      backspaceCount: 2,
      insertText: "世界 ",
    });
  });
  test("option prefix appends remaining", () => {
    expect(calculateReplacement(makeToken({ token: "--ver", isOption: true }), makeSuggestion({ name: "--version" }))).toEqual({
      backspaceCount: 0,
      insertText: "sion ",
    });
  });
});

describe("applyReplacement", () => {
  test("append-only", () => {
    expect(applyReplacement({ backspaceCount: 0, insertText: "tus " })).toBe("tus ");
  });
  test("backspace + insert", () => {
    expect(applyReplacement({ backspaceCount: 3, insertText: "status --short" })).toBe("\u007F\u007F\u007Fstatus --short");
  });
});

// Tab as in a shell: what stands on the line after it
describe("sharedReplacement", () => {
  const afterTab = (shell: Shell, line: string, entries: Suggestion[]) => {
    const token = parseCommand(line, shell).at(-1);
    const action = sharedReplacement(token, entries, shell);
    return action == null ? undefined : line.slice(0, line.length - action.backspaceCount) + action.insertText;
  };
  const names = (...all: string[]) => all.map((name) => makeSuggestion({ name }));
  const files = (...all: [string, string][]) => all.map(([name, insertValue]) => makeSuggestion({ name, insertValue, type: "file" }));

  test.each([
    ["the shared start of subcommands", "git ch", names("checkout", "cherry", "cherry-pick"), "git che"],
    ["nothing more in common", "git che", names("checkout", "cherry"), undefined],
    ["a file in a folder", "cat src/s", files(["server.ts", "src/server.ts "], ["service.ts", "src/service.ts "]), "cat src/serv"],
    [
      "an open quote goes, the space is protected",
      "cat 'my",
      files(["my file one", "my\\ file\\ one "], ["my file two", "my\\ file\\ two "]),
      "cat my\\ file\\ ",
    ],
    ["not half of a protected character", "cat m", files(["my(a)", "my\\(a\\) "], ["my b", "my\\ b "]), "cat my"],
    ["letters in the other case", "cat read", files(["README.md", "README.md "], ["README.txt", "README.txt "]), "cat README."],
    ["entries that only look alike", "cat srv", files(["server.ts", "server.ts "], ["service.ts", "service.ts "]), undefined],
  ])("%s", (_what, line, entries, expected) => {
    expect(afterTab(Shell.Zsh, line, entries)).toBe(expected);
  });

  test("a quoted name in PowerShell keeps its quote open", () => {
    expect(afterTab(Shell.Pwsh, "cat my", files(["my file one", "'my file one' "], ["my file two", "'my file two' "]))).toBe("cat 'my file ");
  });
});
