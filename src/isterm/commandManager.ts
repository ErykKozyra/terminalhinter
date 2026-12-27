// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import convert from "color-convert";
import { IBufferCell, IBufferLine, IMarker, Terminal } from "@xterm/headless";
import { getShellPromptRewrites, Shell } from "../utils/shell.js";
import log from "../utils/log.js";
import { endTiming, startTiming } from "../utils/performance.js";

const rightPromptLookbackWidth = 5;
const commandWhitespaceTerminationWidth = 4;
// a row of the command line with this much space in it does not go on in the row below
const rowEnd = /\s{8}/;
// unless what is on it cannot end there: a line break after && in a command from the history, or in one typed in fish
const goesOnBelow = /(?:&&|[|\\;{(]|\b(?:do|then|else|begin))$/;

type TerminalCommand = {
  promptStartMarker?: IMarker;
  promptEndMarker?: IMarker;
  promptEndX?: number;
  persistentOutput?: boolean;
} & CommandState;

// a command that ended with an error, what it printed and where it ran; the next prompt can offer a fix
export type Failure = { id: number; command: string; exitCode: number; output: string; cwd: string };

export type CommandState = {
  promptText?: string;
  commandText?: string;
  suggestionsText?: string;
  hasOutput?: boolean;
  cursorTerminated?: boolean;
};

export class CommandManager {
  #activeCommand: TerminalCommand;
  #terminal: Terminal;
  #acceptedCommandLines: Set<number>;
  #shell: Shell;
  #promptRewrites: boolean;
  #state: CommandState = {};
  #stateVersion = 0;
  #suspended = false;
  #lastRun?: { command: string; marker: IMarker; start?: IMarker; startX?: number };
  #lastCommand?: string; // the line of the last command run, as the shell finally drew it
  #lastFailure?: Failure;
  #failureMarker?: IMarker;
  #failureId = 0;
  #runCount = 0;

  constructor(terminal: Terminal, shell: Shell) {
    this.#terminal = terminal;
    this.#shell = shell;
    this.#activeCommand = {};
    this.#acceptedCommandLines = new Set();
    this.#promptRewrites = getShellPromptRewrites(shell);
    this.#terminal.buffer.onBufferChange((buffer) => {
      this.#suspended = buffer.type === "alternate";
      this._syncStateSnapshot();
    });

    this.#terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
      if (params.at(0) == 3 || params.at(0) == 2) {
        this.handleClear();
      }
      return false;
    });
  }
  handlePromptStart() {
    if (this.#suspended) return;
    this.#activeCommand = { promptStartMarker: this.#terminal.registerMarker(0), hasOutput: false, cursorTerminated: false };
    this._syncStateSnapshot();
  }

  handlePromptEnd() {
    if (this.#suspended) return;
    if (this.#hasBeenAccepted()) {
      this.#activeCommand = {};
      this._syncStateSnapshot();
      return;
    }

    this.#activeCommand.promptEndMarker = this.#terminal.registerMarker(0);
    if (this.#activeCommand.promptEndMarker?.line === this.#terminal.buffer.active.baseY + this.#terminal.buffer.active.cursorY) {
      this.#activeCommand.promptEndX = this.#terminal.buffer.active.cursorX;
    }

    const promptLine = this.#terminal.buffer.active.getLine(this.#activeCommand.promptEndMarker?.line ?? 0);

    if (promptLine == null) return;
    const promptLineText = promptLine?.translateToString(true);
    this.#activeCommand.promptText = promptLineText;

    const hasRightPrompt = Array.from({ length: rightPromptLookbackWidth })
      .map((_, i) => promptLine?.length - 1 - i)
      .some((x) => promptLine.getCell(x)?.getChars().trim() != "");
    if (hasRightPrompt) {
      const whitespace = " ".repeat(commandWhitespaceTerminationWidth);
      const whitespaceIdx = promptLineText.indexOf(whitespace);
      if (whitespaceIdx != -1) {
        this.#activeCommand.promptText = promptLineText.substring(0, whitespaceIdx + 1);
        // With the prompt on the right behind the cursor, the cursor is where the command starts. The run of spaces
        // starts sooner when the prompt itself ends in two of them, and then every command began with a space.
        const endX = this.#activeCommand.promptEndX;
        if (endX == null || promptLine.translateToString(true, endX).trim() === "") this.#activeCommand.promptEndX = whitespaceIdx + 1;
      }
    }
    this._syncStateSnapshot();
  }

  #hasBeenAccepted() {
    const commandLine = this.#activeCommand.promptStartMarker?.line ?? -1;
    const hasBeenAccepted = this.#acceptedCommandLines.has(commandLine) && commandLine != -1;
    return this.#promptRewrites && hasBeenAccepted; // this is a prompt + command that was accepted and is now being re-written by the shell for display purposes (e.g. nu)
  }

  handleClear() {
    this.handlePromptStart();
    this.#acceptedCommandLines.clear();
  }

  private _getFgPaletteColor(cell: IBufferCell | undefined): number | undefined {
    if (cell?.isFgDefault()) return 0;
    if (cell?.isFgPalette()) return cell.getFgColor();
    if (cell?.isFgRGB()) return convert.hex.ansi256(cell.getFgColor().toString(16).padStart(6, "0"));
  }

  private _isSuggestion(cell: IBufferCell | undefined): boolean {
    const color = this._getFgPaletteColor(cell);
    const dim = (cell?.isDim() ?? 0) > 0;
    const italic = (cell?.isItalic() ?? 0) > 0;
    const dullColor = color == 8 || color == 7 || (color ?? 0) > 235 || (color == 15 && dim);
    const dimItalic = dim || italic;
    if (this.#shell == Shell.Pwsh || this.#shell == Shell.Powershell) {
      return dimItalic;
    }
    return dullColor;
  }

  getState(): CommandState {
    return this.#state;
  }

  // how many lines were run so far
  getRunCount(): number {
    return this.#runCount;
  }

  getStateVersion(): number {
    return this.#stateVersion;
  }

  // the rows of the command line above the one with the cursor: a line longer than the window, or with line breaks in it
  getRowsAboveCursor(): number {
    const { promptEndMarker: start, promptText, hasOutput } = this.#activeCommand;
    if (this.#suspended || start == null || start.isDisposed || promptText == null || hasOutput) return 0;
    const { baseY, cursorY } = this.#terminal.buffer.active;
    return Math.min(Math.max(baseY + cursorY - start.line, 0), cursorY);
  }

  private _syncStateSnapshot(): void {
    const state = this.#suspended
      ? {}
      : {
          promptText: this.#activeCommand.promptText,
          commandText: this.#activeCommand.commandText,
          suggestionsText: this.#activeCommand.suggestionsText,
          hasOutput: this.#activeCommand.hasOutput,
          cursorTerminated: this.#activeCommand.cursorTerminated,
        };
    if (
      state.promptText !== this.#state.promptText ||
      state.commandText !== this.#state.commandText ||
      state.suggestionsText !== this.#state.suggestionsText ||
      state.hasOutput !== this.#state.hasOutput ||
      state.cursorTerminated !== this.#state.cursorTerminated
    ) {
      this.#state = state;
      this.#stateVersion += 1;
    }
  }

  clearActiveCommand() {
    if (this.#suspended) return;
    this.#runCount += 1;
    const text = this.#activeCommand.commandText?.trim();
    if (text) {
      this.#lastRun?.marker.dispose();
      const marker = this.#terminal.registerMarker(0);
      const start = this.#activeCommand.promptEndMarker;
      this.#lastRun = marker == null ? undefined : { command: text, marker, start, startX: this.#activeCommand.promptEndX };
      this.#lastCommand = text;
    }
    this.#acceptedCommandLines.add(this.#activeCommand.promptEndMarker?.line ?? -1);
    this.#activeCommand = {};
    this._syncStateSnapshot();
  }

  // The shell reports the exit code before it draws the next prompt, so the lines between the command and the
  // cursor are what the command printed. Exit codes 130 and 148 are Ctrl+C and Ctrl+Z, not errors.
  handleExitStatus(code: number, cwd: string) {
    const run = this.#lastRun;
    this.#lastRun = undefined;
    if (run == null || this.#suspended) return;
    run.command = this._finalCommandText(run);
    this.#lastCommand = run.command;
    if (code === 0 || code === 130 || code === 148 || Number.isNaN(code) || run.marker.isDisposed) {
      this.#lastFailure = undefined;
      this.#failureMarker?.dispose();
      this.#failureMarker = undefined;
      run.marker.dispose();
      return;
    }
    // The output is read when someone asks for it, not now: under Windows ConPTY the markers can arrive before the
    // text they follow is drawn, so at this point the rows of the output may still be empty.
    this.#failureMarker?.dispose();
    this.#failureMarker = run.marker;
    this.#lastFailure = { id: ++this.#failureId, command: run.command, exitCode: code, output: "", cwd };
  }

  // Windows ConPTY can draw the last letters typed after Enter was already pressed (`git log -n 2` typed fast showed
  // as `git log -n` at that moment): once the command ended, its rows say what really ran. Only a longer reading of
  // the same start is taken, so a prompt on the right side of the line never gets into it.
  private _finalCommandText(run: { command: string; marker: IMarker; start?: IMarker; startX?: number }): string {
    if (process.platform !== "win32" || run.start == null || run.start.isDisposed || run.marker.isDisposed) return run.command;
    const buffer = this.#terminal.buffer.active;
    let text = "";
    for (let y = run.start.line; y <= run.marker.line && y - run.start.line < 20; y++) {
      const line = buffer.getLine(y);
      if (line == null) break;
      if (y > run.start.line && !line.isWrapped) break;
      text += line.translateToString(true, y === run.start.line ? run.startX ?? 0 : 0);
    }
    text = text.trim();
    return text.length > run.command.length && text.startsWith(run.command) && !/\s{3,}/.test(text.slice(run.command.length)) ? text : run.command;
  }

  getLastCommand(): string | undefined {
    return this.#lastCommand;
  }

  // the rows between the failed command and the prompt after it
  private _failureOutput(marker: IMarker): string {
    const buffer = this.#terminal.buffer.active;
    const promptLine = this.#activeCommand.promptStartMarker?.line;
    const end = promptLine != null && promptLine > marker.line ? promptLine : buffer.baseY + buffer.cursorY;
    const lines: string[] = [];
    for (let y = Math.max(marker.line + 1, end - 200); y < end; y++) {
      const line = buffer.getLine(y);
      // a line the terminal wrapped belongs to the one above: git's hint stays one command in a narrow window
      if (line?.isWrapped && lines.length > 0) lines[lines.length - 1] += line.translateToString(true);
      else lines.push(line?.translateToString(true) ?? "");
    }
    return lines.slice(-80).join("\n");
  }

  getLastFailure(): Failure | undefined {
    const failure = this.#lastFailure;
    const marker = this.#failureMarker;
    if (failure == null) return;
    if (marker != null && !marker.isDisposed) failure.output = this._failureOutput(marker);
    return failure;
  }

  private _getCommandLines(): IBufferLine[] {
    const lines = [];
    let lineY = this.#activeCommand.promptEndMarker!.line;
    let line = this.#terminal.buffer.active.getLine(this.#activeCommand.promptEndMarker!.line);
    const absoluteY = this.#terminal.buffer.active.baseY + this.#terminal.buffer.active.cursorY;
    for (; lineY < this.#terminal.buffer.active.baseY + this.#terminal.rows; ) {
      if (line) lines.push(line);

      lineY += 1;
      line = this.#terminal.buffer.active.getLine(lineY);

      const lineWrapped = line?.isWrapped;
      const cursorWrapped = absoluteY > lineY - 1;
      const wrapped = lineWrapped || cursorWrapped;

      if (!wrapped) break;
    }

    return lines;
  }

  private _getCommandText(commandLines: IBufferLine[]): { suggestion: string; preCursorCommand: string; postCursorCommand: string } {
    const absoluteY = this.#terminal.buffer.active.baseY + this.#terminal.buffer.active.cursorY;
    const cursorLine = Math.max(absoluteY - this.#activeCommand.promptEndMarker!.line, 0);

    let preCursorCommand = "";
    let postCursorCommand = "";
    let suggestion = "";
    const whitespace = " ".repeat(commandWhitespaceTerminationWidth);
    for (const [y, line] of commandLines.entries()) {
      const startX = y == 0 ? this.#activeCommand.promptEndX ?? this.#activeCommand.promptText?.length ?? 0 : 0;
      for (let x = startX; x < this.#terminal.cols; x++) {
        if (postCursorCommand.endsWith(whitespace)) break; // assume that a command that ends with 4 spaces is terminated, avoids capturing right prompts

        const cell = line.getCell(x);
        if (cell == null || cell.getWidth() === 0) continue; // the second half of a wide character
        // the last column stays empty when the next character is a wide one, that is no space somebody typed
        const below = commandLines[y + 1];
        if (x === this.#terminal.cols - 1 && cell.getChars() === "" && below?.isWrapped && below.getCell(0)?.getWidth() === 2) continue;
        const chars = cell.getChars() == "" ? " " : cell.getChars();

        const beforeCursor = y < cursorLine || (y == cursorLine && x < this.#terminal.buffer.active.cursorX);
        // ghost text from autosuggestions only ever sits after the cursor; whatever is before it was typed, whatever
        // color a syntax highlighter gave it
        const isCommand = beforeCursor || (!this._isSuggestion(cell) && suggestion.length == 0);
        if (isCommand && beforeCursor) {
          preCursorCommand += chars;
        } else if (isCommand) {
          postCursorCommand += chars;
        } else {
          suggestion += chars;
        }
      }
    }

    log.debug({ msg: "command text", preCursorCommand, postCursorCommand, suggestion });
    return { suggestion, preCursorCommand, postCursorCommand };
  }

  private _getCommandOutputStatus(commandLines: number): boolean {
    const outputLineY = this.#activeCommand.promptEndMarker!.line + commandLines;
    const maxLineY = this.#terminal.buffer.active.baseY + this.#terminal.rows;
    if (outputLineY >= maxLineY) return false;

    const line = this.#terminal.buffer.active.getLine(outputLineY);
    let cell = undefined;
    for (let i = 0; i < this.#terminal.cols; i++) {
      cell = line?.getCell(i, cell);
      if (cell?.getChars() != "") {
        return true;
      }
    }
    return false;
  }

  // Between the line and the cursor there can be rows of something else: fzf after Ctrl+R, the search of the shell
  // itself. A line longer than the window has a row full to its edge (a space there is not always drawn) before the next.
  private _goesOnToCursor(): boolean {
    const { active } = this.#terminal.buffer;
    const start = this.#activeCommand.promptEndMarker!.line;
    for (let y = start + 1; y <= active.baseY + active.cursorY; y++) {
      if (active.getLine(y)?.isWrapped) continue;
      const above = (active.getLine(y - 1)?.translateToString(false, y - 1 === start ? this.#activeCommand.promptEndX ?? 0 : 0) ?? "").trimStart();
      const gap = above.search(rowEnd);
      if (above === "" || (gap >= 0 && !goesOnBelow.test(above.slice(0, gap)))) return false;
    }
    return true;
  }

  termSync() {
    const syncTiming = startTiming();
    try {
      if (this.#suspended) {
        this._syncStateSnapshot();
        return;
      }
      if (this.#activeCommand.promptEndMarker == null || this.#activeCommand.promptStartMarker == null) {
        return;
      }

      const globalCursorPosition = this.#terminal.buffer.active.baseY + this.#terminal.buffer.active.cursorY;

      if (this.#activeCommand.promptStartMarker.isDisposed || this.#activeCommand.promptEndMarker.isDisposed) {
        log.debug({ msg: "markers disposed, re-registering" });
        this.#activeCommand.promptStartMarker = this.#terminal.registerMarker(0);
        this.#activeCommand.promptEndMarker = this.#terminal.registerMarker(0);
      }

      // if the prompt is set, now parse out the values from the terminal
      if (this.#activeCommand.promptText != null) {
        const commandLines = this._getCommandLines();
        const goesOn = this._goesOnToCursor();
        const hasOutput = !goesOn || this._getCommandOutputStatus(commandLines.length);

        if (goesOn && !(this.#activeCommand.persistentOutput && hasOutput)) {
          const { suggestion, preCursorCommand, postCursorCommand } = this._getCommandText(commandLines);
          this.#activeCommand.suggestionsText = suggestion;
          this.#activeCommand.commandText = preCursorCommand + postCursorCommand.trimEnd();
          this.#activeCommand.cursorTerminated = postCursorCommand.trim() == "";
        }

        this.#activeCommand.persistentOutput = this.#activeCommand.hasOutput && hasOutput;
        this.#activeCommand.hasOutput = hasOutput;
      }

      this._syncStateSnapshot();
      log.debug({
        msg: "cmd manager state",
        ...this.#activeCommand,
        promptEndMarker: this.#activeCommand.promptEndMarker?.line,
        promptStartMarker: this.#activeCommand.promptStartMarker?.line,
        cursorX: this.#terminal.buffer.active.cursorX,
        cursorY: globalCursorPosition,
      });
    } finally {
      endTiming("commandManager.termSync", syncTiming);
    }
  }
}
