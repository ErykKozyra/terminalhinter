// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// Folder jumps for `cd`: your bookmarks and the folders you visit most, from anywhere on disk, offered after the
// folders of the current directory. `cd tur` from your home folder finds ~/Work/clones/turbo-cloned.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsAsync from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Suggestion } from "./model.js";
import { topValues } from "./history.js";
import { isSubsequence, SuggestionIcons } from "./suggestion.js";
import { escapePath } from "./utils.js";
import { allResourcesPath } from "../utils/constants.js";
import { getConfig } from "../utils/config.js";
import { addPathSeparator, Shell } from "../utils/shell.js";
import { commandEnv } from "../utils/shellEnv.js";

export type Bookmark = { name: string; path: string };

export const jumpCommands = new Set(["cd", "pushd"]);
const maxJumps = 5;

const bookmarksPath = () => process.env.THINT_BOOKMARKS_FILE ?? path.join(allResourcesPath, "bookmarks.json");

export const readBookmarks = (): Bookmark[] => {
  try {
    const parsed = JSON.parse(fs.readFileSync(bookmarksPath(), "utf8")) as Bookmark[];
    return Array.isArray(parsed) ? parsed.filter((b) => typeof b?.name === "string" && typeof b?.path === "string") : [];
  } catch {
    return [];
  }
};

export const writeBookmarks = async (bookmarks: Bookmark[]): Promise<void> => {
  await fsAsync.mkdir(path.dirname(bookmarksPath()), { recursive: true });
  await fsAsync.writeFile(bookmarksPath(), JSON.stringify(bookmarks, null, 2) + "\n");
};

// ~/Work/clones/turbo-cloned instead of /Users/eryk/Work/clones/turbo-cloned
export const tildify = (dir: string): string => {
  const home = os.homedir();
  return dir === home ? "~" : dir.startsWith(home + path.sep) ? "~" + dir.slice(home.length) : dir;
};

const matches = (candidate: string, query: string): boolean => {
  if (query.length === 0) return true;
  const lower = candidate.toLowerCase();
  return (
    lower.startsWith(query) ||
    lower.includes(query) ||
    (getConfig().fuzzyMatching && query.length >= 2 && lower.startsWith(query[0]) && isSubsequence(lower, query))
  );
};

const toSuggestion = (dir: string, description: string, priority: number, shell: Shell): Suggestion => {
  const shown = tildify(dir);
  // cmd knows no ~, and Git Bash reads a backslash as an escape
  const typed = shell === Shell.Cmd ? dir : process.platform === "win32" && shell === Shell.Bash ? shown.replaceAll("\\", "/") : shown;
  return {
    name: `${shown}/`,
    allNames: [`${shown}/`],
    insertValue: escapePath(addPathSeparator(typed, shell), shell),
    description,
    icon: SuggestionIcons.Special,
    priority,
  };
};

// `partial` is the word being typed after `cd` (empty right after the space); paths with a slash are left to the
// normal folder suggestions.
// The folders zoxide (or z) knows, best first. Read at most every ten seconds; an empty list when neither is there.
let zoxideCache: { at: number; dirs: string[] } | undefined;
let zoxideSource = "zoxide";
export const zoxideFolders = (now = Date.now()): string[] => {
  if (zoxideCache != null && now - zoxideCache.at < 10_000) return zoxideCache.dirs;
  let dirs: string[] = [];
  zoxideSource = "zoxide";
  if (process.env.THINT_NO_ZOXIDE !== "1") {
    try {
      const out = execFileSync("zoxide", ["query", "--list", "--score"], {
        timeout: 800,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        // the PATH of the shell: zoxide can be added to it further down in the startup file
        env: commandEnv(),
      });
      dirs = out
        .split("\n")
        .map((l) => l.trim().match(/^[\d.]+\s+(.+)$/)?.[1])
        .filter((d): d is string => d != null);
    } catch {
      // z keeps "path|rank|time" lines in ~/.z
      zoxideSource = "z";
      try {
        dirs = fs
          .readFileSync(commandEnv()._Z_DATA ?? path.join(os.homedir(), ".z"), "utf8")
          .split("\n")
          .map((l) => l.split("|"))
          .filter((p) => p.length >= 3)
          .sort((a, b) => Number(b[1]) - Number(a[1]))
          .map((p) => p[0]);
      } catch {
        dirs = [];
      }
    }
  }
  zoxideCache = { at: now, dirs };
  return dirs;
};

export const jumpSuggestions = (partial: string, cwd: string, alreadyShown: Suggestion[], shell: Shell): Suggestion[] => {
  if (partial.includes("/") || partial.startsWith(".") || partial.startsWith("~")) return [];
  const query = partial.toLowerCase();
  const seen = new Set<string>([path.resolve(cwd)]);
  // folders already listed from the current directory stay where they are
  for (const s of alreadyShown) seen.add(path.resolve(cwd, s.name.replace(/\/+$/, "")));

  const out: Suggestion[] = [];
  for (const bookmark of readBookmarks()) {
    const dir = path.resolve(bookmark.path.replace(/^~(?=$|\/)/, os.homedir()));
    if (seen.has(dir) || !(matches(bookmark.name, query) || matches(path.basename(dir), query))) continue;
    seen.add(dir);
    out.push(toSuggestion(dir, `bookmark "${bookmark.name}"`, 70, shell));
  }
  for (const { value } of topValues("cd", 50).concat(topValues("pushd", 20))) {
    if (out.length >= maxJumps) break;
    if (!path.isAbsolute(value) || seen.has(value) || !matches(path.basename(value), query)) continue;
    try {
      if (!fs.statSync(value).isDirectory()) continue;
    } catch {
      continue;
    }
    seen.add(value);
    out.push(toSuggestion(value, "frequent folder", 65, shell));
  }
  // folders from zoxide or z, when you use one of them
  for (const dir of zoxideFolders()) {
    if (out.length >= maxJumps) break;
    if (seen.has(dir) || !matches(path.basename(dir), query)) continue;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    seen.add(dir);
    out.push(toSuggestion(dir, `from ${zoxideSource}`, 60, shell));
  }
  return out.slice(0, maxJumps);
};
