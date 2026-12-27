// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

import fs from "node:fs";
import path from "node:path";

import { loggingResourcesPath } from "./constants.js";
import log from "./log.js";
import { getVersion } from "./version.js";

// The last error that took the list away in a tab, for `thint doctor` and for a bug report. It stays on this computer.
export const failureFile = path.join(loggingResourcesPath, "last-failure.txt");

export const recordFailure = (error: unknown, file = failureFile): void => {
  const text = error instanceof Error ? error.stack ?? error.message : String(error);
  log.debug({ msg: "the list is off in this tab", error: text });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `terminalhinter ${getVersion()}, ${process.platform} ${process.arch}, ${new Date().toISOString()}\n${text}\n`, { mode: 0o600 });
  } catch {
    // no place to write it down
  }
};

// what happened, when it did not happen long ago
export const lastFailure = (file = failureFile, maxAge = 7 * 24 * 60 * 60 * 1000): { at: Date; message: string } | undefined => {
  try {
    const at = fs.statSync(file).mtime;
    if (Date.now() - at.getTime() > maxAge) return;
    return { at, message: fs.readFileSync(file, "utf8").split("\n")[1] ?? "" };
  } catch {
    return;
  }
};
