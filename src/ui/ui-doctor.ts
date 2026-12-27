// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// `thint doctor`: checks what usually goes wrong and says how to fix each problem.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";
import toml from "toml";
import _Ajv from "ajv";

import { configPaths, configSchema } from "../utils/config.js";
import { allResourcesPath, initResourcesPath } from "../utils/constants.js";
import { planMigration } from "../utils/migrate.js";
import { availableUpdate, compareVersions, fetchLatestVersion, readUpdateState, updateChecksDisabled } from "../utils/update.js";
import { failureFile, lastFailure } from "../utils/failure.js";
import { getShellConfigName, getShellSourceCommand, insideSession, Shell } from "../utils/shell.js";
import { beginMark, blockShells, profileFile } from "../utils/startupBlock.js";
import { loadCustomSpecs } from "../runtime/customSpecs.js";
import { getVersion } from "../utils/version.js";

const Ajv = _Ajv as unknown as typeof _Ajv.default;

export type Check = { status: "ok" | "warn" | "fail"; text: string; hint?: string };

const tildify = (file: string) => (file.startsWith(os.homedir() + path.sep) ? "~" + file.slice(os.homedir().length) : file);

const onPath = (name: string): string | undefined => {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* not here */
    }
  }
};

// How many lines run before the startup lines; those load twice (once outside terminalhinter, once inside).
export const linesBeforeStartup = (profile: string, shell: Shell): number | undefined => {
  const lines = profile.split("\n");
  const sourceCommand = getShellSourceCommand(shell).trim();
  const at = lines.findIndex((l) => l.trim() === beginMark || (sourceCommand !== "" && l.includes(sourceCommand)) || /terminalhinter\/init\//.test(l));
  if (at === -1) return undefined;
  return lines.slice(0, at).filter((l) => l.trim() !== "" && !l.trim().startsWith("#")).length;
};

export const shellChecks = (shell: Shell, file: string | undefined, loginShell: boolean): Check[] => {
  if (file == null) return [];
  if (!fs.existsSync(file)) {
    return loginShell ? [{ status: "fail", text: `${tildify(file)} does not exist, so ${shell} never starts terminalhinter`, hint: "thint init" }] : [];
  }
  const profile = fs.readFileSync(file, "utf8");
  const checks: Check[] = [];
  if (/inshellisense\/init\//.test(profile)) {
    checks.push({ status: "warn", text: `${tildify(file)} still has a line of the old inshellisense install`, hint: "thint init (replaces it)" });
  }
  const before = linesBeforeStartup(profile, shell);
  if (before == null) {
    if (loginShell) checks.push({ status: "fail", text: `${tildify(file)} has no terminalhinter startup lines`, hint: "thint init" });
    return checks;
  }
  if (before > 0) {
    checks.push({
      status: "warn",
      text: `${before} line${before === 1 ? "" : "s"} of ${tildify(file)} run before terminalhinter, so they load twice and new tabs open slower`,
      hint: "thint init (moves the startup lines to the top)",
    });
  } else {
    checks.push({ status: "ok", text: `${shell}: startup lines are at the top of ${tildify(file)}` });
  }
  const configName = getShellConfigName(shell);
  if (configName != null && !fs.existsSync(path.join(initResourcesPath, shell, configName))) {
    checks.push({ status: "fail", text: `the ${shell} startup file is missing`, hint: "thint reinit" });
  }
  return checks;
};

export const configChecks = (files = configPaths): Check[] => {
  const checks: Check[] = [];
  const ajv = new Ajv();
  const present = files.filter((p) => fs.existsSync(p));
  if (present.length > 1) {
    const [unused, used] = present.map(tildify);
    checks.push({ status: "warn", text: `two settings files: ${used} counts, ${unused} does not`, hint: `move what you need to ${used} and delete the other` });
  }
  for (const file of present) {
    try {
      const parsed = toml.parse(fs.readFileSync(file, "utf8"));
      if (ajv.validate(configSchema, parsed)) checks.push({ status: "ok", text: `settings in ${tildify(file)} are valid` });
      else checks.push({ status: "fail", text: `${tildify(file)}: ${ajv.errorsText()}`, hint: "thint config list, then thint config set <key> <value>" });
    } catch (e) {
      const err = e as { line?: number; message: string };
      checks.push({
        status: "fail",
        text: `${tildify(file)} is not valid TOML (line ${err.line}: ${err.message})`,
        hint: "top-level keys go before any [section]",
      });
    }
  }
  return checks;
};

const legacyChecks = (): Check[] => {
  const home = os.homedir();
  const leftovers = [path.join(home, ".inshellisenserc"), path.join(home, ".local", "share", "inshellisense"), path.join(home, ".local", "bin", "is")].filter(
    (p) => fs.existsSync(p),
  );
  if (leftovers.length === 0) return [];
  return [
    {
      status: "warn",
      text: `leftovers of the old inshellisense install: ${leftovers.map(tildify).join(", ")}`,
      hint: `rm -rf ${leftovers.map(tildify).join(" ")}`,
    },
  ];
};

export const collectChecks = (): Check[] => {
  const checks: Check[] = [];
  const found = onPath("thint");
  checks.push(
    found
      ? { status: "ok", text: `thint ${getVersion()} at ${tildify(found)}` }
      : { status: "warn", text: "thint is not on your PATH", hint: 'export PATH="$HOME/.local/bin:$PATH" (thint init adds it)' },
  );
  checks.push(
    insideSession()
      ? { status: "ok", text: "this shell runs inside terminalhinter" }
      : { status: "warn", text: "this shell does not run inside terminalhinter", hint: "open a new terminal tab; if it stays like this, run thint init" },
  );
  const login = path.basename(process.env.SHELL ?? "");
  for (const shell of blockShells) checks.push(...shellChecks(shell, profileFile(shell), shell === login));
  checks.push(...configChecks());
  for (const e of loadCustomSpecs().errors) checks.push({ status: "warn", text: `${tildify(e.file)} is skipped: ${e.message}`, hint: "thint specs check" });
  checks.push(...legacyChecks(), ...failureChecks());
  return checks;
};

export const failureChecks = (failure = lastFailure()): Check[] =>
  failure == null
    ? []
    : [
        {
          status: "warn",
          text: `an error took the list away in a tab (${failure.at.toLocaleString()}): ${failure.message}`,
          hint: `open a new tab; ${tildify(failureFile)} has the details for https://github.com/ErykKozyra/terminalhinter/issues`,
        },
      ];

// the startup link is a hard link to the binary; after an update by hand it still holds the old one
export const launcherChecks = (binFolder = path.join(allResourcesPath, "bin"), binary = process.execPath): Check[] => {
  const name = path.basename(binary);
  if (name !== "thint" && !name.startsWith("terminalhinter")) return [];
  const stale = ["zsh", "bash"].filter((shell) => {
    try {
      const link = fs.statSync(path.join(binFolder, shell));
      const real = fs.statSync(binary);
      return link.ino !== real.ino || link.dev !== real.dev;
    } catch {
      return false;
    }
  });
  if (stale.length === 0) return [];
  return [{ status: "warn", text: "new tabs still start the previous thint; the next new tab fixes that by itself", hint: "thint reinit" }];
};

export const updateCheck = (latest: string | undefined, current = getVersion()): Check[] => {
  if (latest == null) return [];
  if (compareVersions(latest, current) > 0) return [{ status: "warn", text: `terminalhinter ${latest} is out, you have ${current}`, hint: "thint update" }];
  return [{ status: "ok", text: "this is the latest version" }];
};

// read without loadConfig, which would print the problems of a broken file a second time
const updateCheckEnabled = (): boolean => {
  let enabled = true;
  for (const file of configPaths) {
    try {
      const parsed = toml.parse(fs.readFileSync(file, "utf8")) as { updateCheck?: unknown };
      if (typeof parsed.updateCheck === "boolean") enabled = parsed.updateCheck;
    } catch {
      /* missing or broken, the checks above say so */
    }
  }
  return enabled;
};

export const render = async () => {
  const checks = collectChecks();
  checks.push(...launcherChecks());
  // Kiro CLI, Amazon Q or Fig still starting next to terminalhinter draw their own popup and slow the shell down
  const leftovers = planMigration();
  if (leftovers.length > 0)
    checks.push({
      status: "warn",
      text: `startup lines of Kiro CLI, Amazon Q or Fig in ${leftovers.map((c) => path.basename(c.file)).join(", ")}`,
      hint: "thint migrate",
    });
  if (!updateChecksDisabled(updateCheckEnabled())) checks.push(...updateCheck((await fetchLatestVersion()) ?? availableUpdate(readUpdateState())));
  for (const check of checks) {
    const mark = check.status === "ok" ? chalk.green("✓") : check.status === "warn" ? chalk.yellow("!") : chalk.red("✗");
    process.stdout.write(`${mark} ${check.text}\n`);
    if (check.hint) process.stdout.write(`  ${chalk.dim("fix:")} ${chalk.cyan(check.hint)}\n`);
  }
  process.exit(checks.filter((c) => c.status === "fail").length);
};
