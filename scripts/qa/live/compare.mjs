// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// The same session twice: in a plain shell and in the same shell with the terminalhinter startup lines. The terminal
// is opened the way a terminal app opens it, the same keys go in, and whatever stays behind has to be the same: the
// history, the exit code of the tab, what the prompt shows after an error, the colors after a resize, the files left
// after the window is closed. The scenarios next door check the list; this checks that nothing else changes.
//
//   node scripts/qa/live/compare.mjs [--bin path-to-thint] [--shells zsh,bash,fish,pwsh] [--only name-regex]
//        [--jobs 3] [--out results.json] [--keep] [--show]
//
// run.mjs runs it too, once per shell, and puts the results next to those of the scenarios. Not on Windows.

import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const require = createRequire(path.join(repo, "package.json"));
const pty = require("node-pty");
const { Terminal } = require("@xterm/headless");

const isMac = process.platform === "darwin";
const slow = Number(process.env.QA_SLOW ?? "1");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * slow));
const which = (bin) => {
  try {
    return execFileSync("which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

// a terminal window with a program in it
const openWindow = (cmd, args, { env, cwd, cols = 80, rows = 24 }) => {
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 5000 });
  const p = pty.spawn(cmd, args, { name: "xterm-256color", cols, rows, cwd, env });
  let changedAt = Date.now();
  let exit = null;
  let closed = false;
  const send = (text) => {
    if (exit != null || closed) return;
    try {
      p.write(text);
    } catch {
      // the program is gone
    }
  };
  p.onData((d) => {
    changedAt = Date.now();
    term.write(d);
  });
  term.onData(send);
  // a shell killed by a signal: the number a shell above it would report
  p.onExit(({ exitCode, signal }) => (exit = signal ? 128 + signal : exitCode));
  const lines = () => {
    const b = term.buffer.active;
    return Array.from({ length: term.rows }, (_, y) => b.getLine(b.baseY + y)?.translateToString(true) ?? "");
  };
  const win = {
    pid: p.pid,
    term,
    send,
    lines,
    text: () => lines().join("\n").trimEnd(),
    line: () => lines()[term.buffer.active.cursorY],
    exit: () => exit,
    settle: async (quiet = 350, max = 8000) => {
      const start = Date.now();
      await sleep(60);
      while (Date.now() - start < max * slow && Date.now() - changedAt < quiet * slow) await sleep(25);
      await new Promise((r) => term.write("", r));
    },
    waitFor: async (test, max = 10_000) => {
      const start = Date.now();
      while (Date.now() - start < max * slow) {
        await new Promise((r) => term.write("", r));
        if (test()) return true;
        await sleep(30);
      }
      return false;
    },
    type: async (text, delay = 12) => {
      for (const ch of text) {
        send(ch);
        await sleep(delay);
      }
    },
    run: async (command, quiet = 350) => {
      await win.type(command);
      await sleep(80);
      send("\r");
      await win.settle(quiet);
    },
    resize: (c, r) => {
      p.resize(c, r);
      term.resize(c, r);
    },
    waitExit: async (max = 8000) => {
      const start = Date.now();
      while (exit == null && Date.now() - start < max * slow) await sleep(25);
      return exit;
    },
    // what the close button does: the terminal goes away under the program
    close: () => {
      closed = true;
      p.destroy();
    },
    // colors and styles of every cell that shows something
    cells: () => {
      const b = term.buffer.active;
      const out = [];
      for (let y = 0; y < term.rows; y++) {
        const line = b.getLine(b.baseY + y);
        for (let x = 0; x < term.cols; x++) {
          const c = line?.getCell(x);
          if (c == null || c.getChars().trim() === "") continue;
          out.push(
            [
              y,
              x,
              c.getChars(),
              c.getFgColorMode(),
              c.getFgColor(),
              c.getBgColorMode(),
              c.getBgColor(),
              c.isBold(),
              c.isDim(),
              c.isUnderline(),
              c.isInverse(),
            ].join(" "),
          );
        }
      }
      return out;
    },
    dispose: () => {
      try {
        if (exit == null) p.kill("SIGKILL");
        p.destroy?.();
      } catch {
        // already closed
      }
    },
  };
  return win;
};

const rcFile = {
  zsh: ".zshrc",
  bash: ".bashrc",
  fish: ".config/fish/config.fish",
  pwsh: ".config/powershell/Microsoft.PowerShell_profile.ps1",
};
// a prompt that shows the exit code of the command before it
const statusPrompt = {
  zsh: "PROMPT='[%?] zsh %% '",
  bash: "PS1='[$?] bash \\$ '",
  fish: "function fish_prompt; printf '[%s] fish > ' \"$pipestatus\"; end\nfunction fish_greeting; end\nset -g fish_autosuggestion_enabled 0",
  pwsh: 'function prompt { "[$(if ($?) { 0 } else { "$LASTEXITCODE" })] pwsh > " }\nSet-PSReadLineOption -PredictionSource None',
};
const promptText = /\] (zsh|bash|fish|pwsh) [%$>] *$/;
const failWith = { zsh: "(exit 42)", bash: "(exit 42)", fish: "sh -c 'exit 42'", pwsh: "sh -c 'exit 42'" };

const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const historyFile = (shell, home) => path.join(home, shell === "zsh" ? ".zsh_history" : ".bash_history");
const appleTerminal = { TERM_PROGRAM: "Apple_Terminal", TERM_SESSION_ID: "11111111-2222-3333-4444-555555555555" };
const oldHistory = (shell, count) =>
  Array.from({ length: count }, (_, i) => (shell === "zsh" ? `: ${1700000000 + i}:0;echo from-an-older-session-${i}` : `echo from-an-older-session-${i}`)).join(
    "\n",
  ) + "\n";
const historyRecord = (shell, home) => {
  const text = read(historyFile(shell, home));
  return {
    linesInTheFile: text.split("\n").filter((l) => l.includes("from-an-older-session")).length,
    newCommandSaved: text.includes("new-canary"),
  };
};
// the settings of a history file, as people have them: none at all, a long one, and what oh-my-zsh sets
const historySettings = {
  zsh: {
    "no settings": "",
    "a long history": "HISTSIZE=100000\nSAVEHIST=100000",
    "oh-my-zsh": `[ -z "$HISTFILE" ] && HISTFILE="$HOME/.zsh_history"
[ "$HISTSIZE" -lt 50000 ] && HISTSIZE=50000
[ "$SAVEHIST" -lt 10000 ] && SAVEHIST=10000
setopt extended_history hist_expire_dups_first hist_ignore_dups hist_ignore_space hist_verify share_history`,
  },
  bash: { "a long history": "HISTSIZE=100000\nHISTFILESIZE=100000\nshopt -s histappend" },
};

const historyCases = (shell) =>
  Object.entries(historySettings[shell]).flatMap(([settings, rc]) =>
    [["", {}], ...(isMac ? [[" in Terminal.app", appleTerminal]] : [])].flatMap(([where, env]) => [
      {
        name: `history, ${settings}${where}`,
        shells: [shell],
        env,
        rc,
        files: (home) => fs.writeFileSync(historyFile(shell, home), oldHistory(shell, 3000)),
        session: async (win) => {
          win.send("\x1b[A");
          await win.settle();
          const up = win.line();
          win.send("\x15");
          await win.settle(200);
          await win.run("echo new-canary");
          await win.run("exit");
          return { arrowUp: up, code: await win.waitExit() };
        },
        after: (home) => historyRecord(shell, home),
      },
      {
        name: `history when the window is closed, ${settings}${where}`,
        shells: [shell],
        env,
        rc,
        files: (home) => fs.writeFileSync(historyFile(shell, home), oldHistory(shell, 3000)),
        session: async (win) => {
          await win.run("echo new-canary");
          const family = familyOf(win.pid);
          win.close();
          await sleep(3000);
          const left = processes();
          return { stillRunning: family.filter(({ pid }) => left.some((p) => p.pid === pid)).map(({ command }) => command) };
        },
        after: (home) => ({ ...historyRecord(shell, home), leftInTemp: fs.readdirSync(path.join(home, "tmp")).sort() }),
      },
    ]),
  );

const processes = () =>
  execFileSync("ps", ["-axwwo", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m) => m != null)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
// a process with all it started
const familyOf = (pid) => {
  const everything = processes();
  const family = everything.filter((p) => p.pid === pid);
  for (const member of family) family.push(...everything.filter((p) => p.ppid === member.pid));
  return family;
};

const all = ["zsh", "bash", "fish", "pwsh"];
const cases = [
  ...historyCases("zsh"),
  ...historyCases("bash"),
  ...[
    ["exit 3", async (win) => win.run("exit 3")],
    ["exit after a command that worked", async (win) => (await win.run("true"), await win.run("exit"))],
    ["Ctrl+D", async (win) => (await win.run("true"), win.send("\x04"))],
    ["exit after a command that failed", async (win, shell) => (await win.run(failWith[shell]), await win.run("exit"))],
  ].map(([what, end]) => ({
    name: `exit code of the tab: ${what}`,
    shells: all,
    session: async (win, shell) => {
      await end(win, shell);
      return { code: await win.waitExit() };
    },
  })),
  {
    name: "what the prompt shows after an error",
    shells: all,
    session: async (win, shell) => {
      await win.run(failWith[shell]);
      await win.run("echo fine");
      if (shell !== "pwsh") await win.run("false | true");
      return { screen: win.text() };
    },
  },
  {
    name: "a prompt command that reads the exit code",
    shells: ["bash", "zsh"],
    rc: { bash: "PROMPT_COMMAND='last=$?'\nPS1='[$last] bash \\$ '", zsh: "precmd() { last=$? }\nsetopt prompt_subst\nPROMPT='[$last] zsh %% '" },
    session: async (win, shell) => {
      await win.run(failWith[shell]);
      await win.run("echo fine");
      return { screen: win.text() };
    },
  },
  {
    name: "a prompt of two lines",
    shells: all,
    rc: {
      zsh: "PROMPT=$'~/a folder 50%% \\n[%?] zsh %% '",
      bash: "PS1='~/a folder 50% \\n[$?] bash \\$ '",
      fish: "function fish_prompt; echo '~/a folder 50% \\n'; echo; printf '[%s] fish > ' $status; end",
      pwsh: 'function prompt { "~/a folder 50% `n[$(if ($?) { 0 } else { 1 })] pwsh > " }',
    },
    session: async (win) => {
      await win.run("echo one");
      await win.run("echo two");
      return { screen: win.text() };
    },
  },
  {
    name: "hooks from the config run once",
    shells: ["zsh", "bash"],
    login: true,
    rc: {
      zsh: 'precmd_functions+=(qa_precmd)\nqa_precmd() { echo precmd >> ~/hooks }\npreexec_functions+=(qa_preexec)\nqa_preexec() { echo "preexec $1" >> ~/hooks }\nzshexit() { echo exit >> ~/hooks }',
      bash: "PROMPT_COMMAND='echo precmd >> ~/hooks'\ntrap 'echo exit >> ~/hooks' EXIT",
    },
    files: (home) => {
      fs.writeFileSync(path.join(home, ".zlogout"), "echo logout >> ~/hooks\n");
      fs.writeFileSync(path.join(home, ".bash_logout"), "echo logout >> ~/hooks\n");
      fs.writeFileSync(path.join(home, ".bash_profile"), ". ~/.bashrc\n");
    },
    session: async (win) => {
      await win.run("echo one");
      await win.run("exit");
      return { code: await win.waitExit() };
    },
    // (the logout file of bash belongs to the shell around thint, so it runs after the EXIT trap and not before it)
    after: (home, shell) => {
      const hooks = read(path.join(home, "hooks")).trim().split("\n");
      return { hooks: shell === "bash" ? hooks.sort() : hooks };
    },
  },
  {
    name: "colors after a resize",
    shells: all,
    session: async (win, shell) => {
      const colors =
        "\\033[38;2;255;100;7mtruecolor\\033[0m \\033[48;2;0;7;100mon blue\\033[0m \\033[38;5;208m256\\033[0m \\033[1;31mbold red\\033[0m \\033[2mdim\\033[0m \\033[4;7munder\\033[0m";
      await win.run(shell === "pwsh" ? `sh -c "printf '${colors}\\n'"` : `printf '${colors}\\n'`);
      win.resize(100, 30);
      await win.settle(700);
      return { cells: win.cells() };
    },
  },
  {
    name: "aliases, functions and options of the shell",
    shells: ["zsh", "bash"],
    rc: "alias qa_alias='echo hi'\nqa_function() { echo hi; }",
    session: async (win, shell) => {
      await win.run(
        shell === "zsh" ? "{ setopt; alias; print -l ${(ok)functions}; bindkey | wc -l } > ~/state" : "{ shopt; set -o; alias; declare -F; } > ~/state",
        700,
      );
      return {};
    },
    // thint's own helpers all start with __is_ (and bash-preexec, which bash needs for them, with __bp_)
    after: (home) => ({
      state: read(path.join(home, "state"))
        .split("\n")
        .filter((l) => !/__is_|__bp_|bash_preexec|^add-zsh-hook$|^declare -f (precmd|preexec)$/.test(l)),
    }),
  },
];

// What a plain shell has no part in: where terminalhinter starts and where it stays out. `wrong` says what is off.
const listOpen = (win) => (win.text().match(/╭/g) ?? []).length;
const typeAndCount = async (win) => {
  await win.type("cd ");
  await win.waitFor(() => listOpen(win) > 0, 3000);
  await win.settle(400);
  const lists = listOpen(win);
  win.send("\x15");
  await win.settle(300);
  return lists;
};
const checks = [
  {
    name: "tmux opened from a tab has a list of its own",
    shells: ["zsh", "bash", "fish"],
    needs: "tmux",
    files: (home) => fs.writeFileSync(path.join(home, ".bash_profile"), ". ~/.bashrc\n"),
    session: async (win, shell, { home }) => {
      const socket = `qa-${path.basename(home)}`;
      await win.run(`tmux -L ${socket} -f /dev/null new-session`, 1200);
      await win.waitFor(() => win.lines().some((l) => promptText.test(l)), 15_000);
      const lists = await typeAndCount(win);
      await win.run("exit", 800);
      const listsAfter = await typeAndCount(win);
      return { lists, listsAfter };
    },
    wrong: ({ lists, listsAfter }) => [lists !== 1 && `${lists} lists in tmux`, listsAfter !== 1 && `${listsAfter} lists back in the tab`],
  },
  {
    name: "a recorder in a tab (script) shows one list, not two",
    shells: ["zsh", "bash"],
    needs: "script",
    session: async (win, shell) => {
      await win.run(isMac ? `script -q /dev/null ${shell}` : `script -qc ${shell} /dev/null`, 1500);
      return { lists: await typeAndCount(win) };
    },
    wrong: ({ lists }) => [lists !== 1 && `${lists} lists`],
  },
  {
    name: "a shell started by hand in a tab stays a plain one",
    shells: ["zsh", "bash", "fish", "pwsh"],
    session: async (win, shell) => {
      const thintsBefore = familyOf(win.pid).length;
      await win.run(shell === "pwsh" ? "pwsh -NoLogo" : `${shell} `, 1200);
      const started = familyOf(win.pid).length - thintsBefore;
      await win.run(shell === "pwsh" ? '"answer-$env:ISTERM"' : "echo answer-$ISTERM");
      return { started, text: win.text() };
    },
    wrong: ({ started, text }) => [started !== 1 && `${started} processes more instead of one`, !/^answer-1/m.test(text) && `no answer:\n${text}`],
  },
  {
    name: "an app opened from a tab that is closed by now (code .) has the list in its terminals",
    shells: ["zsh", "bash", "fish", "pwsh"],
    session: async (win, shell, { home, env, flags }) => {
      await win.run("sh -c 'env > ~/env-of-the-tab'");
      await win.run("exit");
      await win.waitExit();
      const inherited = Object.fromEntries(
        read(path.join(home, "env-of-the-tab"))
          .split("\n")
          .filter((l) => /^ISTERM/.test(l))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
      );
      const next = openWindow(which(shell), flags, { env: { ...env, ...inherited }, cwd: home });
      try {
        await next.waitFor(() => next.lines().some((l) => promptText.test(l)), 15_000);
        await next.settle(500);
        return { inherited: Object.keys(inherited).sort().join(" "), lists: await typeAndCount(next), text: next.text() };
      } finally {
        next.dispose();
      }
    },
    wrong: ({ inherited, lists, text }) => [
      !/ISTERM_PID ISTERM_TTY/.test(inherited) && `the tab hands down only: ${inherited}`,
      lists !== 1 && `${lists} lists:\n${text}`,
    ],
  },
  {
    name: "a removed terminalhinter leaves a working shell",
    shells: ["zsh", "bash", "fish", "pwsh"],
    withoutThint: true,
    session: async (win) => {
      await win.run("echo still-here");
      return { text: win.text(), exit: win.exit() };
    },
    wrong: ({ text, exit }) => [exit != null && `the tab closed with ${exit}`, !/^still-here/m.test(text) && `no answer:\n${text}`],
  },
];

const setup = {
  startupLines: (shell, home) => {
    const init = path.join(home, ".local/share/terminalhinter/init", shell);
    const file = path.join(init, { zsh: "init.zsh", bash: "init.sh", fish: "init.fish", pwsh: "init.ps1" }[shell]);
    return shell === "pwsh"
      ? `if (Test-Path '${file}') { . '${file}' }`
      : shell === "fish"
      ? `test -f '${file}' && source '${file}'`
      : `[[ -f '${file}' ]] && source '${file}'`;
  },
};

const pathWithoutThint = (process.env.PATH ?? "")
  .split(":")
  .filter((dir) => !fs.existsSync(path.join(dir, "thint")))
  .join(":");

// one session, without terminalhinter or with it
const runSession = async (c, shell, withThint, { base, homeTemplate, shimDir }) => {
  const home = fs.mkdtempSync(path.join(base, "home-"));
  // a cheap copy where the disk can do it (the released binary brings 180 MB)
  if (withThint) fs.cpSync(homeTemplate, home, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  fs.mkdirSync(path.join(home, "tmp"), { recursive: true });
  c.files?.(home, shell);
  const rc = path.join(home, rcFile[shell]);
  fs.mkdirSync(path.dirname(rc), { recursive: true });
  const own = typeof c.rc === "string" ? c.rc : c.rc?.[shell] ?? "";
  fs.writeFileSync(rc, [withThint ? setup.startupLines(shell, home) : "", statusPrompt[shell], own, ""].join("\n"));
  const env = {
    HOME: home,
    USER: os.userInfo().username,
    LOGNAME: os.userInfo().username,
    SHELL: which(shell),
    PATH: c.withoutThint ? pathWithoutThint : `${shimDir}:${process.env.PATH}`,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: "en_US.UTF-8",
    LC_ALL: isMac ? "en_US.UTF-8" : "C.UTF-8",
    TMPDIR: path.join(home, "tmp") + "/",
    THINT_NO_UPDATE_CHECK: "1",
    THINT_NO_ATUIN: "1",
    THINT_NO_ZOXIDE: "1",
    ...(c.env ?? {}),
  };
  const flags = shell === "pwsh" ? ["-NoLogo"] : c.login ? ["-l"] : ["-i"];
  const win = openWindow(which(shell), flags, { env, cwd: home });
  try {
    if (!(await win.waitFor(() => win.lines().some((l) => promptText.test(l)), 25_000))) return { error: `no prompt; screen:\n${win.text()}` };
    await win.settle(500);
    const record = await c.session(win, shell, { home, env, flags });
    return { ...record, ...(c.after?.(home, shell) ?? {}) };
  } catch (e) {
    return { error: String(e?.stack ?? e) };
  } finally {
    win.dispose();
    if (!keep)
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // a shell may still be writing; the whole folder goes at the end
      }
  }
};

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const keep = args.includes("--keep");

// Terminal.app's own script now and then loses the last commands of a shell whose window is closed, and then the file is
// not cut to its length either (1000 lines, from /etc/zshrc): keeping them is no fault
const isSame = (plain, thint) => {
  const onlyPlainLostThem = plain.newCommandSaved === false && thint.newCommandSaved === true && thint.linesInTheFile > 900;
  const expected = onlyPlainLostThem ? { ...thint, newCommandSaved: false, linesInTheFile: plain.linesInTheFile } : thint;
  return JSON.stringify(plain) === JSON.stringify(expected);
};

const describe = (plain, thint) =>
  [...new Set([...Object.keys(plain), ...Object.keys(thint)])]
    .filter((k) => JSON.stringify(plain[k]) !== JSON.stringify(thint[k]))
    .map((k) => {
      const show = (v) => (Array.isArray(v) ? v.join("\n    ") : typeof v === "string" ? v.split("\n").join("\n    ") : JSON.stringify(v));
      if (Array.isArray(plain[k]) && Array.isArray(thint[k]) && plain[k].length > 12) {
        const missing = plain[k].filter((x) => !thint[k].includes(x)).slice(0, 12);
        const extra = thint[k].filter((x) => !plain[k].includes(x)).slice(0, 12);
        return `${k}: only in the plain shell:\n    ${show(missing)}\n  only with thint:\n    ${show(extra)}`;
      }
      return `${k}: plain shell:\n    ${show(plain[k])}\n  with thint:\n    ${show(thint[k])}`;
    })
    .join("\n  ");

const titleOf = (c) => (c.wrong != null ? c.name : `same as a plain shell: ${c.name}`);

// bin: the program and its arguments, as in run.mjs
export const compareSessions = async ({ bin, shells, only, jobs = 3, skip = () => false, onResult = () => {} }) => {
  const base = fs.mkdtempSync(path.join(process.env.QA_TMP ?? os.tmpdir(), "thint-same-"));
  const shimDir = path.join(base, "bin");
  const homeTemplate = path.join(base, "home-template");
  fs.mkdirSync(shimDir, { recursive: true });
  fs.mkdirSync(homeTemplate, { recursive: true });
  fs.writeFileSync(path.join(shimDir, "thint"), `#!/bin/sh\nexec ${bin.map((a) => `'${a}'`).join(" ")} "$@"\n`, { mode: 0o755 });
  execFileSync(bin[0], [...bin.slice(1), "reinit"], {
    cwd: repo,
    stdio: "ignore",
    env: { ...process.env, HOME: homeTemplate, XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined, THINT_NO_UPDATE_CHECK: "1" },
  });
  // the startup lines name the files in the home they were made for
  const initFolder = path.join(homeTemplate, ".local/share/terminalhinter/init");
  for (const file of fs.readdirSync(initFolder, { recursive: true }).map((f) => path.join(initFolder, f)))
    if (fs.statSync(file).isFile()) fs.writeFileSync(file, read(file).replaceAll(`'${homeTemplate}`, '"$HOME"\''));

  if (bin.length === 1)
    // the released binary starts through a link in the home folder: a removed one has none
    for (const c of checks)
      if (c.withoutThint) c.files = (home) => fs.rmSync(path.join(home, ".local/share/terminalhinter/bin"), { recursive: true, force: true });
  const todo = shells
    .filter((s) => which(s) !== "")
    .flatMap((shell) =>
      [...cases, ...checks]
        .filter((c) => c.shells.includes(shell) && (!only || new RegExp(only).test(c.name)) && (c.needs == null || which(c.needs) !== ""))
        .filter((c) => !skip(titleOf(c), shell))
        .map((c) => [c, shell]),
    );
  const results = [];
  const worker = async () => {
    for (let next = todo.shift(); next != null; next = todo.shift()) {
      const [c, shell] = next;
      const started = Date.now();
      const compareOnce = async () => {
        if (c.wrong != null) {
          const thint = await runSession(c, shell, true, { base, homeTemplate, shimDir });
          const wrong = thint.error != null ? [thint.error] : c.wrong(thint).filter(Boolean);
          return { plain: {}, thint, same: wrong.length === 0, wrong };
        }
        const [plain, thint] = await Promise.all([
          runSession(c, shell, false, { base, homeTemplate, shimDir }),
          runSession(c, shell, true, { base, homeTemplate, shimDir }),
        ]);
        return { plain, thint, same: plain.error == null && isSame(plain, thint) };
      };
      let r = await compareOnce();
      // a busy machine now and then loses a key: a difference has to show twice
      if (!r.same) r = await compareOnce();
      const result = {
        scenario: titleOf(c),
        shell,
        size: "80x24",
        ok: r.same,
        ms: Date.now() - started,
        failures: r.same ? [] : r.wrong ?? [r.plain.error != null ? `the plain shell itself failed: ${r.plain.error}` : describe(r.plain, r.thint)],
        plain: r.plain,
        thint: r.thint,
      };
      results.push(result);
      onResult(result);
    }
  };
  try {
    await Promise.all(Array.from({ length: jobs }, worker));
  } finally {
    if (!keep) fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    else process.stderr.write(`kept in ${base}\n`);
  }
  return results;
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bin = opt("bin", process.env.THINT_BIN);
  const results = await compareSessions({
    bin: bin != null ? [bin] : [process.execPath, path.join(repo, "build", "index.js")],
    shells: opt("shells", all.join(",")).split(","),
    only: opt("only"),
    jobs: Number(opt("jobs", "3")),
    onResult: (r) => {
      process.stdout.write(`${r.ok ? "✓" : "✗"} ${r.shell.padEnd(5)} ${r.scenario.replace("same as a plain shell: ", "")} (${(r.ms / 1000).toFixed(1)} s)\n`);
      if (!r.ok) process.stdout.write(`  ${r.failures.join("\n  ")}\n`);
      if (args.includes("--show"))
        process.stdout.write(`  plain ${JSON.stringify(r.plain).slice(0, 1500)}\n  thint ${JSON.stringify(r.thint).slice(0, 1500)}\n`);
    },
  });
  const out = opt("out");
  if (out) fs.writeFileSync(out, JSON.stringify({ results }, null, 1));
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(`${results.length - failed} of ${results.length} sessions are as they should be\n`);
  process.exit(failed > 0 ? 1 : 0);
}
