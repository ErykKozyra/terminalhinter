// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import ansi from "ansi-escapes";

import type { ISTerm } from "../isterm/pty.js";
import { eraseViewport, shouldFallbackToDec } from "../utils/ansi.js";
import * as dec from "../utils/dec.js";
import { endTiming, startTiming } from "../utils/performance.js";
import { getMaxLines, type SuggestionManager } from "./suggestionManager.js";

type PatchBuffer = "active" | "normal";
type TerminalBuffer = "normal" | "alternate";
type Direction = "above" | "below";
type CursorState = ReturnType<ISTerm["getCursorState"]>;

type RenderSnapshot = {
  cursor: CursorState;
  command: ReturnType<ISTerm["getCommandState"]>;
  layout: { direction: Direction; lines: number; roomAbove: number };
};

// a chunk from the pty can stop in the middle of an escape sequence: a lone ESC, a CSI without its final byte,
// or an OSC/DCS string without its terminator
export const endsInsideSequence = (data: string): boolean =>
  // eslint-disable-next-line no-control-regex
  /\x1b(\[[0-?]*[ -/]*|[\]P^_X][^\x07\x1b]*|\x1b?)$/.test(data);

type RenderCache = {
  patch?: string;
  clear?: string;
};

type CursorPositionSequences = {
  cursorSavePosition: string;
  cursorRestorePosition: string;
};

export class SuggestionRenderer {
  readonly #term: ISTerm;
  readonly #suggestions: SuggestionManager;
  readonly #writeOutput: (data: string) => void;
  readonly #cursorPositionSequences: CursorPositionSequences;
  readonly #cache: RenderCache = {};
  #visible = false;
  #direction: Direction;
  #drawnAt?: { row: number; rowsAbove: number }; // where the command line was when the list was drawn next to it
  #skipNextPtyRender = false;
  #resizeRepaint?: NodeJS.Timeout;
  #resizePending = false;

  constructor(term: ISTerm, suggestions: SuggestionManager, writeOutput: (data: string) => void) {
    this.#term = term;
    this.#suggestions = suggestions;
    this.#writeOutput = writeOutput;
    this.#cursorPositionSequences = shouldFallbackToDec() ? dec : ansi;
    this.#direction = this.#snapshot().layout.direction;
  }

  get hasVisibleSuggestions(): boolean {
    return this.#visible;
  }

  async handleBufferChange(bufferType: TerminalBuffer): Promise<void> {
    if (bufferType === "alternate") {
      this.#clearNormalBufferSuggestions();
      await this.#suggestions.suspend();
      this.#visible = false;
    } else {
      this.#skipNextPtyRender = true;
      this.#direction = this.#snapshot().layout.direction;
      if (this.#resizePending) this.#scheduleResizeRepaint();
    }
    this.#resetCache();
  }

  renderPtyData(data: string, preserveDuringBackspaceEcho: boolean): void {
    if (this.#term.isAlternateBuffer()) {
      this.#writeOutput(data);
      return;
    }

    if (this.#resizeRepaint != null) {
      this.#writeOutput(data);
      this.#scheduleResizeRepaint();
      return;
    }

    const snapshot = this.#snapshot();
    if (this.#skipNextPtyRender) {
      this.#writeOutput(data);
      this.#skipNextPtyRender = false;
      this.#cache.patch = undefined;
      return;
    }

    // inline redrawing apps (ink based clis, progress bars, etc.) flip the direction on every frame, so only clear when a suggestion is rendered
    if (this.#visible && (this.#direction !== snapshot.layout.direction || this.#lineMoved(snapshot))) {
      this.#clearPreviousPlace(snapshot);
    }
    this.#render(data, preserveDuringBackspaceEcho, snapshot);
  }

  renderSuggestionUpdate(preserveDuringBackspaceEcho: boolean): void {
    if (this.#term.isAlternateBuffer() || this.#resizeRepaint != null) return;
    this.#render("", preserveDuringBackspaceEcho, this.#snapshot());
  }

  resize(columns: number, rows: number): void {
    this.#resizePending = true;
    this.#resetCache();
    this.#visible = false;
    this.#term.resize(columns, rows);
    this.#scheduleResizeRepaint();
  }

  // the window shows something else than the virtual terminal holds: draw it all again
  repaint(): void {
    if (this.#term.isAlternateBuffer() || this.#resizeRepaint != null) return;
    this.#resetCache();
    this.#visible = false;
    const snapshot = this.#snapshot();
    this.#repaintViewport(snapshot);
    this.#render("", false, snapshot);
  }

  // from here on nothing is drawn any more
  stop(): void {
    if (this.#resizeRepaint != null) clearTimeout(this.#resizeRepaint);
    this.#resizeRepaint = undefined;
    this.#visible = false;
    this.#resetCache();
  }

  #layout(cursor: CursorState): RenderSnapshot["layout"] {
    const maxLines = getMaxLines();
    const { remainingLines, cursorY, rowsAbove } = cursor;
    // a command line longer than the window has rows above the one with the cursor, and the list must not cover them
    const roomAbove = cursorY - rowsAbove;
    const direction = remainingLines >= maxLines ? "below" : roomAbove >= maxLines ? "above" : remainingLines >= roomAbove ? "below" : "above";
    const lines = Math.min(maxLines, direction === "above" ? roomAbove : remainingLines);
    return { direction, lines, roomAbove };
  }

  // the line got one more row, or one less, or the window scrolled: the list was drawn next to where the line was before
  #lineMoved({ cursor: { row, rowsAbove } }: RenderSnapshot): boolean {
    return this.#drawnAt != null && (this.#drawnAt.row !== row || this.#drawnAt.rowsAbove !== rowsAbove);
  }

  #snapshot(bufferType: PatchBuffer = "active"): RenderSnapshot {
    const cursor = this.#term.getCursorState(bufferType);
    return {
      cursor,
      command: this.#term.getCommandState(),
      layout: this.#layout(cursor),
    };
  }

  #render(data: string, preserveDuringBackspaceEcho: boolean, snapshot: RenderSnapshot): void {
    const renderTiming = startTiming();
    try {
      const previouslyVisible = this.#visible;
      const {
        layout: { direction, lines },
        cursor: { hidden: cursorHidden, shift: cursorShift, cursorX },
        command,
      } = snapshot;
      const suggestions = this.#suggestions.render(direction, cursorX, lines);
      const fitsViewport = suggestions.length <= lines && suggestions.every(({ startX, length }) => startX >= 0 && startX + length <= this.#term.cols);

      if (!fitsViewport || (!previouslyVisible && suggestions.length === 0)) {
        if (previouslyVisible && this.#cache.clear != null) {
          this.#writeOutput(this.#cache.clear);
        }
        this.#cache.patch = "none";
        this.#cache.clear = undefined;
        this.#writeOutput(data);
        this.#visible = false;
        this.#direction = direction;
        return;
      }

      const cursorTerminated = preserveDuringBackspaceEcho || command.cursorTerminated === true;
      const showSuggestions =
        suggestions.length !== 0 &&
        fitsViewport &&
        cursorTerminated &&
        !command.hasOutput &&
        (command.commandText ? !cursorShift : this.#suggestions.showsOnEmptyLine());
      const visibleSuggestions = showSuggestions ? suggestions : [];
      const renderKey = `${direction}:${lines}:${cursorHidden}:${visibleSuggestions
        .map(({ startX, length, data: patchData }) => `${startX}:${length}:${patchData}`)
        .join("\u0000")}`;

      if (data.length === 0 && previouslyVisible === showSuggestions && this.#cache.patch === renderKey) {
        this.#visible = showSuggestions;
        this.#direction = direction;
        return;
      }

      // The list goes away while the shell writes (Enter and the output after it): wipe it where it was drawn,
      // before that output moves the cursor. A clear worked out now would start one row lower and leave the
      // bottom border of the list behind in a small window.
      if (previouslyVisible && !showSuggestions && data.length > 0 && this.#cache.clear != null) {
        this.#writeOutput(this.#cache.clear + data);
        this.#cache.patch = undefined;
        this.#cache.clear = undefined;
        this.#visible = false;
        this.#direction = direction;
        return;
      }

      const patch = this.#term.getPatch(lines, visibleSuggestions, direction);
      this.#writeOutput(this.#renderOutput(data, patch, snapshot));
      this.#cache.patch = renderKey;
      this.#cache.clear = showSuggestions ? this.#clearOutput(direction, snapshot) : undefined;
      this.#visible = showSuggestions;
      this.#direction = direction;
      this.#drawnAt = { row: snapshot.cursor.row, rowsAbove: snapshot.cursor.rowsAbove };
    } finally {
      endTiming("ui.render", renderTiming);
    }
  }

  #renderOutput(data: string, patch: string, snapshot: RenderSnapshot): string {
    const {
      layout: { direction, lines },
      cursor: { hidden: cursorHidden, rowsAbove },
    } = snapshot;
    const showCursor = cursorHidden ? "" : ansi.cursorShow;
    const { cursorSavePosition, cursorRestorePosition } = this.#cursorPositionSequences;
    if (direction === "above") {
      return data + ansi.cursorHide + cursorSavePosition + ansi.cursorPrevLine.repeat(rowsAbove + lines) + patch + cursorRestorePosition + showCursor;
    }
    const list = ansi.cursorHide + cursorSavePosition + ansi.cursorNextLine + patch + cursorRestorePosition + showCursor;
    // the snapshot was taken after the virtual terminal took `data`, so the list is drawn from where `data` leaves
    // the cursor (a typed letter that wraps the line moves it a row down). A chunk that stops inside an escape
    // sequence must stay last, or the list would land in the middle of that sequence.
    return endsInsideSequence(data) ? list + data : data + list;
  }

  #clearOutput(direction: Direction, snapshot: RenderSnapshot, bufferType: PatchBuffer = "active"): string {
    const {
      cursor: { hidden: cursorHidden, remainingLines, rowsAbove },
      layout: { roomAbove },
    } = snapshot;
    const lines = Math.min(getMaxLines(), direction === "above" ? roomAbove : remainingLines);
    const patch = this.#term.getPatch(lines, [], direction, bufferType);
    const showCursor = cursorHidden ? "" : ansi.cursorShow;
    const { cursorSavePosition, cursorRestorePosition } = this.#cursorPositionSequences;

    if (direction === "above") {
      return ansi.cursorHide + cursorSavePosition + ansi.cursorPrevLine.repeat(rowsAbove + lines) + patch + cursorRestorePosition + showCursor;
    }
    return ansi.cursorHide + cursorSavePosition + ansi.cursorNextLine + patch + cursorRestorePosition + showCursor;
  }

  #clearPreviousPlace(snapshot: RenderSnapshot): void {
    // wipe what was drawn, as it was drawn: a clear worked out now covers only the rows that are left below the line,
    // fewer than the list had when it went below, and its bottom border would stay on the screen
    this.#writeOutput(this.#cache.clear ?? this.#clearOutput(this.#direction, snapshot));
    this.#resetCache();
  }

  #clearNormalBufferSuggestions(): void {
    if (!this.#visible) return;
    const clearOutput = this.#cache.clear ?? this.#clearOutput(this.#direction, this.#snapshot("normal"), "normal");
    this.#writeOutput(clearOutput);
  }

  #resetCache(): void {
    this.#cache.patch = undefined;
    this.#cache.clear = undefined;
  }

  #scheduleResizeRepaint(): void {
    if (this.#resizeRepaint != null) clearTimeout(this.#resizeRepaint);
    this.#resizeRepaint = setTimeout(() => {
      this.#resizeRepaint = undefined;
      if (this.#term.isAlternateBuffer()) return;

      this.#resizePending = false;
      const snapshot = this.#snapshot();
      this.#repaintViewport(snapshot);
      this.#render("", false, snapshot);
    }, 150);
  }

  #repaintViewport(snapshot: RenderSnapshot): void {
    const cursor = ansi.cursorTo(snapshot.cursor.cursorX, snapshot.cursor.cursorY);
    const showCursor = snapshot.cursor.hidden ? ansi.cursorHide : ansi.cursorShow;
    this.#writeOutput(ansi.cursorHide + eraseViewport + ansi.cursorTo(0, 0) + this.#term.getViewportPatch() + cursor + showCursor);
  }
}
