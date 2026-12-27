// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// The list has to stay with a line that goes on after its options and arguments.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { recordCommand, resetHistory } from "../../runtime/history.js";
import { parseCommand } from "../../runtime/parser.js";
import { applyReplacement, calculateReplacement } from "../../runtime/replacement.js";
import { getSuggestions } from "../../runtime/runtime.js";
import { unpackResources } from "../../utils/node.js";
import { Shell } from "../../utils/shell.js";

let root: string;
beforeAll(async () => {
  await unpackResources();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "thint-options-"));
  process.env.THINT_HISTORY_FILE = path.join(root, "history.jsonl");
  resetHistory();
  fs.mkdirSync(path.join(root, "build"));
  fs.writeFileSync(path.join(root, "notes.txt"), "");
  fs.writeFileSync(path.join(root, "backup.tar.gz"), "");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", scripts: { lint: "eslint .", build: "tsc", dev: "vite" } }));
});
afterAll(() => {
  delete process.env.THINT_HISTORY_FILE;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const names = async (line: string) => (await getSuggestions(line, root, Shell.Zsh))?.suggestions.map((s) => s.name) ?? [];

const goesOn: [string, string][] = [
  ["ls -la ", "build"],
  ["ls -lah ", "notes.txt"],
  ["ls -la bu", "build"],
  ["rm -rf ", "build"],
  ["cp -rv bu", "build"],
  ["tar -xzf ", "backup.tar.gz"],
  ["tar -tvf ba", "backup.tar.gz"],
  ["tar xzf ba", "backup.tar.gz"],
  ["tar -x -f ba", "backup.tar.gz"],
  ["tar -czf new.tar.gz bu", "build"],
  ["cmake --build bu", "build"],
  ["pnpm -r li", "lint"],
  ["pnpm -r --filter web li", "lint"],
  ["cat --nobody-knows-this no", "notes.txt"],
  ["git --nobody-knows-this sta", "status"],
];
test.each(goesOn)("%s offers %s", async (line, expected) => {
  expect(await names(line)).toContain(expected);
});

const optionsAtTheEnd: [string, string][] = [
  ["git push origin main --for", "--force"],
  ["git push origin main --set", "--set-upstream"],
  ["git checkout main --", "--force"],
];
test.each(optionsAtTheEnd)("%s offers %s", async (line, expected) => {
  expect(await names(line)).toContain(expected);
});

test("with every argument given, a new word gets no list", async () => {
  expect(await names("git push origin main ")).not.toContain("--force");
});

test("an option that takes a value can be used again, a switch cannot", async () => {
  expect(await names("docker run -e A=1 --en")).toContain("--env");
  expect(await names("curl -H 'a: b' --head")).toContain("--header");
  expect(await names("git commit --amend --am")).not.toContain("--amend");
});

test("until it is typed again it waits behind the others", async () => {
  const options = (await names("docker run -e A=1 -")).filter((name) => name.startsWith("-"));
  expect(options.length).toBeGreaterThan(10);
  expect(options.indexOf("-e")).toBe(options.length - 1);
});

test("a script counts as used although a folder has its name", async () => {
  for (let i = 0; i < 3; i++) recordCommand(parseCommand("npm run build ", Shell.Zsh), root);
  expect((await names("npm run "))[0]).toBe("build");
  resetHistory();
});

const othersOptions = ["python3 main.py -", "docker run -it node node -", "ssh server ls -"];
test.each(othersOptions)("%s offers nothing: the options are those of the other program", async (line) => {
  expect(await names(line)).toEqual([]);
});

test("before the other program there are options", async () => {
  expect(await names("docker run --r")).toContain("--rm");
  expect(await names("ssh -")).toContain("-p");
  // of a program the list knows it has the options too
  expect(await names("docker exec web ls -")).toContain("-l");
});

test("after -- come files, and no options", async () => {
  expect(await names("git checkout -- no")).toContain("notes.txt");
  expect(await names("rm -- -")).toEqual([]);
});

test("a spec with a hole among the names of an option does not break the list", async () => {
  expect(await names("next dev --")).toContain("--hostname");
});

test("a value goes behind the = when the option takes it only that way", async () => {
  const blob = await getSuggestions("ls --color ", root, Shell.Zsh);
  const always = blob?.suggestions.find((s) => s.name === "always");
  if (process.platform === "darwin") expect(always).toBeDefined();
  if (always != null) expect(applyReplacement(calculateReplacement(blob?.activeToken, always, Shell.Zsh)!)).toBe("\u007F=always ");
});

// next to build/ and notes.txt
const runsAsTyped: [string, boolean][] = [
  ["mkdir bu", true],
  ["mkdir -p bu", true],
  ["touch bu", true],
  ["git --nobody-knows-this sta", true],
  ["cat no", false],
  ["cd bu", false],
  ["rm no", false],
];
test.each(runsAsTyped)("%s is a word of its own: %s", async (line, expected) => {
  expect((await getSuggestions(line, root, Shell.Zsh))?.runsAsTyped === true).toBe(expected);
});
