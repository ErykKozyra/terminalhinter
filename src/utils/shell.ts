// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import process from "node:process";
import find from "find-process";
import path from "node:path";
import which from "which";
import fs from "node:fs";
import os from "node:os";
import fsAsync from "node:fs/promises";
import sea from "node:sea";
import util from "node:util";
import { shellResourcesPath, initResourcesPath, usesLegacyResources } from "./constants.js";
import childProcess from "node:child_process";
import { KeyPressEvent } from "../ui/suggestionManager.js";
import log from "./log.js";

export enum Shell {
  Bash = "bash",
  Powershell = "powershell",
  Pwsh = "pwsh",
  Zsh = "zsh",
  Fish = "fish",
  Cmd = "cmd",
  Xonsh = "xonsh",
  Nushell = "nu",
}

export const supportedShells = [
  Shell.Bash,
  process.platform == "win32" ? Shell.Powershell : null,
  Shell.Pwsh,
  Shell.Zsh,
  Shell.Fish,
  process.platform == "win32" ? Shell.Cmd : null,
  Shell.Xonsh,
  Shell.Nushell,
].filter((shell) => shell != null) as Shell[];

export const initSupportedShells = supportedShells.filter((shell) => shell != Shell.Cmd);
export const aliasSupportedShells = [Shell.Bash, Shell.Zsh];

// the folder zsh takes its startup files from in this session: a new one with a name of its own, open to this user only
let zdotdir: string | undefined;
export const getZdotdir = (): string => {
  if (zdotdir == null) {
    fs.mkdirSync(os.tmpdir(), { recursive: true });
    const created = fs.mkdtempSync(path.join(os.tmpdir(), "thint-zsh-"));
    process.once("exit", () => fs.rmSync(created, { recursive: true, force: true }));
    zdotdir = created;
  }
  return zdotdir;
};

const terminalName = (): string | undefined => {
  try {
    return childProcess.execFileSync("tty", { encoding: "utf8", stdio: ["inherit", "pipe", "ignore"] }).trim();
  } catch {
    return undefined; // no terminal, or Windows
  }
};
const isRunning = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

// Whether this terminal is the one a terminalhinter session runs in. ISTERM alone does not say it: tmux, screen or VS
// Code opened from such a tab hand it down to tabs of their own.
export const insideSession = (env: NodeJS.ProcessEnv = process.env, tty: () => string | undefined = terminalName): boolean => {
  if (env.ISTERM !== "1") return false;
  if (env.ISTERM_TTY == null || env.ISTERM_PID == null) return true;
  const name = tty();
  return name == null || (name === env.ISTERM_TTY && isRunning(Number(env.ISTERM_PID)));
};

// Terminals name their tab after the process in front (VS Code shows `${process}`), and on macOS that name is the
// executable's file name. A hard link named after the shell gives the same binary the name "zsh" or "bash", so the
// tab reads like a plain shell instead of "thint". Same inode: no extra disk space.
const launcherShells = [Shell.Zsh, Shell.Bash];
const createShellLaunchers = (binDirectory: string): Map<Shell, string> => {
  const launchers = new Map<Shell, string>();
  if (!sea.isSea()) return launchers; // running from source, the executable is node itself
  try {
    fs.mkdirSync(binDirectory, { recursive: true });
  } catch {
    return launchers;
  }
  for (const shell of launcherShells) {
    const launcher = path.join(binDirectory, shell);
    try {
      fs.rmSync(launcher, { force: true });
      fs.linkSync(process.execPath, launcher);
      launchers.set(shell, launcher);
    } catch (e) {
      log.debug({ msg: "could not create shell-named launcher, using is", shell, e: (e as Error).message });
    }
  }
  return launchers;
};

// pnpm keeps every version in a folder of its own (.pnpm/<name>@<version>) and leaves the old one on disk after an
// update, so the binary's own path would keep pointing at the old version. Its global node_modules has a link that
// always leads to the installed version: going through it, the startup lines find the new binary after an update.
export const stableBinaryPath = (binary: string): string => {
  const pnpm = /^(.*)\/\.pnpm\/[^/]+\/node_modules\/@erykkozyra\/(terminalhinter-[a-z0-9]+-[a-z0-9]+)\/([^/]+)$/.exec(binary);
  if (pnpm == null) return binary;
  const [, root, platformPackage, file] = pnpm;
  // ".." after a link goes to the folder holding the link's target, the way the shell and the system resolve it
  const stable = `${root}/node_modules/@erykkozyra/terminalhinter/../${platformPackage}/${file}`;
  try {
    return fs.realpathSync.native(stable) === fs.realpathSync.native(binary) ? stable : binary;
  } catch {
    return binary;
  }
};

export const createShellConfigs = async (initResourcesDirectory = initResourcesPath) => {
  const launchers = createShellLaunchers(path.join(path.dirname(initResourcesDirectory), "bin"));
  for (const shell of supportedShells) {
    const shellConfigName = getShellConfigName(shell);
    if (shellConfigName == null) continue;
    await fsAsync.mkdir(path.join(initResourcesDirectory, shell), { recursive: true });
    const launcher = launchers.get(shell);
    await fsAsync.writeFile(
      path.join(initResourcesDirectory, shell, shellConfigName),
      getShellConfig(shell, launcher, launcher != null ? stableBinaryPath(process.execPath) : undefined),
    );
  }
};

export const getShellConfigName = (shell: Shell) => {
  switch (shell) {
    case Shell.Bash:
      return "init.sh";
    case Shell.Powershell:
    case Shell.Pwsh:
      return "init.ps1";
    case Shell.Zsh:
      return "init.zsh";
    case Shell.Fish:
      return "init.fish";
    case Shell.Xonsh:
      return "init.xsh";
    case Shell.Nushell:
      return "init.nu";
    default:
      return undefined;
  }
};

export const setupZshDotfiles = async () => {
  const dir = getZdotdir();
  await fsAsync.cp(path.join(shellResourcesPath, "shellIntegration-rc.zsh"), path.join(dir, ".zshrc"), { force: true });
  await fsAsync.cp(path.join(shellResourcesPath, "shellIntegration-profile.zsh"), path.join(dir, ".zprofile"), { force: true });
  await fsAsync.cp(path.join(shellResourcesPath, "shellIntegration-env.zsh"), path.join(dir, ".zshenv"), { force: true });
};

type ProcessInfo = { name: string; ppid?: number; cmd?: string };

// On Windows find-process starts `powershell.exe /c` with the profile, and a profile with the terminalhinter lines
// started thint in that hidden PowerShell: thint init hung for good. Here the profile stays out, and only the one
// process is asked for, not all of them.
const findWindowsProcess = async (pid: number): Promise<ProcessInfo | undefined> => {
  const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(pid)}"; if ($p) { $p.Name; $p.ParentProcessId; $p.CommandLine }`;
  const { stdout } = await util.promisify(childProcess.execFile)("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: 10_000,
    windowsHide: true,
  });
  const [name, ppid, ...cmd] = stdout.split(/\r?\n/);
  return name?.trim() ? { name: name.trim(), ppid: Number(ppid) || undefined, cmd: cmd.join(" ").trim() || undefined } : undefined;
};

const findProcess = async (pid: number): Promise<ProcessInfo | undefined> => {
  try {
    return process.platform === "win32" ? await findWindowsProcess(pid) : (await find("pid", pid)).at(0);
  } catch (e) {
    log.debug({ msg: `error finding parent process: ${e}` });
  }
};

// npm starts thint on Windows through thint.cmd, so from PowerShell the parent is a cmd.exe /c that only runs that
// file: the shell the person typed in is the one above it. A cmd you work in has no /c.
export const isShimCmd = (name: string | undefined, commandLine: string | undefined): boolean =>
  /^cmd(\.exe)?$/i.test(name ?? "") && /\s\/[cC]\s/.test(` ${commandLine ?? ""} `);

const findParentProcess = async () => {
  const parent = await findProcess(process.ppid);
  if (process.platform === "win32" && parent?.ppid != null && isShimCmd(parent.name, parent.cmd)) return (await findProcess(parent.ppid)) ?? parent;
  return parent;
};

export const inferShell = async () => {
  // try getting shell from shell specific env variables
  if (process.env.NU_VERSION != null) {
    return Shell.Nushell;
  } else if (process.env.XONSHRC != null) {
    return Shell.Xonsh;
  } else if (process.env.FISH_VERSION != null) {
    return Shell.Fish;
  } else if (process.env.ZSH_VERSION != null) {
    return Shell.Zsh;
  } else if (process.env.BASH_VERSION != null) {
    return Shell.Bash;
  }

  // try getting shell from env
  try {
    const name = path.parse(process.env.SHELL ?? "").name;
    const shellName = supportedShells.find((shell) => name.includes(shell));
    if (shellName) return shellName;
  } catch {
    /* empty */
  }

  // try getting shell from parent process
  const processResult = await findParentProcess();
  const name = processResult?.name;
  return name != null ? supportedShells.find((shell) => name.includes(shell)) : undefined;
};

let cachedGitBashPath: Promise<string> | undefined;

export const gitBashPath = (): Promise<string> => (cachedGitBashPath ??= getGitBashPath());

const getGitBashPath = async (): Promise<string> => {
  const gitBashPaths = await getGitBashPaths();
  for (const candidatePath of gitBashPaths) {
    if (fs.existsSync(candidatePath)) {
      return candidatePath;
    }
  }
  throw new Error("unable to find a git bash executable installed");
};

const getGitBashPaths = async (): Promise<string[]> => {
  const gitDirs: Set<string> = new Set();

  const gitExePath = await which("git.exe", { nothrow: true });
  if (gitExePath) {
    const gitExeDir = path.dirname(gitExePath);
    gitDirs.add(path.resolve(gitExeDir, "../.."));
  }

  const addValid = <T>(set: Set<T>, value: T | undefined) => {
    if (value) set.add(value);
  };

  // Add common git install locations
  addValid(gitDirs, process.env["ProgramW6432"]);
  addValid(gitDirs, process.env["ProgramFiles"]);
  addValid(gitDirs, process.env["ProgramFiles(X86)"]);
  addValid(gitDirs, `${process.env["LocalAppData"]}\\Program`);

  const gitBashPaths: string[] = [];
  for (const gitDir of gitDirs) {
    gitBashPaths.push(
      `${gitDir}\\Git\\bin\\bash.exe`,
      `${gitDir}\\Git\\usr\\bin\\bash.exe`,
      `${gitDir}\\usr\\bin\\bash.exe`, // using Git for Windows SDK
    );
  }

  // Add special installs that don't follow the standard directory structure
  gitBashPaths.push(`${process.env["UserProfile"]}\\scoop\\apps\\git\\current\\bin\\bash.exe`);
  gitBashPaths.push(`${process.env["UserProfile"]}\\scoop\\apps\\git-with-openssh\\current\\bin\\bash.exe`);

  return gitBashPaths;
};

export const getBackspaceSequence = (press: KeyPressEvent, shell: Shell) =>
  shell === Shell.Pwsh || shell === Shell.Powershell || shell === Shell.Cmd || shell === Shell.Nushell ? "\u007F" : press[1].sequence;

export const getPathSeparator = (shell: Shell) => (shell == Shell.Bash || shell == Shell.Xonsh || shell == Shell.Nushell ? "/" : path.sep);

export const removePathSeparator = (dir: string) => {
  return dir.endsWith("/") || dir.endsWith("\\") ? dir.slice(0, -1) : dir;
};

export const addPathSeparator = (dir: string, shell: Shell) => {
  const pathSep = getPathSeparator(shell);
  return dir.endsWith(pathSep) ? dir : dir + pathSep;
};

export const getPathDirname = (dir: string, shell: Shell) => {
  if (dir.endsWith(getPathSeparator(shell))) return dir;
  const parent = path.dirname(dir);
  if (parent !== ".") return addPathSeparator(parent, shell);
  // the ./ somebody typed stays: go build ./cmd is a folder here, go build cmd a package, cat ./-n no option
  return /^\.[\\/]/.test(dir) ? addPathSeparator(".", shell) : dir;
};

export const endsWithPathSeparator = (dir: string, shell: Shell) => {
  const pathSep = getPathSeparator(shell);
  return dir.endsWith(pathSep);
};

// nu fully re-writes the prompt every keystroke resulting in duplicate start/end sequences on the same line & re-writes the prompt after accepting a command
// xonsh re-writes the prompt after accepting a command
export const getShellPromptRewrites = (shell: Shell) => shell == Shell.Nushell || shell == Shell.Xonsh;

const quotePosixPath = (filePath: string) => `'${filePath.replaceAll("'", "'\\''")}'`;
const quotePowerShellPath = (filePath: string) => `'${filePath.replaceAll("'", "''")}'`;

const getShellInitPath = (shell: Shell): string | undefined => {
  const configName = getShellConfigName(shell);
  if (configName == null) return;
  return usesLegacyResources ? `~/.terminalhinter/init/${shell}/${configName}` : path.join(initResourcesPath, shell, configName);
};

export const getShellSourceCommand = (shell: Shell, initFilePath?: string): string => {
  const resolvedInitFilePath = initFilePath ?? getShellInitPath(shell);
  if (resolvedInitFilePath == null) return "";
  const posixPath = resolvedInitFilePath.startsWith("~/") ? resolvedInitFilePath : quotePosixPath(resolvedInitFilePath);

  switch (shell) {
    case Shell.Bash:
      return `[ -f ${posixPath} ] && source ${posixPath}`;
    case Shell.Powershell:
    case Shell.Pwsh:
      return resolvedInitFilePath.startsWith("~/")
        ? `if ( Test-Path '${resolvedInitFilePath}' -PathType Leaf ) { . ${resolvedInitFilePath} }`
        : `if ( Test-Path ${quotePowerShellPath(resolvedInitFilePath)} -PathType Leaf ) { . ${quotePowerShellPath(resolvedInitFilePath)} }`;
    case Shell.Zsh:
      return `[[ -f ${posixPath} ]] && source ${posixPath}`;
    case Shell.Fish:
      return `test -f ${posixPath} && source ${posixPath}`;
    case Shell.Xonsh:
      return `p${JSON.stringify(resolvedInitFilePath)}.exists() && source ${JSON.stringify(resolvedInitFilePath)}`;
    case Shell.Nushell:
      return resolvedInitFilePath.startsWith("~/")
        ? `if ( '${resolvedInitFilePath}' | path exists ) { source ${resolvedInitFilePath} }`
        : `if ( ${JSON.stringify(resolvedInitFilePath)} | path exists ) { source ${JSON.stringify(resolvedInitFilePath)} }`;
  }
  return "";
};

// thint exits with this when it could not start the session (its files missing, a folder it cannot write): the
// startup lines then let the shell start normally instead of closing the new tab
export const startupFailedExitCode = 86;
// Right after the start these are the system's codes: it could not run the program (126, "bad CPU type" on a Mac moved
// from an Intel one) or ended it with a signal (137). They count as a failed start, or every new tab closed at once.
const couldNotRun = `
    case $__is_code in
      126|127|13[2-9]) (( SECONDS - __is_start > 1 )) || __is_code=${startupFailedExitCode} ;;
    esac`;

// `binary` is the file the launcher was linked from. When an update replaced it (npm writes a new file, the link
// keeps the old one), the new tab starts the new binary instead, which unpacks its files and links the launcher again.
export const getShellConfig = (shell: Shell, launcher?: string, binary?: string): string => {
  const launcherPath = launcher != null ? quotePosixPath(launcher) : "thint";
  const updated =
    binary != null
      ? `\n  __is_binary=${quotePosixPath(binary)}\n  [[ -x "$__is_binary" && ! "$__is_launcher" -ef "$__is_binary" ]] && __is_launcher=$__is_binary`
      : "";
  // tmux, screen or VS Code opened from a terminalhinter tab inherit ISTERM, but their tabs are terminals of their own.
  // The number of the terminal alone does not tell them apart: it is given out again once the first tab is closed.
  const ownTerminal = "# a tab of tmux, screen or VS Code opened from a terminalhinter tab is a terminal of its own";
  switch (shell) {
    case Shell.Zsh:
      // Starts through the launcher (a hard link to the binary, named like the shell so the tab title stays "zsh").
      // It works even when `thint` is not on the PATH yet at the top of .zshrc (npm under nvm adds it later) or is
      // gone after switching the default Node; if neither is there, the shell starts normally instead of exiting.
      // The tab ends with the code of the shell inside. That one has saved the history and the session Terminal.app
      // restores, and has run .zlogout; the shell that ends here has nothing of its own to save.
      return `${ownTerminal}
if [[ -n "\${ISTERM:-}" && -n "\${ISTERM_TTY:-}" && -t 0 && -t 1 ]]; then
  if [[ "\${TTY}" != "\${ISTERM_TTY:-}" ]] || ! kill -0 "\${ISTERM_PID:-}" 2>/dev/null; then unset ISTERM ISTERM_TTY; fi
fi
if [[ -z "\${ISTERM:-}" && $- = *i* && \${+ZSH_EXECUTION_STRING} -eq 0 && -z "\${VSCODE_RESOLVING_ENVIRONMENT:-}" ]]; then
  __is_launcher=${launcherPath}${updated}
  [[ -x "$__is_launcher" ]] || __is_launcher=$(command -v thint 2>/dev/null) || :
  if [[ -n "$__is_launcher" ]]; then
    __is_start=$SECONDS __is_code=0
    if [[ -o login ]]; then "$__is_launcher" -s zsh --login; else "$__is_launcher" -s zsh; fi || __is_code=$?${couldNotRun}
    if (( __is_code != ${startupFailedExitCode} )); then
      unset HISTFILE SHELL_SESSION_FILE
      setopt no_rcs
      exit $__is_code
    fi
  fi
fi`;
    case Shell.Bash:
      return `${ownTerminal}
if [[ -n "\${ISTERM:-}" && -n "\${ISTERM_TTY:-}" && -t 0 && -t 1 ]]; then
  if [[ "$(tty)" != "\${ISTERM_TTY:-}" ]] || ! kill -0 "\${ISTERM_PID:-}" 2>/dev/null; then unset ISTERM ISTERM_TTY; fi
fi
if [[ -z "\${ISTERM:-}" && $- = *i* && $- != *c* && -z "\${VSCODE_RESOLVING_ENVIRONMENT:-}" ]]; then
  __is_launcher=${launcherPath}${updated}
  [[ -x "$__is_launcher" ]] || __is_launcher=$(command -v thint 2>/dev/null) || :
  if [[ -n "$__is_launcher" ]]; then
    __is_start=$SECONDS __is_code=0
    if shopt -q login_shell; then "$__is_launcher" -s bash --login; else "$__is_launcher" -s bash; fi || __is_code=$?${couldNotRun}
    if [[ $__is_code -ne ${startupFailedExitCode} ]]; then
      unset HISTFILE SHELL_SESSION_FILE
      exit $__is_code
    fi
  fi
fi`;
    case Shell.Powershell:
    case Shell.Pwsh:
      // a PowerShell started to run something (-Command, -File, -EncodedCommand, -NonInteractive, each also with / and
      // shortened, as PowerShell takes them) is not one to start the list in: powershell /c of another program hung in
      // a hidden thint
      return `${ownTerminal}
if ($env:ISTERM -and $PSVersionTable['Platform'] -eq 'Unix' -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
  if (-not $env:ISTERM_TTY) { $env:ISTERM_TTY = tty }
  elseif ($env:ISTERM_TTY -ne (tty) -or -not (Get-Process -Id $env:ISTERM_PID -ErrorAction SilentlyContinue)) { $env:ISTERM = $null; $env:ISTERM_TTY = $null }
}
$__IsCommandFlag = @([Environment]::GetCommandLineArgs() | Where-Object { $_ -imatch '^[-/](c|co|com|comm|comma|comman|command|e|ec|en|enc\\w*|f|fi|fil|file|noni\\w*)$' }).Count -gt 0
$__IsNoExitFlag = @([Environment]::GetCommandLineArgs() | Where-Object { $_ -imatch '^[-/]noe\\w*$' }).Count -gt 0
$__IsInteractive = -not $__IsCommandFlag -or ($__IsCommandFlag -and $__IsNoExitFlag)
if ([string]::IsNullOrEmpty($env:ISTERM) -and [Environment]::UserInteractive -and $__IsInteractive -and [string]::IsNullOrEmpty($env:VSCODE_RESOLVING_ENVIRONMENT) -and (Get-Command thint -ErrorAction SilentlyContinue)) {
  $__IsClock = [System.Diagnostics.Stopwatch]::StartNew()
  $global:LASTEXITCODE = $null
  thint -s ${shell}
  $__IsBroken = $null -eq $LASTEXITCODE -or (($LASTEXITCODE -lt 0 -or $LASTEXITCODE -in (126, 127 + 132..139)) -and $__IsClock.Elapsed.TotalSeconds -lt 2)
  if (-not $__IsBroken -and $LASTEXITCODE -ne ${startupFailedExitCode}) { [Environment]::Exit($LASTEXITCODE) }
}`;
    case Shell.Fish:
      // `exit` in a file that config.fish sources ends that file only, not fish
      return `${ownTerminal}
if test -n "$ISTERM"; and isatty stdin; and isatty stdout
  if not set -q ISTERM_TTY
    set -gx ISTERM_TTY (tty)
  else if test "$ISTERM_TTY" != (tty); or not kill -0 $ISTERM_PID 2>/dev/null
    set -e ISTERM
    set -e ISTERM_TTY
  end
end
if test -z "$ISTERM" && status --is-interactive && test -z "$VSCODE_RESOLVING_ENVIRONMENT" && command -q thint
  set -g __is_start (date +%s)
  if status --is-login
    thint -s fish --login
  else
    thint -s fish
  end
  set -g __is_code $status
  if string match --quiet --regex '^(126|127|13[2-9])$' $__is_code; and test (math (date +%s) - $__is_start) -le 1
    set __is_code ${startupFailedExitCode}
  end
  if test $__is_code -ne ${startupFailedExitCode}
    exec sh -c "exit $__is_code"
    kill %self
  end
end`;
    case Shell.Xonsh:
      return `if 'ISTERM' not in \${...} and $XONSH_INTERACTIVE and 'VSCODE_RESOLVING_ENVIRONMENT' not in \${...}:
    if $XONSH_LOGIN:
        thint -s xonsh --login ; exit
    else:
        thint -s xonsh ; exit`;
    case Shell.Nushell:
      return `if "ISTERM" not-in $env and $nu.is-interactive and "VSCODE_RESOLVING_ENVIRONMENT" not-in $env {
    if $nu.is-login { thint -s nu --login ; exit } else { thint -s nu ; exit }
}`;
  }
  return "";
};
