// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.
/* eslint-disable @typescript-eslint/no-var-requires */

const fs = require("node:fs");

// the home folder made by jest-global-setup.cjs
module.exports = () => {
  if (process.env.THINT_TEST_HOME) fs.rmSync(process.env.THINT_TEST_HOME, { recursive: true, force: true, maxRetries: 5 });
};
