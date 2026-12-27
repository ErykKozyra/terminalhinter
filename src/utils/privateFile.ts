// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

import fs from "node:fs";

// What you typed and what your aliases hold is for you only, as the history of the shell is: files open to their owner
// alone. The mode of a write counts only for a new file, so one made by an older version gets it too.
const ownerOnly = 0o600;

const closeToOthers = (file: string): void => {
  try {
    if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, ownerOnly);
  } catch {
    // not there yet, or somebody else's file
  }
};

export const writePrivateFile = (file: string, text: string): void => {
  closeToOthers(file);
  fs.writeFileSync(file, text, { mode: ownerOnly });
};

export const appendPrivateFile = (file: string, text: string): void => {
  closeToOthers(file);
  fs.appendFileSync(file, text, { mode: ownerOnly });
};
