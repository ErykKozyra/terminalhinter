// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { getShellConfig, getShellSourceCommand, getZdotdir, insideSession, Shell } from "../../utils/shell.js";

afterAll(() => fs.rmSync(getZdotdir(), { recursive: true, force: true }));

test("zsh gets a new folder of its own for its startup files, closed to others", () => {
  const dir = getZdotdir();
  expect(path.dirname(dir)).toBe(os.tmpdir());
  expect(path.basename(dir)).toMatch(/^thint-zsh-.{6}$/);
  expect(dir).not.toContain(String(process.pid));
  if (process.platform !== "win32") expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  expect(getZdotdir()).toBe(dir);
});

describe("insideSession", () => {
  const here = "/dev/ttys004";
  const running = String(process.pid);
  // a number no process has
  const ended = "4194999";
  test.each<[string, NodeJS.ProcessEnv, string | undefined, boolean]>([
    ["a plain shell", {}, here, false],
    ["the tab itself", { ISTERM: "1", ISTERM_TTY: here, ISTERM_PID: running }, here, true],
    ["tmux or VS Code opened from the tab", { ISTERM: "1", ISTERM_TTY: "/dev/ttys001", ISTERM_PID: running }, here, false],
    ["the number of the terminal given out again after the tab was closed", { ISTERM: "1", ISTERM_TTY: here, ISTERM_PID: ended }, here, false],
    ["a session of an older version, or Windows", { ISTERM: "1" }, here, true],
    ["a command without a terminal", { ISTERM: "1", ISTERM_TTY: "/dev/ttys001", ISTERM_PID: running }, undefined, true],
  ])("%s", (_name, env, tty, inside) => {
    expect(insideSession(env, () => tty)).toBe(inside);
  });
});

// fish ran `thint` and closed itself whatever came back, so without thint on the PATH no tab could be opened
test.each([Shell.Fish, Shell.Pwsh])("%s looks for thint before it hands the tab over", (shell) => {
  expect(getShellConfig(shell)).toMatch(/command -q thint|Get-Command thint/);
});

describe("getShellSourceCommand", () => {
  test.each([
    [Shell.Bash, "~/.terminalhinter/init/bash/init.sh", "[ -f ~/.terminalhinter/init/bash/init.sh ] && source ~/.terminalhinter/init/bash/init.sh"],
    [
      Shell.Powershell,
      "~/.terminalhinter/init/powershell/init.ps1",
      "if ( Test-Path '~/.terminalhinter/init/powershell/init.ps1' -PathType Leaf ) { . ~/.terminalhinter/init/powershell/init.ps1 }",
    ],
    [
      Shell.Pwsh,
      "~/.terminalhinter/init/pwsh/init.ps1",
      "if ( Test-Path '~/.terminalhinter/init/pwsh/init.ps1' -PathType Leaf ) { . ~/.terminalhinter/init/pwsh/init.ps1 }",
    ],
    [Shell.Zsh, "~/.terminalhinter/init/zsh/init.zsh", "[[ -f ~/.terminalhinter/init/zsh/init.zsh ]] && source ~/.terminalhinter/init/zsh/init.zsh"],
    [Shell.Fish, "~/.terminalhinter/init/fish/init.fish", "test -f ~/.terminalhinter/init/fish/init.fish && source ~/.terminalhinter/init/fish/init.fish"],
    [
      Shell.Xonsh,
      "~/.terminalhinter/init/xonsh/init.xsh",
      'p"~/.terminalhinter/init/xonsh/init.xsh".exists() && source "~/.terminalhinter/init/xonsh/init.xsh"',
    ],
    [
      Shell.Nushell,
      "~/.terminalhinter/init/nu/init.nu",
      "if ( '~/.terminalhinter/init/nu/init.nu' | path exists ) { source ~/.terminalhinter/init/nu/init.nu }",
    ],
  ])("preserves the legacy %s command", (shell, initFilePath, expected) => {
    expect(getShellSourceCommand(shell, initFilePath)).toBe(expected);
  });

  test.each([
    [
      Shell.Bash,
      "/tmp/xdg home/terminalhinter/init/bash/init.sh",
      "[ -f '/tmp/xdg home/terminalhinter/init/bash/init.sh' ] && source '/tmp/xdg home/terminalhinter/init/bash/init.sh'",
    ],
    [
      Shell.Pwsh,
      "/tmp/xdg home/terminalhinter/init/pwsh/init.ps1",
      "if ( Test-Path '/tmp/xdg home/terminalhinter/init/pwsh/init.ps1' -PathType Leaf ) { . '/tmp/xdg home/terminalhinter/init/pwsh/init.ps1' }",
    ],
    [
      Shell.Zsh,
      "/tmp/xdg home/terminalhinter/init/zsh/init.zsh",
      "[[ -f '/tmp/xdg home/terminalhinter/init/zsh/init.zsh' ]] && source '/tmp/xdg home/terminalhinter/init/zsh/init.zsh'",
    ],
    [
      Shell.Fish,
      "/tmp/xdg home/terminalhinter/init/fish/init.fish",
      "test -f '/tmp/xdg home/terminalhinter/init/fish/init.fish' && source '/tmp/xdg home/terminalhinter/init/fish/init.fish'",
    ],
    [
      Shell.Xonsh,
      "/tmp/xdg home/terminalhinter/init/xonsh/init.xsh",
      'p"/tmp/xdg home/terminalhinter/init/xonsh/init.xsh".exists() && source "/tmp/xdg home/terminalhinter/init/xonsh/init.xsh"',
    ],
    [
      Shell.Nushell,
      "/tmp/xdg home/terminalhinter/init/nu/init.nu",
      'if ( "/tmp/xdg home/terminalhinter/init/nu/init.nu" | path exists ) { source "/tmp/xdg home/terminalhinter/init/nu/init.nu" }',
    ],
  ])("quotes an XDG path for %s", (shell, initFilePath, expected) => {
    expect(getShellSourceCommand(shell, initFilePath)).toBe(expected);
  });

  test("escapes shell-specific quote characters", () => {
    expect(getShellSourceCommand(Shell.Bash, "/tmp/user's config/init.sh")).toContain("'/tmp/user'\\''s config/init.sh'");
    expect(getShellSourceCommand(Shell.Pwsh, "/tmp/user's config/init.ps1")).toContain("'/tmp/user''s config/init.ps1'");
  });
});
