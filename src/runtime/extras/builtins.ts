// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// Is a word a command on its own? The list knows only names that have a spec, so `sh` typed in full offered sha1sum,
// `alias` offered aliases, and Enter took the entry instead of running the command.

import fsAsync from "node:fs/promises";
import path from "node:path";

import { Shell } from "../../utils/shell.js";
import { commandEnv, isShellCommand } from "../../utils/shellEnv.js";
import { pathCommands } from "./util.js";

const words = (text: string) => text.trim().split(/\s+/);

const posix = words(`alias bg break case cd command continue do done echo elif else esac eval exec exit export false fc fg fi for getopts
  hash if jobs kill printf pwd read return set shift test then time times trap true type ulimit umask unalias unset until wait while`);
const bash = words(`bind builtin caller compgen complete compopt declare dirs disown enable function help history let local logout mapfile
  popd pushd readarray readonly select shopt source suspend typeset`);
const zsh = words(`autoload bindkey builtin compdef declare dirs disable disown emulate enable float function functions history integer
  let limit local logout noglob popd print pushd readonly rehash sched select setopt source suspend typeset unfunction unhash unlimit
  unsetopt vared whence where which zle zmodload zparseopts zstyle`);
const fish = words(`abbr and argparse begin bind block builtin commandline complete contains count dirh dirs disown emit end fish_add_path
  fish_config fish_update_completions funced funcsave function functions help history isatty math nextd not or popd prevd psub pushd
  random realpath set_color source status string suspend switch vared`);
const powershell = words(`cat cd chdir clear cls compare copy cp curl del diff dir echo erase exit fc fl foreach ft function gal gc gci gcm
  gi gl gm gp gps group gsv gv h history icm iex if ii irm iwr kill ls man md measure mi mkdir mount move mv ni nv oh popd ps pushd pwd
  r rd ren ri rm rmdir rni rv sal saps sc select set sl sleep sls sort sp spps start sv switch tee throw trap try type wget where while`);
const cmd = words(`assoc break call cd chdir cls color copy date del dir echo endlocal erase exit for ftype goto if md mkdir mklink move
  path pause popd prompt pushd rd rem ren rename rmdir set setlocal shift start time title type ver verify vol`);

const builtins: Partial<Record<Shell, Set<string>>> = {
  [Shell.Bash]: new Set([...posix, ...bash]),
  [Shell.Zsh]: new Set([...posix, ...zsh]),
  [Shell.Fish]: new Set([...posix, ...fish]),
  [Shell.Pwsh]: new Set(powershell),
  [Shell.Powershell]: new Set(powershell),
  [Shell.Cmd]: new Set(cmd),
};

const isProgram = async (file: string): Promise<boolean> => {
  try {
    const stat = await fsAsync.stat(file);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

export const isCommand = async (word: string, shell: Shell): Promise<boolean> => {
  if (isShellCommand(word, shell === Shell.Pwsh || shell === Shell.Powershell)) return true;
  if (process.platform === "win32") return builtins[shell]?.has(word.toLowerCase()) === true || pathCommands().has(word.toLowerCase());
  if (builtins[shell]?.has(word)) return true;
  if (!/^[\w.+-]+$/.test(word)) return false;
  // one look per folder of PATH; the folders themselves are not read, on WSL that takes half a second
  const folders = (commandEnv().PATH ?? "").split(path.delimiter).filter(Boolean);
  return (await Promise.all(folders.map((dir) => isProgram(path.join(dir, word))))).includes(true);
};
