// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import os from "node:os";
import { StringDecoder } from "node:string_decoder";
import ansi from "ansi-escapes";
import { Command } from "commander";

import log from "../utils/log.js";
import { Shell } from "../utils/shell.js";
import { resetToInitialState } from "../utils/ansi.js";
import { recordFailure } from "../utils/failure.js";
import { endTiming, incrementMetric, startTiming } from "../utils/performance.js";
import type { KeyPressEvent } from "./suggestionManager.js";
import { BatchScheduler } from "./batchScheduler.js";
import { SuggestionRenderer } from "./suggestionRenderer.js";
import { StdioProxy } from "./stdioProxy.js";
import { InputRouter } from "./inputRouter.js";

const writeOutput = (data: string) => {
  if (data.length === 0) return;
  log.debug({ msg: "writing data", data });
  incrementMetric("ui.stdoutBytes", Buffer.byteLength(data));
  process.stdout.write(data);
};

// how long the shell has to save its history once the window is closed
const hangUpTime = 2000;
// a pause between two keys long enough to press Cmd+K in
const pauseForShortcut = 250;

export const render = async (program: Command, shell: Shell, underTest: boolean, login: boolean, notice = "") => {
  const [isterm, { SuggestionManager }] = await Promise.all([import("../isterm/index.js"), import("./suggestionManager.js")]);
  // some terminals open with no size at all (0 x 0) and send the real one a moment later
  const term = await isterm.default.spawn(program, {
    shell,
    rows: process.stdout.rows || 24,
    cols: process.stdout.columns || 80,
    underTest,
    login,
    notice,
  });
  const suggestions = new SuggestionManager(term, shell);
  const renderer = new SuggestionRenderer(term, suggestions, writeOutput);
  let commandStateVersion = term.getCommandStateVersion();
  let backspaceEchoPending = false;
  let lastKeyAt = 0;

  const stdinStartedInRawMode = process.stdin.isRaw;
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const stdio = new StdioProxy({
    onCursorPositionReport: (data) => {
      const forShell = term.consumeCursorPositionQuery(data, () => {
        // drawn where the line was before the window got cleared
        if (renderer.hasVisibleSuggestions) renderer.repaint();
      });
      if (forShell) term.write(data);
    },
  });
  const handleInput = (data: Buffer | string) => stdio.handleInput(data);
  process.stdin.on("data", handleInput);
  writeOutput(ansi.clearTerminal);

  // The list may fail, the tab may not: after an error nobody expected the shell goes on without the list, its output
  // and the keys passed on as they are.
  let plain = false;
  const goPlain = (error: unknown) => {
    if (plain) return;
    plain = true;
    recordFailure(error);
    process.stdin.removeListener("data", handleInput);
    const decoder = new StringDecoder("utf8");
    process.stdin.on("data", (data: Buffer | string) => term.write(typeof data === "string" ? data : decoder.write(data)));
    if (renderer.hasVisibleSuggestions) writeOutput(ansi.eraseDown);
    writeOutput(stdio.takePendingOutput());
    term.bypass(writeOutput);
  };
  process.on("uncaughtException", goPlain);
  process.on("unhandledRejection", goPlain);

  const suggestionScheduler = new BatchScheduler(
    async () => {
      if (await suggestions.exec()) {
        renderer.renderSuggestionUpdate(backspaceEchoPending);
      }
    },
    (error) => log.debug({ msg: "suggestion update failed", error: error instanceof Error ? error.message : error }),
  );

  term.onBufferChange(async (bufferType) => {
    await renderer.handleBufferChange(bufferType);
    backspaceEchoPending = false;
  });

  term.onData((data) => {
    const dataTiming = startTiming();
    let shown = false;
    try {
      const output = stdio.handleOutput(data);
      renderer.renderPtyData(output, backspaceEchoPending);
      shown = true;

      if (term.isAlternateBuffer()) {
        commandStateVersion = term.getCommandStateVersion();
        backspaceEchoPending = false;
        return;
      }

      const nextCommandStateVersion = term.getCommandStateVersion();
      if (nextCommandStateVersion !== commandStateVersion) {
        commandStateVersion = nextCommandStateVersion;
        suggestions.invalidate();
        suggestionScheduler.request();
      }
      backspaceEchoPending = false;
    } catch (error) {
      if (!shown) writeOutput(data);
      goPlain(error);
    } finally {
      endTiming("ui.ptyData", dataTiming);
    }
  });

  const router = new InputRouter({
    term,
    suggestions,
    shell,
    hasVisibleSuggestions: () => renderer.hasVisibleSuggestions,
    requestSuggestions: () => suggestionScheduler.request(),
    onBackspaceEcho: () => {
      backspaceEchoPending = true;
    },
  });
  stdio.onKeypress((...keyPress: KeyPressEvent) => {
    const [, key] = keyPress;
    const now = Date.now();
    // consoles of Windows answer for themselves, and after Ctrl+D nobody may be left here to take the answer
    const { promptText, hasOutput } = term.getCommandState();
    if (now - lastKeyAt > pauseForShortcut && process.platform !== "win32" && process.stdout.isTTY && !key.ctrl && promptText != null && !hasOutput)
      writeOutput(term.askCursorPosition());
    lastKeyAt = now;
    try {
      router.handle(...keyPress);
    } catch (error) {
      goPlain(error);
      term.write(key.sequence);
    }
  });

  term.onExit(({ exitCode, signal }) => {
    process.stdin.removeListener("data", handleInput);
    writeOutput(stdio.dispose());
    if (process.stdin.isTTY && !stdinStartedInRawMode) process.stdin.setRawMode(false);
    process.stdout.write(resetToInitialState);
    process.exit(signal ? 128 + signal : exitCode);
  });

  // The window was closed: the shell hears about it at once and gets a moment to save its history. Without this the
  // signal ended thint on the spot, and the files of the session stayed behind.
  let hungUp = false;
  const hangUp = (signal: "SIGHUP" | "SIGTERM") => {
    if (hungUp) return;
    hungUp = true;
    setTimeout(() => process.exit(128 + os.constants.signals[signal]), hangUpTime);
    try {
      term.kill(process.platform === "win32" ? undefined : "SIGHUP");
    } catch {
      // the shell is gone already
    }
  };
  process.on("SIGHUP", () => hangUp("SIGHUP"));
  process.on("SIGTERM", () => hangUp("SIGTERM"));
  // a terminal that went away takes no more output
  process.stdout.on("error", () => hangUp("SIGHUP"));
  process.stdin.on("error", () => hangUp("SIGHUP"));
  if (process.stdin.isTTY) process.stdin.on("end", () => hangUp("SIGHUP"));

  process.stdout.on("resize", () => {
    const { columns, rows } = process.stdout;
    if (columns > 0 && rows > 0) renderer.resize(columns, rows);
  });
  suggestions.initialize();
};
