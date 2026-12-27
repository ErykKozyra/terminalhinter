// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "node:path";
import { spawn } from "node:child_process";
import fsAsync from "node:fs/promises";
import { homedir, tmpdir } from "node:os";

import { CommandToken } from "./parser.js";
import { getPathSeparator, gitBashPath, Shell } from "../utils/shell.js";
import log from "../utils/log.js";
import { commandEnv } from "../utils/shellEnv.js";

export type ExecuteShellCommandTTYResult = {
  code: number | null;
};

const getExecutionShell = async (): Promise<undefined | string> => {
  if (process.platform !== "win32") return;
  try {
    return await gitBashPath();
  } catch (e) {
    log.debug({ msg: "failed to load posix shell for windows child_process.spawn, some generators might fail", error: e });
  }
};

// what Git Bash would read as something else than the letter itself; a backslash too, or C:\Users\me lost its
// backslashes. ~, $ and globs stay open as before, for the specs that count on them being expanded. (No /g: test()
// with /g carries on from the last match and answered every other call wrong.)
const bashSpecialCharacters = /[&|<>\s\\'"`;()!#]/;
// escape whitespace & special characters in an argument when not quoted
const shouldEscapeArg = (arg: string) => {
  const hasSpecialCharacter = bashSpecialCharacters.test(arg);
  const isSingleCharacter = arg.length === 1;
  return hasSpecialCharacter && !isSingleCharacter && !isQuoted(arg, `"`);
};

/* based on libuv process.c used by nodejs, only quotes are escaped for shells. if using git bash need to escape whitespace & special characters in an argument */
export const escapeArgs = (shell: string | undefined, args: string[]) => {
  // only escape args for git bash
  if (process.platform !== "win32" || shell == undefined) return args;
  // in single quotes nothing is special, a backslash at the end (src\) included; a quote inside is closed and reopened
  return args.map((arg) => (shouldEscapeArg(arg) ? `'${arg.replaceAll("'", "'\\''")}'` : arg));
};

type QuoteChar = `"` | `'` | "`";

const isQuoted = (value: string | undefined, quoteChar: QuoteChar): boolean => (value?.startsWith(quoteChar) && value?.endsWith(quoteChar)) ?? false;

export const getShellWhitespaceEscapeChar = (shell: Shell): string => {
  switch (shell) {
    case Shell.Zsh:
    case Shell.Bash:
    case Shell.Fish:
    case Shell.Xonsh:
    case Shell.Nushell:
      return "\\";
    case Shell.Pwsh:
    case Shell.Powershell:
      return "`";
    case Shell.Cmd:
      return "^";
  }
};

const envValue = (name: string): string | undefined => {
  const env = commandEnv();
  if (process.platform !== "win32") return env[name];
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key == null ? undefined : env[key];
};

// The start of a path that the shell puts a folder in for: ~, or a variable that is set ($HOME/, ${HOME}/, in
// PowerShell $env:HOME/, in cmd %USERPROFILE%\). It has to reach the shell as typed: in quotes ~ is a folder called ~.
export const folderAtStart = (value: string, shell: Shell): { text: string; folder: string } | undefined => {
  const text = value.match(/^[^\\/]+(?=[\\/]|$)/)?.[0];
  if (text == null) return;
  if (text === "~") return { text, folder: homedir() };
  if (shell === Shell.Nushell) return;
  const powershell = shell === Shell.Pwsh || shell === Shell.Powershell;
  if (powershell && /^\$home$/i.test(text)) return { text, folder: homedir() };
  const pattern = powershell ? /^\$env:(\w+)$/i : shell === Shell.Cmd ? /^%(\w+)%$/ : /^\$(?:(\w+)|\{(\w+)\})$/;
  const match = text.match(pattern);
  const folder = envValue(match?.[1] ?? match?.[2] ?? "");
  return folder ? { text, folder } : undefined;
};

// A file name that is something else when a word begins with it gets ./ in front: ~ and $HOME are your home folder
// (rm -rf ~/ for a folder somebody called ~), -rf is an option, =ls a program in zsh.
export const asFileName = (name: string, shell: Shell): string =>
  /^[-~=]/.test(name) || folderAtStart(name, shell) != null ? `.${getPathSeparator(shell)}${name}` : name;

// A name the way it has to be typed for the shell to read it as one word, whatever is in it: a space, an apostrophe,
// the ( ) and [ ] of Next.js folders, a $( ) somebody put in the name of a branch.
export const escapePath = (value: string | undefined, shell: Shell): string | undefined => {
  if (value == null) return value;
  const start = folderAtStart(value, shell)?.text ?? "";
  const rest = value.slice(start.length);
  switch (shell) {
    case Shell.Zsh:
    case Shell.Bash:
    case Shell.Fish:
      // # and ~ mean something only as the first character
      return start + rest.replace(start === "" ? /^[#~]|[\s'"()&;|<>$`\\!*?[\]{}]/g : /[\s'"()&;|<>$`\\!*?[\]{}]/g, "\\$&");
    case Shell.Pwsh:
    case Shell.Powershell:
      // it takes the curly quotes for quotes too
      if (!/[\s'"‘’‚‛“”„()&;|<>$`{},]|^[@#]/.test(rest)) return value;
      return start.startsWith("$") ? `"${start}${rest.replace(/[$`"“”„]/g, "`$&")}"` : `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
    case Shell.Cmd:
      return /[\s&|<>^(),;=]/.test(value) && !isQuoted(value, `"`) ? `"${value}"` : value;
    case Shell.Xonsh:
      return /[\s'"()&;|<>$`\\!*?[\]{}#]/.test(value) ? `'${value.replace(/[\\']/g, "\\$&")}'` : value;
    case Shell.Nushell:
      return /[\s'"()&;|<>$!*?[\]{}#]/.test(value) ? `\`${value}\`` : value;
  }
};

// Values from the specs' generators (branches, processes, images) go in as they are, except when the shell would cut
// them into words, wait for the other quote or run a part of them. A value like $HOME or *.ts is meant for the shell.
export const escapeValue = (value: string, shell: Shell): string => {
  // the spec put the quotes there itself
  if (isQuoted(value, `"`) || isQuoted(value, `'`)) return value;
  const powershell = shell === Shell.Pwsh || shell === Shell.Powershell;
  const lone = (quote: string) => value.split(quote).length % 2 === 0;
  const special = powershell ? /[\s()&;|<>`{},]|^@/ : /[\s()&;|<>`]/;
  return special.test(value) || lone(`'`) || lone(`"`) ? escapePath(value, shell) ?? value : value;
};

// What a command printed (branches, containers, processes) is a name: nothing in it is for the shell to read, no $ and
// no [ ]. Only a whole $VARIABLE, offered after echo or unset, stays one.
export const escapeOutput = (value: string, shell: Shell): string => {
  if (isQuoted(value, `"`) || isQuoted(value, `'`) || /^\$(\w+|\{\w+\}|env:\w+)$/.test(value)) return value;
  const powershell = shell === Shell.Pwsh || shell === Shell.Powershell;
  const special = powershell ? /[$*?[]|^#/ : /[$\\*?![]|^#|\{[^}]*(,|\.\.)/;
  return special.test(value) ? escapePath(value, shell) ?? value : escapeValue(value, shell);
};

// A file name the way git prints it when something in it needs quotes: \", \\, and in older versions \303\251 for é
export const fromGit = (name: string): string => {
  if (!name.includes("\\")) return name;
  const bytes = Buffer.from(name.replace(/^"|"$/g, "")).toString("latin1");
  const plain = bytes.replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
    code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : { t: "\t", n: "\n" }[code] ?? code,
  );
  return Buffer.from(plain, "latin1").toString("utf8");
};

// Git writes a name with ż or é in it as "\305\274" unless it is told not to, and then the name on the line was one no
// program could find. Git before 2.31 does not read these.
const withPlainGitNames = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  return { ...env, GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "core.quotePath", [`GIT_CONFIG_VALUE_${count}`]: "false" };
};

// what timeout(1) gives for a command it stopped
const timedOutStatus = 124;

export const buildExecuteShellCommand =
  (timeout: number, signal?: AbortSignal): Fig.ExecuteCommandFunction =>
  async ({ command, env, args, cwd }: Fig.ExecuteCommandInput): Promise<Fig.ExecuteCommandOutput> => {
    signal?.throwIfAborted();
    const executionShell = await getExecutionShell();
    const escapedArgs = escapeArgs(executionShell, args);
    // detached = a session of its own, without the terminal: an interactive shell started here (`zsh -i -c alias` for
    // the alias list) would otherwise take over the terminal, and terminalhinter, no longer in front, got stopped
    // ("suspended (tty output)") so the tab was left with a plain shell
    const detached = process.platform !== "win32";
    // under a shell the command and its arguments are one line: Node joins them with spaces itself, and since Node 24
    // it warns about getting them apart, a warning that lands on the terminal
    const line = executionShell != null ? [command, ...escapedArgs].join(" ") : command;
    // An interactive shell started here (for the alias list) is not one more tab: ISTERM alone keeps terminalhinter out
    // of it, and without the number of the window it leaves the session files of Terminal.app alone
    const quiet = { ISTERM: "1", ISTERM_TTY: undefined, TERM_SESSION_ID: undefined };
    const options = { cwd, env: { ...withPlainGitNames(commandEnv()), ...env, ...quiet }, shell: executionShell, signal, detached };
    const child = executionShell != null ? spawn(line, options) : spawn(command, escapedArgs, options);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", (err) => {
      log.debug({ msg: "shell command failed", command, args, e: err.message });
    });
    return new Promise((resolve) => {
      let settled = false;
      // `sleep 30; echo x` or `kubectl get pods | awk ...` run under a shell: killing only that shell left the
      // programs it started holding the output open, so the command never ended and the list stopped updating for the
      // whole session. The whole group goes, and the answer comes back at the time limit whatever is still running.
      const stop = () => {
        try {
          if (detached && child.pid != null) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const finish = (status: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimeout);
        signal?.removeEventListener("abort", onAbort);
        resolve({ status, stderr, stdout });
      };
      const onAbort = () => {
        stop();
        finish(0);
      };
      const killTimeout = setTimeout(() => {
        log.debug({ msg: "shell command timed out", command, args, timeout });
        stop();
        finish(timedOutStatus);
      }, timeout);
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("close", (code) => finish(code ?? 0));
    });
  };

// Git Bash writes paths its own way: /c/Users is C:\Users, /tmp is the user's TEMP and the rest of / is the Git
// folder (/usr, /etc, /mingw64)
export const msysToWindows = (token: string, gitRoot: string | undefined, tmp: string): string => {
  const drive = token.match(/^\/([a-zA-Z])(\/.*)?$/);
  if (drive) return path.win32.join(`${drive[1].toUpperCase()}:\\`, drive[2] ?? "");
  if (token === "/tmp" || token.startsWith("/tmp/")) return path.win32.join(tmp, token.slice(4));
  return gitRoot == null ? token : path.win32.join(gitRoot, token);
};

const fromGitBash = async (token: string): Promise<string> => {
  let root: string | undefined;
  try {
    root = (await gitBashPath()).replace(/[\\/](usr[\\/])?bin[\\/]bash\.exe$/i, "");
  } catch {
    root = undefined;
  }
  return msysToWindows(token, root, tmpdir());
};

export const resolveCwd = async (
  cmdToken: CommandToken | undefined,
  cwd: string,
  shell: Shell,
  signal?: AbortSignal,
): Promise<{ cwd: string; pathy: boolean; complete: boolean }> => {
  if (cmdToken == null || cmdToken.complete) return { cwd, pathy: false, complete: false };
  // the parser already removed the quotes and backslash escapes, so the token is the real file name
  const { token: pathToken } = cmdToken;
  const sep = getPathSeparator(shell);
  // Windows takes both separators, whatever the shell: `ls src/` in cmd is as much a path as `ls src\`
  const seps = process.platform === "win32" ? [...new Set([sep, "\\", "/"])] : [sep];
  const endsWithSep = seps.some((s) => pathToken.endsWith(s));
  if (pathToken === "~") return { cwd: homedir(), pathy: true, complete: false };
  if (seps.some((s) => pathToken === `~${s}`)) return { cwd: homedir(), pathy: true, complete: true };
  if (!seps.some((s) => pathToken.includes(s))) return { cwd, pathy: false, complete: false };
  const tokenComplete = endsWithSep;
  const trimmedToken = endsWithSep ? pathToken : path.dirname(pathToken);
  const token = process.platform === "win32" && shell === Shell.Bash && trimmedToken.startsWith("/") ? await fromGitBash(trimmedToken) : trimmedToken;
  const start = folderAtStart(token, shell);
  // $NOPE/: nobody knows what is in there, least of all the current folder
  if (start == null && /^\$[\w{:]/.test(token)) {
    const literal = path.join(cwd, token);
    if (
      !(await fsAsync.access(literal).then(
        () => true,
        () => false,
      ))
    )
      return { cwd, pathy: false, complete: false };
  }
  const resolvedCwd = path.isAbsolute(token) ? token : start != null ? path.join(start.folder, token.slice(start.text.length)) : path.join(cwd, token);
  try {
    signal?.throwIfAborted();
    await fsAsync.access(resolvedCwd, fsAsync.constants.R_OK);
    return { cwd: resolvedCwd, pathy: true, complete: tokenComplete };
  } catch {
    // fallback to the parent folder if possible
    const baselessCwd = resolvedCwd.substring(0, resolvedCwd.length - path.basename(resolvedCwd).length);
    try {
      signal?.throwIfAborted();
      await fsAsync.access(baselessCwd, fsAsync.constants.R_OK);
      return { cwd: baselessCwd, pathy: true, complete: tokenComplete };
    } catch {
      /*empty*/
    }
    return { cwd, pathy: false, complete: false };
  }
};
