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
const openWindow = (cmd, args, { env, cwd, cols = 80, rows = 24, term: name = "xterm-256color" }) => {
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 5000 });
  const p = pty.spawn(cmd, args, { name, cols, rows, cwd, env });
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

// what the hooks of a config wrote down, without thint's own functions
const runThree = async (win) => {
  await win.run("echo one");
  await win.run("echo two | cat");
  await win.run("sh -c 'exit 7'");
  return {};
};
const hooksOf = (home) => ({
  hooks: read(path.join(home, "hooks"))
    .split("\n")
    // thint's own functions, and the hidden shell that lists the aliases
    .filter((l) => l !== "" && !/__is_|trap - DEBUG EXIT/.test(l)),
});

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
    shells: ["zsh", "bash", "fish"],
    login: true,
    rc: {
      zsh: 'precmd_functions+=(qa_precmd)\nqa_precmd() { echo precmd >> ~/hooks }\npreexec_functions+=(qa_preexec)\nqa_preexec() { echo "preexec $1" >> ~/hooks }\nzshexit() { echo exit >> ~/hooks }',
      bash: "PROMPT_COMMAND='echo precmd >> ~/hooks'\ntrap 'echo exit >> ~/hooks' EXIT",
      fish: ["fish_prompt", "fish_preexec", "fish_postexec", "fish_exit"]
        .map((event) => `function qa_${event} --on-event ${event}; echo "${event} $argv" >> ~/hooks; end`)
        .join("\n"),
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
    // how starship times commands in the bash of macOS
    name: "a DEBUG trap and a prompt command that take turns",
    shells: ["bash"],
    rc: `qa_debug() { [ "$qa_ready" = yes ] || return 0; qa_ready=no; echo "start $1" >> ~/hooks; }
trap 'qa_debug "$BASH_COMMAND"' DEBUG
qa_prompt() { echo end >> ~/hooks; qa_ready=yes; }
PROMPT_COMMAND=qa_prompt`,
    session: runThree,
    after: hooksOf,
  },
  {
    name: "bash-preexec from the config",
    shells: ["bash"],
    rc: `. '${path.join(here, "fixtures/bash-preexec.sh")}'
qa_preexec() { echo "preexec $1" >> ~/hooks; }
preexec_functions+=(qa_preexec)
qa_precmd() { echo "precmd $? \${BP_PIPESTATUS[*]}" >> ~/hooks; }
precmd_functions+=(qa_precmd)
qa_prompt_command() { echo "prompt command $?" >> ~/hooks; }
PROMPT_COMMAND="qa_prompt_command; $PROMPT_COMMAND"
trap 'echo "debug $BASH_COMMAND" >> ~/hooks' DEBUG`,
    session: runThree,
    after: hooksOf,
  },
  {
    name: "exit codes of a pipeline in the prompt",
    shells: ["bash"],
    rc: `PROMPT_COMMAND='qa_codes="$? \${PIPESTATUS[*]}"'\nPS1='[$qa_codes] bash \\$ '`,
    session: async (win) => {
      for (const command of ["false | true | (exit 3)", "(exit 4)", "! false | true", "echo fine"]) await win.run(command);
      return { screen: win.text() };
    },
  },
  {
    // an array is for bash 5.1 and newer; older ones run its first command only
    name: "several prompt commands",
    shells: ["bash"],
    rc: `qa_first() { qa_code=$?; echo "first $qa_code" >> ~/hooks; }
qa_second() { echo "second $?" >> ~/hooks; PS1="[$qa_code] bash \\$ "; }
PROMPT_COMMAND=(qa_first qa_second)`,
    session: async (win) => ({ ...(await runThree(win)), screen: win.text() }),
    after: hooksOf,
  },
  {
    name: "an exported prompt command and a second bash",
    shells: ["bash"],
    rc: `export PROMPT_COMMAND="qa_code=$?; \${PROMPT_COMMAND}"\nexport PS1`,
    session: async (win) => {
      await win.run("bash", 900);
      await win.run("echo inside");
      await win.run("bash --norc --noprofile", 900);
      await win.run("echo inside, too");
      return { screen: win.text() };
    },
  },
  ...[
    ["", {}],
    [" in tmux, in a folder behind a link", { term: "tmux-256color", cwd: "link to the project" }],
  ].map(([where, window]) => ({
    name: `the environment${where}`,
    shells: all,
    ...window,
    files: (home) => {
      fs.mkdirSync(path.join(home, "project"));
      fs.symlinkSync("project", path.join(home, "link to the project"));
    },
    session: async (win) => {
      await win.run("env > ~/env");
      // the folder, the mask, the limits, the signals that are ignored and the settings of the terminal
      await win.run("sh -c 'pwd; umask; ulimit -a; trap; stty -a' > ~/state");
      return {};
    },
    after: (home, shell) => ({
      env: read(path.join(home, "env"))
        .replaceAll(home, "~")
        .split("\n")
        // (macOS gives every program it starts the last one; PowerShell counts SHLVL up when it starts a program)
        .filter((l) => /^\w+=/.test(l) && !/^(ISTERM\w*|_|__CF_USER_TEXT_ENCODING)=/.test(l) && !(shell === "pwsh" && l.startsWith("SHLVL=")))
        .sort(),
      state: read(path.join(home, "state")).replaceAll(home, "~"),
    }),
  })),
  ...["export ZDOTDIR=~/.config/zsh", "ZDOTDIR=~/.config/zsh"].flatMap((line) =>
    [false, true].map((login) => ({
      name: `${line} in ~/.zshenv${login ? ", login shell" : ""}`,
      shells: ["zsh"],
      login,
      rcFile: ".config/zsh/.zshrc",
      rc: "qa_from_zshrc() { echo from-zshrc }\necho zshrc >> ~/hooks",
      files: (home) => {
        fs.writeFileSync(path.join(home, ".zshenv"), `echo zshenv >> ~/hooks\n${line}\nqa_from_zshenv() { echo from-zshenv }\n`);
        fs.mkdirSync(path.join(home, ".config/zsh"), { recursive: true });
        for (const file of ["zprofile", "zlogin", "zlogout"]) fs.writeFileSync(path.join(home, `.config/zsh/.${file}`), `echo ${file} >> ~/hooks\n`);
      },
      session: async (win) => {
        await win.run("{ typeset -p ZDOTDIR HISTFILE; qa_from_zshenv; qa_from_zshrc; env | grep ZDOTDIR; } > ~/state 2>&1");
        await win.run("exit");
        return { code: await win.waitExit() };
      },
      // the shell around the one with the list reads .zshenv and .zprofile too, before the startup lines
      after: (home) => ({ state: read(path.join(home, "state")).replaceAll(home, "~"), hooks: [...new Set(read(path.join(home, "hooks")).split("\n"))] }),
    })),
  ),
  {
    name: "set -u in the config",
    shells: ["zsh", "bash"],
    rc: { zsh: "setopt no_unset", bash: "set -u" },
    session: async (win, shell) => {
      await win.run(failWith[shell]);
      await win.run("cd /");
      await win.run("echo $qa_nothing");
      await win.run("echo fine");
      return { screen: win.text() };
    },
  },
  {
    name: "set -e in the config",
    shells: ["zsh", "bash"],
    rc: { zsh: "setopt err_exit", bash: "set -e" },
    session: async (win) => {
      await win.run("! true");
      await win.run("false || echo fine");
      const screen = win.text();
      await win.run("false");
      return { screen, code: await win.waitExit(3000) };
    },
  },
  {
    name: "Set-StrictMode in the profile",
    shells: ["pwsh"],
    rc: "Set-StrictMode -Version Latest",
    session: async (win, shell) => {
      await win.run(failWith[shell]);
      await win.run("cd /");
      await win.run("$qa_nothing");
      await win.run("echo fine");
      return { screen: win.text() };
    },
  },
  {
    name: "a prompt command nobody may change",
    shells: ["bash"],
    rc: "PROMPT_COMMAND='qa_code=$?'\nPS1='[$qa_code] bash \\$ '\nreadonly PROMPT_COMMAND",
    session: async (win) => {
      await runThree(win);
      return { screen: win.text() };
    },
  },
  {
    name: "a terminal that knows no escape codes (TERM=dumb)",
    shells: all,
    term: "dumb",
    session: async (win) => {
      await win.run("echo fine");
      return { screen: win.text() };
    },
  },
  {
    name: "a line that starts with a space and the history",
    shells: ["zsh", "bash", "fish"],
    rc: {
      zsh: "HISTFILE=~/.zsh_history\nHISTSIZE=1000\nSAVEHIST=1000\nsetopt hist_ignore_space",
      bash: "HISTCONTROL=ignoreboth",
    },
    session: async (win) => {
      await win.run(" echo qa-secret");
      await win.run("echo qa-public");
      await win.run("exit");
      return { code: await win.waitExit() };
    },
    after: (home, shell) => ({
      saved: read(shell === "fish" ? path.join(home, ".local/share/fish/fish_history") : historyFile(shell, home))
        .split("\n")
        .filter((l) => l.includes("qa-"))
        .map((l) => l.replace(/.*(echo.*)/, "$1")),
    }),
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
    // thint's own helpers all start with __is_
    after: (home) => ({
      state: read(path.join(home, "state"))
        .split("\n")
        .filter((l) => !/__is_|^add-zsh-hook$/.test(l)),
    }),
  },
];

// What a plain shell has no part in: where terminalhinter starts and where it stays out. `wrong` says what is off.
const listOpen = (win) => (win.text().match(/╭/g) ?? []).length;
const openAndClose = async (win) => {
  await win.type("cd ");
  await win.waitFor(() => listOpen(win) > 0, 3000);
  await win.settle(400);
  const lists = listOpen(win);
  const column = Math.max(...win.lines().map((l) => l.indexOf("╭")));
  win.send("\x15");
  await win.settle(300);
  return { lists, column };
};
const typeAndCount = async (win) => (await openAndClose(win)).lists;
const stillThere = ({ text, exit }) => [exit != null && `the tab closed with ${exit}`, !/^still-here/m.test(text) && `no answer:\n${text}`];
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
    // oh-my-zsh does it at every prompt
    name: "a prompt that names the tmux window has the list in its place",
    shells: ["zsh", "bash"],
    needs: "tmux",
    files: (home) => fs.writeFileSync(path.join(home, ".bash_profile"), ". ~/.bashrc\n"),
    rc: {
      zsh: `precmd() { [[ -z $qa_name ]] || print -n "\\ek$qa_name\\e\\\\" }`,
      bash: `PROMPT_COMMAND='[[ -z $qa_name ]] || printf "\\ek%s\\e\\\\" "$qa_name"'`,
    },
    session: async (win, shell, { home }) => {
      await win.run(`tmux -L qa-${path.basename(home)} -f /dev/null new-session`, 1200);
      await win.waitFor(() => win.lines().some((l) => promptText.test(l)), 15_000);
      const before = await openAndClose(win);
      await win.run("qa_name=a-long-name-for-a-window", 600);
      const after = await openAndClose(win);
      const text = win.text();
      await win.run("exit", 800);
      return { before, after, text };
    },
    wrong: ({ before, after, text }) => [
      (before.lists !== 1 || after.lists !== 1) && `${before.lists} and ${after.lists} lists`,
      before.column !== after.column && `the list is in column ${after.column}, not ${before.column}`,
      !text.includes("a-long-name-for-a") && `no window name:\n${text}`,
    ],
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
  // (PowerShell itself cannot read a line then)
  {
    name: "a temp folder that is not there does not matter",
    shells: ["zsh", "bash", "fish"],
    files: (home) => fs.rmdirSync(path.join(home, "tmp")),
    session: async (win) => ({ lists: await typeAndCount(win), text: win.text() }),
    wrong: ({ lists, text }) => [lists !== 1 && `${lists} lists:\n${text}`],
  },
  {
    name: "a removed terminalhinter leaves a working shell",
    shells: ["zsh", "bash", "fish", "pwsh"],
    withoutThint: true,
    session: async (win) => {
      await win.run("echo still-here");
      return { text: win.text(), exit: win.exit() };
    },
    wrong: stillThere,
  },
  // a binary for another processor, or one the system ends at once
  ...[126, 137].map((code) => ({
    name: `a terminalhinter that ends at once with ${code} leaves a working shell`,
    shells: ["zsh", "bash", "fish", "pwsh"],
    endsWith: code,
    session: async (win) => {
      await win.run("echo still-here");
      return { text: win.text(), exit: win.exit() };
    },
    wrong: stillThere,
  })),
];

const initFile = Object.fromEntries(
  Object.entries({ zsh: "init.zsh", bash: "init.sh", fish: "init.fish", pwsh: "init.ps1" }).map(([shell, file]) => [
    shell,
    path.join(".local/share/terminalhinter/init", shell, file),
  ]),
);
const startupLines = (shell, home) => {
  const file = path.join(home, initFile[shell]);
  return shell === "pwsh"
    ? `if (Test-Path '${file}') { . '${file}' }`
    : shell === "fish"
    ? `test -f '${file}' && source '${file}'`
    : `[[ -f '${file}' ]] && source '${file}'`;
};

const pathWithoutThint = (process.env.PATH ?? "")
  .split(":")
  .filter((dir) => !fs.existsSync(path.join(dir, "thint")))
  .join(":");

// one session, without terminalhinter or with it
const runSession = async (c, shell, withThint, { base, homeTemplate, shimDir, program }) => {
  const home = fs.mkdtempSync(path.join(base, "home-"));
  // a cheap copy where the disk can do it (the released binary brings 180 MB)
  if (withThint) fs.cpSync(homeTemplate, home, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  fs.mkdirSync(path.join(home, "tmp"), { recursive: true });
  c.files?.(home, shell);
  if (c.endsWith != null) {
    const broken = path.join(home, "broken/thint");
    fs.mkdirSync(path.dirname(broken));
    fs.writeFileSync(broken, `#!/bin/sh\nexit ${c.endsWith}\n`, { mode: 0o755 });
    // the startup lines of the released program start it from its own place, not from the PATH
    const init = path.join(home, initFile[shell]);
    if (program != null) fs.writeFileSync(init, read(init).replaceAll(fs.realpathSync(program), broken));
  }
  const rc = path.join(home, c.rcFile ?? rcFile[shell]);
  fs.mkdirSync(path.dirname(rc), { recursive: true });
  const own = typeof c.rc === "string" ? c.rc : c.rc?.[shell] ?? "";
  fs.writeFileSync(rc, [withThint ? startupLines(shell, home) : "", statusPrompt[shell], own, ""].join("\n"));
  const env = {
    HOME: home,
    USER: os.userInfo().username,
    LOGNAME: os.userInfo().username,
    SHELL: which(shell),
    PATH: c.withoutThint ? pathWithoutThint : `${c.endsWith != null ? path.join(home, "broken") + ":" : ""}${shimDir}:${process.env.PATH}`,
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
  const win = openWindow(which(shell), flags, { env, cwd: path.join(home, c.cwd ?? ""), term: c.term });
  try {
    if (!(await win.waitFor(() => win.lines().some((l) => promptText.test(l)), 25_000))) return { error: `no prompt; screen:\n${win.text()}` };
    await win.settle(500);
    const record = await c.session(win, shell, { home, env, flags });
    // an error that took the list away in the tab, written down for thint doctor
    const listOff = read(path.join(home, ".local/share/terminalhinter/log/last-failure.txt"));
    return { ...record, ...(c.after?.(home, shell) ?? {}), ...(listOff === "" ? {} : { listOff }) };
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
  const place = { base, homeTemplate, shimDir, program: bin.length === 1 ? bin[0] : undefined };
  const results = [];
  const worker = async () => {
    for (let next = todo.shift(); next != null; next = todo.shift()) {
      const [c, shell] = next;
      const started = Date.now();
      const compareOnce = async () => {
        if (c.wrong != null) {
          const thint = await runSession(c, shell, true, place);
          const wrong = thint.error != null ? [thint.error] : [...c.wrong(thint), thint.listOff && `the list went off: ${thint.listOff}`].filter(Boolean);
          return { plain: {}, thint, same: wrong.length === 0, wrong };
        }
        const [plain, thint] = await Promise.all([runSession(c, shell, false, place), runSession(c, shell, true, place)]);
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
