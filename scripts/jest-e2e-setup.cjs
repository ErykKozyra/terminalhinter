// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.
/* eslint-disable @typescript-eslint/no-var-requires */

const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { makeTestHome } = require("./jest-global-setup.cjs");

// The end-to-end tests start build/index.js, so the build unpacks its own files too. Files unpacked from the source
// carry another version, and every session ended with "resources out of date".
module.exports = () => {
  makeTestHome();
  const root = path.join(__dirname, "..");
  execFileSync(process.execPath, [path.join(root, "build", "index.js"), "reinit"], { cwd: root, stdio: "ignore" });
};
