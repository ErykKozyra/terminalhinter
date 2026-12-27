// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// The files git add and its relatives offer come from git, the way git writes them. In the list they have the names
// people know them by, and what goes on the line is a path that the shell and git find.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { clearTransientSuggestionState, getSuggestions } from "../../runtime/runtime.js";
import { calculateReplacement } from "../../runtime/replacement.js";
import { unpackResources } from "../../utils/node.js";
import { Shell } from "../../utils/shell.js";

let root: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "ignore" });
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};

beforeAll(async () => {
  await unpackResources();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "thint-git-files-"));
  git("init", "-q", "-b", "main");
  for (const file of ["docs/readme.md", "notes.txt", "src/a.ts", "src/deep/one.ts"]) write(file, "1\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  git("branch", "only-here");
});
beforeEach(() => {
  git("reset", "-q", "--hard");
  git("clean", "-q", "-fd");
  clearTransientSuggestionState();
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const entries = async (line: string, shell = Shell.Zsh) => {
  const blob = await getSuggestions(line, root, shell);
  return (blob?.suggestions ?? []).map((s) => ({ ...s, typed: calculateReplacement(blob?.activeToken, s, shell)?.insertText.trimEnd() }));
};
const names = async (line: string) => (await entries(line)).map((s) => s.name);
const typed = async (line: string, shell = Shell.Zsh) => Object.fromEntries((await entries(line, shell)).map((s) => [s.name, s.typed]));

test("the only changed file stands before the folders", async () => {
  write("src/a.ts", "2\n");
  expect((await names("git add "))[0]).toBe("src/a.ts");
});

test("a new folder is there once", async () => {
  write("new/file.ts", "1\n");
  expect((await names("git add n")).filter((name) => name.startsWith("new"))).toHaveLength(1);
});

test("a renamed file has its new name", async () => {
  git("mv", "notes.txt", "letters.txt");
  const file = (await entries("git add l")).find((s) => s.name === "letters.txt");
  expect(file?.description).toContain("was notes.txt");
});

test("the branches are those of the folder you are in", async () => {
  expect(await names("git branch -d ")).toEqual(expect.arrayContaining(["main", "only-here"]));
});

const unixTest = process.platform === "win32" ? test.skip : test;
unixTest("a worktree next to a folder you came to through a link has its short path", async () => {
  const link = `${root}-link`;
  const tree = `${path.basename(root)}-tree`;
  fs.symlinkSync(root, link);
  git("worktree", "add", "-q", `../${tree}`, "only-here");
  try {
    const blob = await getSuggestions("git worktree remove ", link, Shell.Zsh);
    expect(blob?.suggestions.map((s) => s.name)).toContain(`../${tree}`);
  } finally {
    git("worktree", "remove", "--force", `../${tree}`);
    fs.unlinkSync(link);
  }
});

test.each([
  ["git tag v1.0", true],
  ["git tag -a v1.0", true],
  ["git tag -d v1.0", false],
  ["git checkout v1.0", false],
])("%s next to v1.0.1 is a new name: %s", async (line, expected) => {
  git("tag", "-f", "v1.0.1");
  const blob = await getSuggestions(line, root, Shell.Zsh);
  expect(blob?.suggestions.map((s) => s.name)).toContain("v1.0.1");
  expect(blob?.runsAsTyped === true).toBe(expected);
});

(process.platform === "win32" ? describe.skip : describe)("behind a folder", () => {
  beforeEach(() => {
    write("notes.txt", "2\n");
    write("src/a.ts", "2\n");
    write("src/deep/one.ts", "2\n");
    write("src/it's new.ts", "1\n");
    write("src/new/two.ts", "1\n");
    write("src/za\u017c\u00f3\u0142\u0107.ts", "1\n");
  });

  test("there are the changed files in it", async () => {
    const found = await typed("git add src/");
    expect(found).toEqual({
      "a.ts": "src/a.ts",
      deep: "src/deep/",
      "deep/one.ts": "src/deep/one.ts",
      "it's new.ts": "src/it\\'s\\ new.ts",
      new: "src/new/",
      "za\u017c\u00f3\u0142\u0107.ts": "src/za\u017c\u00f3\u0142\u0107.ts",
    });
    expect((await typed("git restore src/", Shell.Pwsh))["it's new.ts"]).toBe("'src/it''s new.ts'");
  });

  test("the first letters pick from them", async () => {
    expect(await typed("git add src/a")).toEqual({ "a.ts": "src/a.ts" });
    expect(await typed("git add ./src/za")).toEqual({ "za\u017c\u00f3\u0142\u0107.ts": "./src/za\u017c\u00f3\u0142\u0107.ts" });
    expect((await typed("git diff src/deep/o"))["one.ts"]).toBe("src/deep/one.ts");
  });
});
