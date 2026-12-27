// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// The list has to stay with a line that goes on after its options and arguments.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { recordCommand, resetHistory } from "../../runtime/history.js";
import { parseCommand } from "../../runtime/parser.js";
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
