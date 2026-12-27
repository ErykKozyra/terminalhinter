// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { failureChecks } from "../../ui/ui-doctor.js";
import { lastFailure, recordFailure } from "../../utils/failure.js";
import { appendPrivateFile, writePrivateFile } from "../../utils/privateFile.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thint-private-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const unixTest = process.platform === "win32" ? test.skip : test;
const others = (file: string) => fs.statSync(file).mode & 0o077;

unixTest.each([
  ["written", writePrivateFile],
  ["added to", appendPrivateFile],
])("a file %s is closed to others, one from an older version too", (_name, write) => {
  const fresh = path.join(dir, `${write.name}-new`);
  write(fresh, "a");
  expect(others(fresh)).toBe(0);
  const old = path.join(dir, `${write.name}-old`);
  fs.writeFileSync(old, "before\n", { mode: 0o644 });
  fs.chmodSync(old, 0o644);
  write(old, "after\n");
  expect(others(old)).toBe(0);
  expect(fs.readFileSync(old, "utf8")).toContain("after");
});

describe("an error that took the list away", () => {
  test("is written down and thint doctor shows it", () => {
    const file = path.join(dir, "log", "last-failure.txt");
    expect(failureChecks(lastFailure(file))).toEqual([]);
    recordFailure(new TypeError("cannot read x of undefined"), file);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^terminalhinter .+\nTypeError: cannot read x of undefined\n\s+at /);
    const [check] = failureChecks(lastFailure(file));
    expect(check.status).toBe("warn");
    expect(check.text).toContain("TypeError: cannot read x of undefined");
  });
  test("is forgotten after a week", () => {
    const file = path.join(dir, "old-failure.txt");
    recordFailure("something", file);
    fs.utimesSync(file, new Date(), new Date(Date.now() - 8 * 24 * 60 * 60 * 1000));
    expect(lastFailure(file)).toBeUndefined();
  });
});
