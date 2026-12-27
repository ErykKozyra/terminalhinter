// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.
/* eslint-disable @typescript-eslint/no-var-requires */

// The specs and shell files are unpacked into the home folder once, before the test files start in parallel. Each
// file unpacking them for itself rewrote files another one was reading at that moment.
//
// They run in a home folder of their own. In the real one they left files marked with the version of the source tree,
// and the terminalhinter installed on this computer unpacked all of its files again.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const makeTestHome = () => {
  if (process.platform === "win32") return;
  // the names of the formulas, or brew would download them for the new home
  process.env.HOMEBREW_CACHE ??= path.join(os.homedir(), "Library", "Caches", "Homebrew");
  process.env.HOME = process.env.THINT_TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "thint-tests-"));
  delete process.env.XDG_DATA_HOME;
  delete process.env.XDG_CONFIG_HOME;
};

module.exports = () => {
  makeTestHome();
  // node runs tsx's own entry directly: no shell in between, so Windows cmd cannot mangle the quotes
  const tsx = path.join(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs");
  execFileSync(process.execPath, [tsx, "--eval", "import('./src/utils/node.ts').then((m) => m.unpackResources())"], {
    cwd: path.join(__dirname, ".."),
    stdio: "inherit",
  });
  process.env.THINT_RESOURCES_UNPACKED = "1";
};

module.exports.makeTestHome = makeTestHome;
