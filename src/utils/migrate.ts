// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// Moving over from Kiro CLI, Amazon Q or Fig: their startup lines are taken out of your shell files (with a backup),
// so they stop drawing their own popup or slowing the shell down next to terminalhinter.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const products = "Kiro CLI|Kiro|Amazon Q|Q|CodeWhisperer|Fig";

// a comment like "# Kiro CLI pre block. Keep at the top of this file." and the line after it that loads their script
const blockComment = new RegExp(`^\\s*#\\s*(${products})\\s+(pre|post)\\s+block\\b.*$`, "i");
// (.config/shell/aliases.sh is yours: "fig/shell" counts only as a folder called fig or .fig)
const theirScript =
  /((?<![\w-])(kiro-cli|amazon-q|codewhisperer)(?![\w-])|\/\.fig\/|[/.]fig\/shell)[^\n]*(zshrc|bashrc|bash_profile|zprofile|profile|config\.fish|\.zsh|\.bash|\.fish|\.sh\b)/i;
// the first Fig versions wrapped their lines in #### FIG ENV VARIABLES #### ... #### END FIG ENV VARIABLES ####
const oldFigStart = /^\s*####\s*FIG ENV VARIABLES\s*####\s*$/i;
const oldFigEnd = /^\s*####\s*END FIG ENV VARIABLES\s*####\s*$/i;
const theirInit = /^\s*(eval\s+"\$\((kiro-cli|q|fig|cw)\s+init\b[^)]*\)"|(kiro-cli|q|fig)\s+init\s+\S+\s+(pre|post)\s*\|\s*source)\s*;?\s*(#.*)?$/;

// A line that does nothing but load a file: `source x`, `. x`, also with a test in front ([ -s x ] && source x). One that
// does something else besides is yours, whatever it mentions.
const word = `(?:"[^"]*"|'[^']*'|\\\\.|[^\\s;&|"'#\\\\])+`;
const loadsFile = new RegExp(
  `^\\s*(?:(?:\\[\\[?\\s.*?\\s\\]\\]?|test\\s[^;&|]+)\\s*(?:&&|;\\s*and\\b)\\s*)?(?:builtin\\s+)?(?:source|\\.)\\s+(${word})\\s*(?:\\|\\|\\s*(?:true|:)\\s*)?(?:#.*)?$`,
);
const isTheirs = (line: string): boolean => theirInit.test(line) || theirScript.test(line.match(loadsFile)?.[1] ?? "");
const isNothing = (line: string): boolean => /^\s*(#.*)?$/.test(line);

// if [ -f ~/.fig/shell/pre.sh ]; then / source ~/.fig/shell/pre.sh / fi: where the block that starts on this line ends,
// when all it does is load their files. Without its middle, an `if` is an error that stops the whole file.
const endOfTheirBlock = (lines: string[], start: number): number | undefined => {
  const oneLine = lines[start].match(/^\s*if\s.*?;\s*then\s+(.*?);\s*fi\s*$/)?.[1];
  if (oneLine != null) return isTheirs(oneLine) ? start : undefined;
  if (!/^\s*if\s/.test(lines[start])) return;
  let at = start + 1;
  if (/^\s*then\s*$/.test(lines[at] ?? "")) at++;
  let found = false;
  for (; at < lines.length; at++) {
    if (/^\s*(fi|end)\s*(#.*)?$/.test(lines[at])) return found ? at : undefined;
    if (isTheirs(lines[at])) found = true;
    else if (!isNothing(lines[at])) return;
  }
  return;
};
// the only thing in the branch of an `if` that has other branches
const leavesHole = (lines: string[], at: number): boolean =>
  /(\bthen|\belse|\bdo|\{|&&|\|\||\\)\s*$/.test(lines.slice(0, at).findLast((l) => !isNothing(l)) ?? "") &&
  /^\s*(fi|else|elif|done|\}|end)\b/.test(lines.slice(at + 1).find((l) => !isNothing(l)) ?? "");

export type Change = { file: string; removed: string[]; backup?: string };

export const shellFiles = (home = os.homedir()): string[] => {
  const zdot = process.env.ZDOTDIR ?? home;
  return [
    path.join(zdot, ".zshrc"),
    path.join(zdot, ".zprofile"),
    path.join(zdot, ".zshenv"),
    path.join(zdot, ".zlogin"),
    path.join(home, ".bashrc"),
    path.join(home, ".bash_profile"),
    path.join(home, ".profile"),
    path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "fish", "config.fish"),
  ];
};

// the text without their lines, and the lines that were taken out
export const withoutTheirLines = (text: string): { text: string; removed: string[] } => {
  const raw = text.split("\n");
  // a file saved on Windows ends its lines in \r: they are matched without it, and kept with it
  const lines = raw.map((l) => l.replace(/\r$/, ""));
  const kept: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (blockComment.test(line)) {
      removed.push(line);
      // right below their own comment comes the line that loads their script, however it is written
      if (theirScript.test(lines[i + 1] ?? "") && !/^\s*(if|export|alias)\b/.test(lines[i + 1])) removed.push(lines[++i]);
      continue;
    }
    const oldFig = oldFigStart.test(line) ? lines.findIndex((l, j) => j > i && oldFigEnd.test(l)) : -1;
    const end = oldFig !== -1 ? oldFig : isTheirs(line) && !leavesHole(lines, i) ? i : endOfTheirBlock(lines, i);
    if (end == null) {
      kept.push(raw[i]);
      continue;
    }
    removed.push(...lines.slice(i, end + 1));
    i = end;
  }
  // no run of empty lines where a block was
  return { text: kept.join("\n").replace(/(\r?\n){3,}/g, (run) => (run.includes("\r") ? "\r\n\r\n" : "\n\n")), removed };
};

export const planMigration = (files = shellFiles()): Change[] =>
  files.flatMap((file) => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const { removed } = withoutTheirLines(text);
    return removed.length > 0 ? [{ file, removed }] : [];
  });

export const applyMigration = (changes: Change[]): Change[] =>
  changes.map((change) => {
    const text = fs.readFileSync(change.file, "utf8");
    // one copy per run, so a second migration never points to the copy of the first
    let backup = `${change.file}.before-thint-migrate`;
    for (let n = 2; fs.existsSync(backup); n++) backup = `${change.file}.before-thint-migrate.${n}`;
    fs.writeFileSync(backup, text);
    fs.writeFileSync(change.file, withoutTheirLines(text).text);
    return { ...change, backup };
  });

// the apps themselves, so the summary can say how to remove them; terminalhinter never deletes them
export const installedApps = (home = os.homedir()): string[] =>
  [
    "/Applications/Kiro CLI.app",
    "/Applications/Amazon Q.app",
    "/Applications/Fig.app",
    "/Applications/CodeWhisperer.app",
    path.join(home, ".local", "bin", "kiro-cli"),
    path.join(home, ".local", "bin", "q"),
    path.join(home, ".fig"),
  ].filter((p) => fs.existsSync(p));

// Fig keeps the specs you wrote in ~/.fig/autocomplete/build; terminalhinter can load them as they are
export const figSpecFolders = (home = os.homedir()): string[] =>
  [path.join(home, ".fig", "autocomplete", "build")].filter((p) => fs.existsSync(path.join(p, "index.js")));
