// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// Your own command templates with fields to fill, in ~/.config/terminalhinter/snippets.yaml:
//
//   - name: release
//     description: Tag a version and push it
//     command: git tag v{{version}} && git push origin v{{version}}
//
// Typing the start of the name offers the snippet; accepting it asks for each field in the list ({{port:3000}} has
// 3000 as its default) and then puts the finished command on the line, without running it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { Shell } from "../../utils/shell.js";

export type Snippet = { name: string; command: string; description?: string };
export type Field = { name: string; default?: string };

const xdgConfigHome = process.env.XDG_CONFIG_HOME;
export const snippetsFile = () =>
  process.env.THINT_SNIPPETS_FILE ?? path.join(xdgConfigHome ?? path.join(os.homedir(), ".config"), "terminalhinter", "snippets.yaml");

let cache: { key: string; snippets: Snippet[]; error?: string } | undefined;

export const loadSnippets = (): { snippets: Snippet[]; error?: string } => {
  const file = snippetsFile();
  let key: string;
  try {
    const stat = fs.statSync(file);
    // the file, its time and its size: an edit within the same millisecond still counts
    key = `${file}\u0000${stat.mtimeMs}\u0000${stat.size}`;
  } catch {
    return { snippets: [] };
  }
  if (cache?.key === key) return { snippets: cache.snippets, error: cache.error };
  try {
    const doc = YAML.parse(fs.readFileSync(file, "utf8")) as unknown;
    const list = Array.isArray(doc) ? doc : Array.isArray((doc as { snippets?: unknown })?.snippets) ? (doc as { snippets: unknown[] }).snippets : [];
    const snippets = list
      .filter((s): s is Snippet => s != null && typeof (s as Snippet).name === "string" && typeof (s as Snippet).command === "string")
      .map((s) => ({ name: s.name.trim(), command: s.command.trim(), description: typeof s.description === "string" ? s.description : undefined }));
    cache = { key, snippets };
  } catch (e) {
    cache = { key, snippets: [], error: (e as Error).message };
  }
  return cache.error == null ? { snippets: cache.snippets } : { snippets: cache.snippets, error: cache.error };
};

const fieldPattern = /\{\{\s*([A-Za-z_][\w-]*)\s*(?::([^}]*))?\}\}/g;

// each field once, in the order it first appears; a field used twice takes its default from wherever it is given
export const snippetFields = (command: string): Field[] => {
  const seen = new Map<string, Field>();
  for (const m of command.matchAll(fieldPattern)) {
    const given = m[2]?.trim() || undefined;
    const known = seen.get(m[1]);
    if (known == null) seen.set(m[1], { name: m[1], default: given });
    else known.default ??= given;
  }
  return [...seen.values()];
};

// the quote that is still open at the end of the text
const openQuote = (text: string, escapeChar: string): string | undefined => {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === escapeChar && quote !== "'") i++;
    else if (quote != null) quote = text[i] === quote ? undefined : quote;
    else if (text[i] === '"' || text[i] === "'") quote = text[i];
  }
  return quote;
};

// What you typed into a field is text, not a piece of the command: with spaces or characters of the shell in it, it
// gets single quotes, and inside quotes of the snippet the characters that would end them or run something are escaped.
const quoteValue = (value: string, quote: string | undefined, powershell: boolean): string => {
  const apostrophe = powershell ? "''" : "'\\''";
  if (quote === "'") return value.replaceAll("'", apostrophe);
  if (quote === '"') return powershell ? value.replace(/["$`]/g, "`$&") : value.replace(/["$`\\]/g, "\\$&");
  return value === "" || /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replaceAll("'", apostrophe)}'`;
};

export const fillSnippet = (command: string, values: Record<string, string>, shell: Shell = Shell.Bash): string => {
  const powershell = shell === Shell.Pwsh || shell === Shell.Powershell;
  const defaults = new Map(snippetFields(command).map((f) => [f.name, f.default]));
  let out = "";
  let last = 0;
  for (const m of command.matchAll(fieldPattern)) {
    out += command.slice(last, m.index);
    const quote = openQuote(command.slice(0, m.index), powershell ? "`" : "\\");
    const typed = values[m[1]];
    const value = typed || m[2]?.trim() || defaults.get(m[1]) || "";
    // a default inside quotes was written for that place, by the author of the snippet
    const own = !typed || typed === m[2]?.trim() || typed === defaults.get(m[1]);
    out += quote != null && own ? value : quoteValue(value, quote, powershell);
    last = (m.index ?? 0) + m[0].length;
  }
  return out + command.slice(last);
};

// how the snippet reads in the list: fields shown as <name>
export const previewSnippet = (command: string): string => command.replace(fieldPattern, (_, name: string) => `<${name}>`);

export const exampleSnippets = `# terminalhinter snippets: type the start of a name, accept it, fill the fields.
# {{field}} asks for a value, {{field:default}} has a default. Nothing runs until you press Enter.
- name: release
  description: Tag a version and push the tag
  command: 'git tag v{{version}} && git push origin v{{version}}'
- name: freeport
  description: Stop whatever listens on a port
  command: 'kill $(lsof -ti :{{port:3000}})'
- name: wip
  description: Commit everything as work in progress
  command: 'git add -A && git commit -m "wip: {{what}}"'
`;
