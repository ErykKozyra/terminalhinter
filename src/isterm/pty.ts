// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { EventEmitter } from "node:events";
import process from "node:process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { Unicode11Addon } from "@xterm/addon-unicode11";

import pty from "node-pty";
import type { IPty, IEvent } from "node-pty";
import { getZdotdir, Shell, startupFailedExitCode } from "../utils/shell.js";
import { IsTermOscPs, IstermOscPt, IstermPromptStart, IstermPromptEnd } from "../utils/ansi.js";
import { createShellEnvFile, readShellEnvFile } from "../utils/shellEnv.js";
import xterm from "@xterm/headless";
import type { IBuffer, IBufferCell } from "@xterm/xterm";

interface ICellData extends IBufferCell {
  extended: { underlineStyle: number };
  hasExtendedAttrs(): number;
}
import { CommandManager, CommandState, Failure } from "./commandManager.js";
import log from "../utils/log.js";
import { gitBashPath } from "../utils/shell.js";
import * as ansi from "../utils/ansi.js";
import { Command } from "commander";
import which from "which";
import { shellResourcesPath } from "../utils/constants.js";
import { endTiming, startTiming } from "../utils/performance.js";

const ISTermOnDataEvent = "data";
const ISTermOnBufferChangeEvent = "bufferChange";
type BufferType = "active" | "normal";

type ISTermOptions = {
  env?: { [key: string]: string | undefined };
  rows: number;
  cols: number;
  shell: Shell;
  shellArgs?: string[];
  underTest: boolean;
  login: boolean;
  notice?: string;
};

// Who asked the terminal for the cursor position: a program in the shell, or thint itself, which keeps the row it had
// the cursor on at that moment and the state that must not change until the answer comes
type CursorQuery = { at: number; own?: { row: number; baseY: number; run: number } };
// how long thint waits for the answer to its own question, and how long an unanswered one of a program can be in front
const ownAnswerTime = 2000;
const programAnswerTime = 5000;

export type ISTermPatch = {
  startX: number;
  length: number;
  data: string;
};

// cmd and Git Bash report a folder under TEMP by its short name (C:\Users\RUNNER~1\...), git and PowerShell by the
// long one: the long name everywhere, or a path from git would not be seen as being inside the current folder
const longNames = new Map<string, string>();
const longPathName = (cwd: string): string => {
  if (!cwd.includes("~")) return cwd;
  let long = longNames.get(cwd);
  if (long == null) {
    try {
      long = fs.realpathSync.native(cwd);
    } catch {
      long = cwd;
    }
    if (longNames.size > 200) longNames.clear();
    longNames.set(cwd, long);
  }
  return long;
};

// The folder under the name the shell outside has for it: with a home folder behind a link the prompt of the shell inside
// showed the whole real path instead of ~.
export const startFolder = (named: string | undefined = process.env.PWD): string => {
  const cwd = process.cwd();
  if (process.platform === "win32" || named == null || !path.isAbsolute(named)) return cwd;
  try {
    return fs.realpathSync(named) === fs.realpathSync(cwd) ? named : cwd;
  } catch {
    return cwd;
  }
};

// The programs in the shell talk to the terminal outside, so they get its name: with xterm-256color in tmux, Home and
// End from the terminal database were the wrong keys.
const terminalName = (): string => {
  const name = process.env.TERM;
  return process.platform === "win32" || name == null || name === "" || name === "dumb" ? "xterm-256color" : name;
};

// tmux and screen take ESC k as the start of a window name, everyone else prints what follows it
const hasWindowNames = (): boolean => process.env.TMUX != null || process.env.STY != null || /^(tmux|screen)/.test(process.env.TERM ?? "");

// A color goes back to the terminal the way the program gave it: one of the 16 that belong to the theme, one of the
// 256, or the exact RGB value. base: 30 for text, 40 for the background.
const colorCode = (mode: number, color: number, base: 30 | 40): string => {
  if (mode === 0x1000000) return String(color < 8 ? base + color : base + 60 + color - 8);
  if (mode === 0x2000000) return `${base + 8};5;${color}`;
  return `${base + 8};2;${(color >> 16) & 255};${(color >> 8) & 255};${color & 255}`;
};

export class ISTerm implements IPty {
  readonly pid: number;
  cols: number;
  rows: number;
  readonly process: string;
  readonly handleFlowControl = false;
  readonly onData: IEvent<string>;
  readonly onBufferChange: IEvent<"normal" | "alternate">;
  readonly onExit: IEvent<{ exitCode: number; signal?: number }>;
  shellBuffer?: string;
  cwd: string = "";
  cursorHidden: boolean = false;
  cursorShift: number = 0;

  readonly #pty: IPty;
  readonly #ptyEmitter: EventEmitter;
  readonly #term: xterm.Terminal;
  readonly #commandManager: CommandManager;
  readonly #shell: Shell;
  #pendingData: string[] = [];
  #outgoing = "";
  #cursorQueries: CursorQuery[] = [];
  // given to the virtual terminal, not shown yet
  #unparsed: string[] = [];
  readonly #windowNames = hasWindowNames();
  #heldEscape = "";
  #bypass?: (data: string) => void;
  readonly #envFile: string | undefined;

  constructor({ shell, cols, rows, env, shellTarget, shellArgs, underTest, login, notice }: ISTermOptions & { shellTarget: string }) {
    this.#envFile = createShellEnvFile();
    // forward slashes, so Git Bash on Windows can write to it too
    const envFileForShell = this.#envFile == null ? {} : { ISTERM_ENV_FILE: this.#envFile.replaceAll("\\", "/") };
    this.#pty = pty.spawn(shellTarget, shellArgs ?? [], {
      name: terminalName(),
      cols,
      rows,
      cwd: startFolder(),
      env: { ...convertToPtyEnv(shell, underTest, login), ...envFileForShell, ...env },
      useConpty: true,
      useConptyDll: true,
    });
    this.pid = this.#pty.pid;
    this.cols = this.#pty.cols;
    this.rows = this.#pty.rows;
    this.process = this.#pty.process;

    const unicode11Addon = new Unicode11Addon();
    this.#term = new xterm.Terminal({ allowProposedApi: true, rows, cols });
    this.#term.loadAddon(unicode11Addon);
    this.#term.unicode.activeVersion = "11";
    this.#term.parser.registerCsiHandler({ final: "n" }, (params) => {
      if (params.at(0) === 6) this.#cursorQueries.push({ at: Date.now() });
      return false;
    });
    this.#term.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
      if (params.at(0) === 6) this.#cursorQueries.push({ at: Date.now() });
      return false;
    });

    this.#ptyEmitter = new EventEmitter();
    this.#term.parser.registerOscHandler(IsTermOscPs, (data) => this._handleIsSequence(data));
    this.#commandManager = new CommandManager(this.#term, shell);
    this.#shell = shell;
    this.#term.buffer.onBufferChange((buffer) => this.#ptyEmitter.emit(ISTermOnBufferChangeEvent, buffer.type));

    const handleOutput = (data: string) => {
      if (this.#bypass != null) return this.#bypass(data);
      const parseTiming = startTiming();
      const cursorY = this.#term.buffer.active.cursorY;
      const rowsAbove = this.#commandManager.getRowsAboveCursor();
      this.#unparsed.push(data);
      this.#term.write(this._withKnownTitles(data), () => {
        if (this.#bypass != null) return;
        if (data.includes(ansi.cursorHide)) {
          this.cursorHidden = true;
        }
        if (data.includes(ansi.cursorShow)) {
          this.cursorHidden = false;
        }
        log.debug({ msg: "parsing data", data, bytes: Uint8Array.from([...data].map((c) => c.charCodeAt(0))) });
        try {
          this.#commandManager.termSync();
          // rows the cursor went down; a line that got longer than the window is still the same line
          const newRows = Math.max(this.#commandManager.getRowsAboveCursor() - rowsAbove, 0);
          this.cursorShift = Math.max(this.#term.buffer.active.cursorY - cursorY - newRows, 0);
          this.#unparsed.shift();
          if (this.#ptyEmitter.listenerCount(ISTermOnDataEvent) === 0) {
            this.#pendingData.push(data);
          } else {
            this.#ptyEmitter.emit(ISTermOnDataEvent, data);
          }
        } finally {
          endTiming("pty.parseData", parseTiming);
        }
      });
    };
    this.#pty.onData(handleOutput);
    // goes through the virtual terminal like shell output, ahead of it, so the cursor rows stay in step
    if (notice) handleOutput(notice.replaceAll("\n", "\r\n"));

    this.onData = (listener) => {
      this.#ptyEmitter.on(ISTermOnDataEvent, listener);
      this.#pendingData.forEach((data) => this.#ptyEmitter.emit(ISTermOnDataEvent, data));
      this.#pendingData.length = 0;
      return {
        dispose: () => this.#ptyEmitter.removeListener(ISTermOnDataEvent, listener),
      };
    };
    this.onBufferChange = (listener) => {
      this.#ptyEmitter.on(ISTermOnBufferChangeEvent, listener);
      return {
        dispose: () => this.#ptyEmitter.removeListener(ISTermOnBufferChangeEvent, listener),
      };
    };
    this.onExit = this.#pty.onExit;
  }

  on(event: "data", listener: (data: string) => void): void;
  on(event: "exit", listener: (exitCode: number, signal?: number | undefined) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  on(_event: unknown, _listener: unknown): void {
    throw new Error("Method not implemented as deprecated in node-pty.");
  }

  // oh-my-zsh names the tmux window at every prompt. The virtual terminal does not know that sequence and had the name on
  // the line, which moved everything after it, so it gets the same thing as a title every terminal knows.
  private _withKnownTitles(data: string): string {
    if (!this.#windowNames) return data;
    const all = this.#heldEscape + data;
    this.#heldEscape = all.endsWith("\x1b") ? "\x1b" : "";
    return all.substring(0, all.length - this.#heldEscape.length).replaceAll("\x1bk", "\x1b]2;");
  }

  private _deserializeIsMessage(message: string): string {
    return message.replaceAll(/\\(\\|x([0-9a-f]{2}))/gi, (_match: string, op: string, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : op));
  }

  private _sanitizedCwd(cwd: string): string {
    if (cwd.match(/^['"].*['"]$/)) {
      cwd = cwd.substring(1, cwd.length - 1);
    }
    // Convert a drive prefix to windows style when using Git Bash
    if (os.platform() === "win32" && this.#shell == Shell.Bash && cwd && cwd.match(/^\/[A-z]{1}\//)) {
      cwd = `${cwd[1]}:\\` + cwd.substring(3, cwd.length);
    }
    // Make the drive letter uppercase on Windows (see vscode #9448)
    if (os.platform() === "win32" && cwd && cwd[1] === ":") {
      return longPathName(cwd[0].toUpperCase() + cwd.substring(1));
    }
    return cwd;
  }

  private _handleIsSequence(data: string): boolean {
    const argsIndex = data.indexOf(";");
    const sequence = argsIndex === -1 ? data : data.substring(0, argsIndex);
    switch (sequence) {
      case IstermOscPt.PromptStarted:
        this.#commandManager.handlePromptStart();
        break;
      case IstermOscPt.PromptEnded:
        this.#commandManager.handlePromptEnd();
        break;
      case IstermOscPt.ExitStatus:
        this.#commandManager.handleExitStatus(Number(data.split(";").at(1)), this.cwd);
        break;
      case IstermOscPt.ShellEnvironment: {
        // the shell has just written its variables to the file
        readShellEnvFile(this.#envFile);
        break;
      }
      case IstermOscPt.CurrentWorkingDirectory: {
        const cwd = data.split(";").at(1);
        if (cwd != null) {
          this.cwd = path.resolve(this._sanitizedCwd(this._deserializeIsMessage(cwd)));
        }
        break;
      }
      default:
        return false;
    }
    return true;
  }

  noop() {
    this.#ptyEmitter.emit(ISTermOnDataEvent, "");
  }

  resize(columns: number, rows: number) {
    this.cols = columns;
    this.rows = rows;
    this.#pty.resize(columns, rows);
    this.#term.resize(columns, rows);
  }

  clear() {
    this.#term.reset();
    this.#pty.clear();
  }

  kill(signal?: string) {
    this.#pty.kill(signal);
  }

  pause(): void {
    this.#pty.pause();
  }

  resume(): void {
    this.#pty.resume();
  }

  write(data: string): void {
    log.debug({ msg: "reading data", data, bytes: Uint8Array.from([...data].map((c) => c.charCodeAt(0))) });
    // one write per tick: a paste gets here key by key, and a write for each of them took 2.7 s for 68 KB
    if (this.#outgoing === "")
      queueMicrotask(() => {
        const all = this.#outgoing;
        this.#outgoing = "";
        this.#pty.write(all);
      });
    this.#outgoing += data;
  }

  getLastCommand(): string | undefined {
    return this.#commandManager.getLastCommand();
  }

  getLastFailure(): Failure | undefined {
    return this.#commandManager.getLastFailure();
  }

  getCommandState(): CommandState {
    return this.#commandManager.getState();
  }

  getCommandStateVersion(): number {
    return this.#commandManager.getStateVersion();
  }

  // The rest of the session without the list: what the shell prints goes straight to the listener, starting with what
  // the virtual terminal has not worked through.
  bypass(listener: (data: string) => void): void {
    if (this.#bypass != null) return;
    this.#bypass = listener;
    this.#unparsed.splice(0).forEach(listener);
  }

  // Cmd+K clears the window without telling the programs in it: the prompt is on the first line then, while thint has
  // it where it was and draws the list over it. So thint asks the terminal where the cursor is.
  askCursorPosition(): string {
    const now = Date.now();
    this.#cursorQueries = this.#cursorQueries.filter(({ at, own }) => own == null || now - at < ownAnswerTime);
    const { cursorY: row, baseY } = this.#term.buffer.active;
    this.#cursorQueries.push({ at: now, own: { row, baseY, run: this.#commandManager.getRunCount() } });
    return ansi.requestCursorPosition;
  }

  // thint asked and the answer is still on its way
  waitsForAnswer(): boolean {
    const now = Date.now();
    return this.#cursorQueries.some(({ at, own }) => own != null && now - at < ownAnswerTime);
  }

  // An answer from the terminal: true when a program in the shell asked and should get it. The one to thint's own
  // question stays here; onMoved is called when the cursor was not where thint had it.
  consumeCursorPositionQuery(report = "", onMoved: () => void = () => {}): boolean {
    const now = Date.now();
    // the terminal never answered a program that asked long ago: this is the answer to a later question
    while (this.#cursorQueries.length > 1 && this.#cursorQueries[0].own == null && now - this.#cursorQueries[0].at > programAnswerTime) {
      if (!this.#cursorQueries.some(({ own }) => own != null)) break;
      this.#cursorQueries.shift();
    }
    const query = this.#cursorQueries.shift();
    if (query?.own == null) return query != null;
    if (now - query.at < ownAnswerTime) this._followCursor(Number(report.match(/(\d+);\d+R$/)?.[1]) - 1, query.own, onMoved);
    return false;
  }

  private _followCursor(row: number, asked: { row: number; baseY: number; run: number }, onMoved: () => void) {
    const { baseY } = this.#term.buffer.active;
    // a command that ran since, or a scrolled screen, moved the cursor by itself: the next key asks again
    if (!(row >= 0 && row < this.rows) || row === asked.row || this.isAlternateBuffer()) return;
    if (baseY !== asked.baseY || this.#commandManager.getRunCount() !== asked.run) return;
    const up = asked.row - row;
    this.#term.write(up > 0 ? ansi.scrollUp(up) + ansi.cursorUp(up) : ansi.scrollDown(-up) + ansi.cursorDown(-up), () => {
      this.#commandManager.termSync();
      onMoved();
    });
  }

  isAlternateBuffer(): boolean {
    return this.#term.buffer.active.type === "alternate";
  }

  getCursorState(bufferType: BufferType = "active") {
    const buffer = bufferType === "normal" ? this.#term.buffer.normal : this.#term.buffer.active;
    return {
      onLastLine: buffer.cursorY >= this.#term.rows - 2,
      remainingLines: Math.max(this.#term.rows - 2 - buffer.cursorY, 0),
      cursorX: buffer.cursorX,
      cursorY: buffer.cursorY,
      row: buffer.baseY + buffer.cursorY,
      rowsAbove: this.#commandManager.getRowsAboveCursor(),
      hidden: this.cursorHidden,
      shift: this.cursorShift,
    };
  }

  private _sameAccent(baseCell: ICellData | undefined, targetCell: ICellData | undefined) {
    return (
      baseCell?.isBold() == targetCell?.isBold() &&
      baseCell?.isItalic() == targetCell?.isItalic() &&
      baseCell?.isUnderline() == targetCell?.isUnderline() &&
      baseCell?.extended.underlineStyle == targetCell?.extended.underlineStyle &&
      baseCell?.hasExtendedAttrs() == targetCell?.hasExtendedAttrs() &&
      baseCell?.isInverse() == targetCell?.isInverse() &&
      baseCell?.isBlink() == targetCell?.isBlink() &&
      baseCell?.isInvisible() == targetCell?.isInvisible() &&
      baseCell?.isDim() == targetCell?.isDim() &&
      baseCell?.isStrikethrough() == targetCell?.isStrikethrough()
    );
  }

  private _getAnsiAccents(cell: ICellData | undefined): string {
    if (cell == null) return "";
    let underlineAnsi = "";
    if (cell.isUnderline()) {
      if (cell.hasExtendedAttrs() && cell.extended.underlineStyle) {
        underlineAnsi = `\x1b[4:${cell.extended.underlineStyle}m`;
      } else {
        underlineAnsi = "\x1b[4m";
      }
    }
    const boldAnsi = cell.isBold() ? "\x1b[1m" : "";
    const dimAnsi = cell.isDim() ? "\x1b[2m" : "";
    const italicAnsi = cell.isItalic() ? "\x1b[3m" : "";
    const blinkAnsi = cell.isBlink() ? "\x1b[5m" : "";
    const inverseAnsi = cell.isInverse() ? "\x1b[7m" : "";
    const invisibleAnsi = cell.isInvisible() ? "\x1b[8m" : "";
    const strikethroughAnsi = cell.isStrikethrough() ? "\x1b[9m" : "";

    return boldAnsi + italicAnsi + underlineAnsi + inverseAnsi + dimAnsi + blinkAnsi + invisibleAnsi + strikethroughAnsi;
  }

  private _sameColor(baseCell: ICellData | undefined, targetCell: ICellData | undefined) {
    return (
      baseCell?.getBgColorMode() == targetCell?.getBgColorMode() &&
      baseCell?.getBgColor() == targetCell?.getBgColor() &&
      baseCell?.getFgColorMode() == targetCell?.getFgColorMode() &&
      baseCell?.getFgColor() == targetCell?.getFgColor()
    );
  }

  private _getAnsiColors(cell: ICellData | undefined): string {
    if (cell == null) return "";
    const bg = cell.isBgDefault() ? "49" : colorCode(cell.getBgColorMode(), cell.getBgColor(), 40);
    const fg = cell.isFgDefault() ? "39" : colorCode(cell.getFgColorMode(), cell.getFgColor(), 30);
    return `\x1b[${bg}m\x1b[${fg}m`;
  }

  private _getBuffer(bufferType: BufferType): IBuffer {
    return bufferType === "normal" ? this.#term.buffer.normal : this.#term.buffer.active;
  }

  private _getLinePatch(buffer: IBuffer, y: number, patch?: ISTermPatch): string {
    const viewportStart = buffer.baseY;
    const viewportEnd = buffer.baseY + this.#term.rows - 1;
    if (y < viewportStart || y > viewportEnd) return "";

    const line = buffer.getLine(y);
    if (line == null) return "";

    const hasPatch = patch != null;
    const ansiPrePatch = [ansi.resetColor, ansi.resetLine];
    const ansiPostPatch = hasPatch ? [ansi.resetColor] : [];
    let prevCell: ICellData | undefined;
    let ansiLine = ansiPrePatch;
    const patchStartX = patch?.startX ?? 0;
    const patchEndX = patchStartX + (patch?.length ?? 0);

    for (let x = 0; x < line.length; x++) {
      if (hasPatch && x >= patchStartX && x < patchEndX) {
        prevCell = undefined;
        ansiLine = ansiPostPatch;
        continue;
      }

      const cell = line.getCell(x) as unknown as ICellData | undefined;
      const chars = cell?.getChars() ?? "";
      const sameColor = this._sameColor(prevCell, cell);
      const sameAccents = this._sameAccent(prevCell, cell);
      if (!sameColor || !sameAccents) ansiLine.push(ansi.resetColor);
      if (!sameColor) ansiLine.push(this._getAnsiColors(cell));
      if (!sameAccents) ansiLine.push(this._getAnsiAccents(cell));
      const isWide = prevCell?.getWidth() == 2 && cell?.getWidth() == 0;
      ansiLine.push(chars == "" ? (isWide ? "" : ansi.cursorForward()) : chars);
      prevCell = cell;
    }
    return [ansiPrePatch.join(""), patch?.data ?? "", ansiPostPatch.join("")].join("");
  }

  clearCommand() {
    this.#commandManager.clearActiveCommand();
  }

  getViewportPatch(bufferType: BufferType = "active"): string {
    const buffer = this._getBuffer(bufferType);
    const lines = [];
    for (let row = 0; row < this.#term.rows; row++) {
      lines.push(ansi.cursorTo({ x: 1, y: row + 1 }) + this._getLinePatch(buffer, buffer.baseY + row));
    }
    return lines.join("");
  }

  getPatch(height: number, patches: ISTermPatch[], direction: "below" | "above", bufferType: BufferType = "active"): string {
    const patchTiming = startTiming();
    try {
      const buffer = this._getBuffer(bufferType);
      const currentCursorPosition = buffer.cursorY + buffer.baseY;

      const lines: string[] = [];
      if (direction == "above") {
        const startCursorPosition = currentCursorPosition - 1 - this.#commandManager.getRowsAboveCursor();
        const endCursorPosition = startCursorPosition - height;
        let patchIdx = patches.length - 1;
        for (let y = startCursorPosition; y > endCursorPosition; y--) {
          const patch = patches[patchIdx];
          lines.push(this._getLinePatch(buffer, y, patch));
          patchIdx--;
        }
      } else {
        const startCursorPosition = currentCursorPosition + 1;
        const endCursorPosition = currentCursorPosition + 1 + height;
        let patchIdx = 0;
        for (let y = startCursorPosition; y < endCursorPosition; y++) {
          const patch = patches[patchIdx];
          lines.push(this._getLinePatch(buffer, y, patch));
          patchIdx++;
        }
      }

      return (direction == "above" ? lines.reverse() : lines).join(ansi.cursorNextLine);
    } finally {
      endTiming("pty.getPatch", patchTiming);
    }
  }
}

export const spawn = async (program: Command, options: ISTermOptions): Promise<ISTerm> => {
  const target = await convertToPtyTarget(options.shell, options.underTest, options.login);
  let shellTarget = target.shellTarget;
  if (!(await shellExists(shellTarget))) {
    const alias = os.platform() === "win32" ? findAppAlias(shellTarget) : undefined;
    // the startup lines keep the tab open on this exit code and start the shell without the list
    if (alias == null) program.error(`shell not found on PATH: ${shellTarget}`, { exitCode: startupFailedExitCode });
    shellTarget = alias;
  }
  return new ISTerm({ ...options, shellTarget, shellArgs: target.shellArgs });
};

// PowerShell from the Microsoft Store (also what winget can install) is an app alias in WindowsApps on the PATH: a
// link that stat() cannot read, so which does not see it, while starting it works. lstat() sees it.
export const findAppAlias = (file: string, searchPath = process.env.PATH ?? process.env.Path ?? ""): string | undefined => {
  if (path.isAbsolute(file)) return;
  for (const dir of searchPath.split(path.delimiter)) {
    if (dir.trim() === "") continue;
    const candidate = path.join(dir, file);
    try {
      fs.lstatSync(candidate);
      return candidate;
    } catch {
      // not in this folder
    }
  }
};

const shellExists = async (shellTarget: string): Promise<boolean> => {
  const fileExists = fs.existsSync(shellTarget);
  const fileOnPath = await which(shellTarget, { nothrow: true });
  return fileExists || fileOnPath != null;
};

const convertToPtyTarget = async (shell: Shell, underTest: boolean, login: boolean) => {
  const platform = os.platform();
  const shellTarget = shell == Shell.Bash && platform == "win32" ? await gitBashPath() : platform == "win32" ? `${shell}.exe` : shell;
  let shellArgs: string[] = [];

  switch (shell) {
    case Shell.Bash:
      shellArgs = ["--init-file", path.join(shellResourcesPath, "shellIntegration.bash")];
      break;
    case Shell.Powershell:
    case Shell.Pwsh:
      shellArgs = ["-noexit", "-command", `try { . "${path.join(shellResourcesPath, "shellIntegration.ps1")}" } catch {}`];
      break;
    case Shell.Fish:
      shellArgs =
        platform == "win32"
          ? ["--init-command", `. "$(cygpath -u '${path.join(shellResourcesPath, "shellIntegration.fish")}')"`]
          : ["--init-command", `. ${path.join(shellResourcesPath, "shellIntegration.fish").replace(/(\s+)/g, "\\$1")}`];
      break;
    case Shell.Xonsh: {
      const sharedConfig = os.platform() == "win32" ? path.join("C:\\ProgramData", "xonsh", "xonshrc") : path.join("etc", "xonsh", "xonshrc");
      const userConfigs = [
        path.join(os.homedir(), ".xonshrc"),
        path.join(os.homedir(), ".config", "xonsh", "rc.xsh"),
        path.join(os.homedir(), ".config", "xonsh", "rc.d"),
      ];
      const configs = [sharedConfig, ...userConfigs].filter((config) => fs.existsSync(config));
      shellArgs = ["--rc", ...configs, path.join(shellResourcesPath, "shellIntegration.xsh")];
      break;
    }
    case Shell.Nushell:
      shellArgs = ["-e", `source \`${path.join(shellResourcesPath, "shellIntegration.nu")}\``];
      if (underTest) shellArgs.push("-n");
      break;
  }

  if (login) {
    switch (shell) {
      case Shell.Powershell:
      case Shell.Pwsh:
        shellArgs.unshift("-login");
        break;
      case Shell.Zsh:
      case Shell.Fish:
      case Shell.Xonsh:
      case Shell.Nushell:
        shellArgs.unshift("--login");
        break;
    }
  }

  return { shellTarget, shellArgs };
};

const convertToPtyEnv = (shell: Shell, underTest: boolean, login: boolean) => {
  const env: Record<string, string> = {
    ...process.env,
    ISTERM: "1",
    ISTERM_PID: String(process.pid),
  };
  // these belong to the session this one was opened from (tmux or VS Code started in a terminalhinter tab)
  delete env.ISTERM_TTY;
  delete env.ISTERM_LOGIN;
  delete env.ISTERM_ENV_FILE;
  delete env.ISTERM_ZDOTDIR;
  if (underTest) env.ISTERM_TESTING = "1";
  if (login) env.ISTERM_LOGIN = "1";
  // this shell takes the place of the one outside, so it is not one level deeper: settings meant for the first shell of
  // a terminal ([[ $SHLVL == 1 ]]) were skipped
  const level = Number(env.SHLVL);
  if ([Shell.Bash, Shell.Zsh, Shell.Fish].includes(shell) && level > 0) env.SHLVL = String(level - 1);

  switch (shell) {
    case Shell.Cmd: {
      // cmd cannot run code at its prompt, but its prompt can print the folder: $E is ESC, $P the folder, and ESC \
      // ends the sequence. Without it the list showed the folders of the drive root wherever you were.
      const cwd = `$E]${IsTermOscPs};${IstermOscPt.CurrentWorkingDirectory};$P$E\\`;
      if (underTest) {
        return { ...env, PROMPT: `${IstermPromptStart}$G ${IstermPromptEnd}${cwd}` };
      }
      const prompt = process.env.PROMPT ? process.env.PROMPT : "$P$G";
      return { ...env, PROMPT: `${IstermPromptStart}${prompt}${IstermPromptEnd}${cwd}` };
    }
    case Shell.Zsh: {
      return { ...env, ZDOTDIR: getZdotdir(), ...(process.env.ZDOTDIR ? { ISTERM_ZDOTDIR: process.env.ZDOTDIR } : {}) };
    }
  }

  return env;
};
