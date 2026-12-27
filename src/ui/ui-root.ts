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
import { cursorPositionReport, StdioProxy } from "./stdioProxy.js";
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
// how long the end of the session waits for the answer to thint's own question, so that the next shell does not get it
const lastAnswerTime = 250;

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
  // after an error nobody expected the shell goes on without the list
  let plain = false;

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
  let takeInput = (data: Buffer | string) => stdio.handleInput(data);
  const handleInput = (data: Buffer | string) => takeInput(data);
  process.stdin.on("data", handleInput);
  writeOutput(ansi.clearTerminal);

  // The list may fail, the tab may not: the output of the shell and the keys are passed on as they are.
  const goPlain = (error: unknown) => {
    if (plain) return;
    plain = true;
    recordFailure(error);
    const decoder = new StringDecoder("utf8");
    takeInput = (data) => {
      const keys = typeof data === "string" ? data : decoder.write(data);
      // the answer to thint's own question from before the error is nothing somebody typed
      term.write(term.waitsForAnswer() ? keys.replace(cursorPositionReport, (report) => (term.consumeCursorPositionQuery(report) ? report : "")) : keys);
    };
    if (renderer.hasVisibleSuggestions) writeOutput(ansi.eraseDown);
    renderer.stop();
    writeOutput(stdio.takePendingOutput());
    term.bypass(writeOutput);
  };
  process.on("uncaughtException", goPlain);
  process.on("unhandledRejection", goPlain);

  const suggestionScheduler = new BatchScheduler(
    async () => {
      if (!plain && (await suggestions.exec()) && !plain) {
        renderer.renderSuggestionUpdate(backspaceEchoPending);
      }
    },
    (error) => log.debug({ msg: "suggestion update failed", error: error instanceof Error ? error.message : error }),
  );

  term.onBufferChange(async (bufferType) => {
    if (plain) return;
    await renderer.handleBufferChange(bufferType);
    backspaceEchoPending = false;
  });

  term.onData((data) => {
    if (plain) return;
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
    // Consoles of Windows answer for themselves. After Enter or Ctrl+D nobody may be left here to take the answer: the
    // shell this one was started from had it on its line after `exit`. The key after Enter asks then.
    const { promptText, hasOutput } = term.getCommandState();
    const isEnter = key.name === "return" || key.name === "enter";
    if (now - lastKeyAt > pauseForShortcut && process.platform !== "win32" && process.stdout.isTTY && !key.ctrl && !isEnter && promptText != null && !hasOutput)
      writeOutput(term.askCursorPosition());
    if (!isEnter) lastKeyAt = now;
    try {
      router.handle(...keyPress);
    } catch (error) {
      goPlain(error);
      term.write(key.sequence);
    }
  });

  term.onExit(({ exitCode, signal }) => {
    process.stdin.removeListener("data", handleInput);
    const leave = () => {
      writeOutput(stdio.dispose());
      if (process.stdin.isTTY && !stdinStartedInRawMode) process.stdin.setRawMode(false);
      process.stdout.write(resetToInitialState);
      process.exit(signal ? 128 + signal : exitCode);
    };
    if (!term.waitsForAnswer()) return leave();
    process.stdin.once("data", leave);
    setTimeout(leave, lastAnswerTime);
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
  // a terminal that went away takes no more output; for a command (thint theme --list | head) this was an error to throw
  process.stdout.removeAllListeners("error");
  process.stdout.on("error", () => hangUp("SIGHUP"));
  process.stdin.on("error", () => hangUp("SIGHUP"));
  if (process.stdin.isTTY) process.stdin.on("end", () => hangUp("SIGHUP"));

  const fitWindow = () => {
    const { columns, rows } = process.stdout;
    if (columns > 0 && rows > 0) (plain ? term : renderer).resize(columns, rows);
  };
  process.stdout.on("resize", fitWindow);
  // a window can get its real size while the shell is starting
  if (process.stdout.columns !== term.cols || process.stdout.rows !== term.rows) fitWindow();
  suggestions.initialize();
};
