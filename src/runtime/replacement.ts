// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { backspacesFor, CommandToken, parseCommand } from "./parser.js";
import { Suggestion } from "./model.js";
import { escapePath, getShellWhitespaceEscapeChar } from "./utils.js";
import { Shell } from "../utils/shell.js";
import { characterCount } from "../utils/unicode.js";

export type ReplacementAction = {
  backspaceCount: number;
  insertText: string;
};

const commonPrefixLength = (a: string, b: string): number => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

export const calculateReplacement = (token: CommandToken | undefined, suggestion: Suggestion, shell: Shell = Shell.Bash): ReplacementAction | undefined => {
  const suggestionText = suggestion.insertValue ?? suggestion.name + " ";
  // one more Backspace for the space after the option
  if (suggestion.joins) return { backspaceCount: (token?.complete === false ? token.tokenLength : 0) + 1, insertText: `=${suggestionText}` };

  if (token == null || token.complete) {
    if (!suggestionText.trim()) return undefined;
    return { backspaceCount: 0, insertText: suggestionText };
  }

  const typedText = token.token;
  const { tokenLength } = token;

  if (suggestion.insertValue != null && suggestion.insertValue !== suggestion.name) {
    return { backspaceCount: tokenLength, insertText: suggestionText };
  }
  // The quote typed in front of the word has no pair: `cat "REA` and Tab gave `cat "README.md ` and a shell that waits
  // for the rest. The word is written anew, without it. A variable stays in the quotes, more text can follow it.
  if (token.isQuoted && !suggestion.name.startsWith("$")) {
    return { backspaceCount: tokenLength, insertText: `${suggestion.insertValue ?? escapePath(suggestion.name, shell)} ` };
  }

  const target = suggestion.name + " ";
  const prefixLen = commonPrefixLength(typedText, target);

  if (prefixLen === typedText.length) {
    const remaining = target.substring(prefixLen);
    if (!remaining.trim()) return undefined;
    return { backspaceCount: 0, insertText: remaining };
  }

  return { backspaceCount: tokenLength, insertText: target };
};

// {cursor} in an entry of a spec is the place to go on typing: git commit -am '{cursor}'
const cursorMark = "{cursor}";
const leftArrow = "\u001B[D";

export const applyReplacement = (action: ReplacementAction): string => {
  const [before, ...after] = action.insertText.split(cursorMark);
  const rest = after.join("");
  return "\u007F".repeat(action.backspaceCount) + before + rest + leftArrow.repeat(characterCount(rest));
};

// What Tab adds in a shell: the start all entries share, as it would stand on the line. Nothing when all of it is there.
export const sharedReplacement = (token: CommandToken | undefined, suggestions: Suggestion[], shell: Shell): ReplacementAction | undefined => {
  const typed = token != null && !token.complete ? token.token : "";
  const words = suggestions.map((suggestion) => {
    const action = calculateReplacement(token, suggestion, shell);
    if (action == null) return typed;
    return ((action.backspaceCount === 0 ? typed : "") + action.insertText).split(cursorMark)[0].trimEnd();
  });
  let shared = words.reduce((start, word) => start.slice(0, commonPrefixLength(start, word)), words[0] ?? "");
  // a backslash belongs to the character after it
  if (getShellWhitespaceEscapeChar(shell) === "\\" && /(?:^|[^\\])(?:\\\\)*\\$/.test(shared)) shared = shared.slice(0, -1);
  const name = parseCommand(`x ${shared}`, shell).at(-1)?.token ?? "";
  if (shared === "" || name.length <= typed.length || !name.toLowerCase().startsWith(typed.toLowerCase())) return;
  if (token == null || token.complete) return { backspaceCount: 0, insertText: shared };
  // what is typed stays when it can
  if (!token.isQuoted && token.tokenLength === backspacesFor(typed, shell) && shared.startsWith(typed))
    return { backspaceCount: 0, insertText: shared.slice(typed.length) };
  return { backspaceCount: token.tokenLength, insertText: shared };
};

// characters that make a word something else when nothing protects them; bash and fish leave a name in [ ] as it is
const breaking = (shell: Shell): RegExp =>
  shell === Shell.Pwsh || shell === Shell.Powershell
    ? /[\s'"‘’‚‛“”„()&;|<>$`{},]/g
    : shell === Shell.Cmd
    ? /[\s&|<>^(),;=]/g
    : shell === Shell.Zsh
    ? /[\s'"()&;|<>$`\\!*?[\]{}]/g
    : /[\s'"()&;|<>$`\\!*?]/g;

// True when the word on the line is this entry already, written in a way the shell reads as the same name, with
// backslashes or in quotes: Enter then runs the line instead of writing the same word again.
export const isTypedInFull = (token: CommandToken | undefined, action: ReplacementAction, shell: Shell): boolean => {
  if (token == null || action.backspaceCount !== token.tokenLength) return false;
  const text = action.insertText.trimEnd();
  if (text === token.token) return true;
  if (parseCommand(`x ${text}`, shell).at(-1)?.token !== token.token) return false;
  if (token.isQuoted) return true;
  const protectedBy = token.tokenLength - backspacesFor(token.token, shell);
  return protectedBy >= (token.token.replace(/^\$\{?\w+\}?/, "").match(breaking(shell))?.length ?? 0);
};
