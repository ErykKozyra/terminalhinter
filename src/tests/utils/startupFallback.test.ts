// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// When thint cannot start (its files missing, a home folder it cannot write), the startup lines must leave a working
// shell instead of closing the new tab. When the session ends normally, the tab closes as before.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import pty from "node-pty";

import { getShellConfig, Shell, startupFailedExitCode } from "../../utils/shell.js";

const has = (program: string) => {
  try {
    execFileSync("sh", ["-c", `command -v ${program}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const unix = os.platform() !== "win32";
const shells = [
  { shell: Shell.Zsh, program: "zsh", rc: ".zshrc" },
  { shell: Shell.Bash, program: "bash", rc: ".bashrc" },
].filter((s) => unix && has(s.program));

const startTab = (program: string, home: string) =>
  new Promise<{ output: string; exited: boolean; code?: number }>((resolve) => {
    const env = { ...process.env, HOME: home, ZDOTDIR: home, PS1: "$ ", PROMPT: "$ " } as Record<string, string>;
    for (const name of Object.keys(env)) if (name.startsWith("ISTERM")) delete env[name];
    delete env.VSCODE_RESOLVING_ENVIRONMENT;
    const term = pty.spawn(program, program === "bash" ? ["--noprofile", "--rcfile", path.join(home, ".bashrc"), "-i"] : ["-i"], {
      cols: 80,
      rows: 24,
      cwd: home,
      env,
    });
    let output = "";
    let exited = false;
    let code: number | undefined;
    term.onData((data) => (output += data));
    term.onExit(({ exitCode }) => {
      exited = true;
      code = exitCode;
    });
    setTimeout(() => term.write("echo still-$((40+2))\r"), 1500);
    setTimeout(() => {
      if (!exited) term.kill();
      resolve({ output, exited, code });
    }, 3000);
  });

const describeShells = shells.length > 0 ? describe.each(shells) : describe.skip.each([{ shell: Shell.Zsh, program: "zsh", rc: ".zshrc" }]);

// its own code, a program that is not for this system or cannot be run, and one that was killed
const couldNotStart = [startupFailedExitCode, 126, 127, 137];
// the code matters: Terminal.app keeps a window that ended with an error open, VS Code shows a warning
const ended = [0, 1, 130];

describeShells("$program startup lines", ({ shell, program, rc }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `thint-start-${program}-`));
  const tabs = new Map<number, Awaited<ReturnType<typeof startTab>>>();

  // every tab with a home of its own, all at the same time: each takes three seconds
  beforeAll(async () => {
    await Promise.all(
      [...couldNotStart, ...ended].map(async (code) => {
        const home = path.join(root, String(code));
        const launcher = path.join(home, "fake-thint");
        fs.mkdirSync(home);
        fs.writeFileSync(launcher, `#!/bin/sh\necho launched\nexit ${code}\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(home, rc), `${getShellConfig(shell, launcher)}\necho rest-of-the-config\n`);
        tabs.set(code, await startTab(program, home));
      }),
    );
  }, 20_000);
  afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  test.each(couldNotStart)("thint that could not start (%i) leaves a working shell", (code) => {
    const { output, exited } = tabs.get(code)!;
    expect(output).toContain("launched");
    expect(output).toContain("rest-of-the-config");
    expect(output).toContain("still-42");
    expect(exited).toBe(false);
  });

  test.each(ended)("a session that ended with %i closes the tab with that code", (code) => {
    const { output, exited, code: tabCode } = tabs.get(code)!;
    expect(output).toContain("launched");
    expect(output).not.toContain("still-42");
    expect(exited).toBe(true);
    expect(tabCode).toBe(code);
  });
});
