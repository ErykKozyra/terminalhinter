// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

import type { ISTerm } from "../../isterm/pty.js";
import type { Suggestion, SuggestionBlob } from "../../runtime/model.js";
import { parseCommand } from "../../runtime/parser.js";
import { Shell } from "../../utils/shell.js";
import { escapeWait, StdioProxy } from "../../ui/stdioProxy.js";
import { InputRouter } from "../../ui/inputRouter.js";
import { SuggestionManager, type KeyPressEvent } from "../../ui/suggestionManager.js";

type Key = KeyPressEvent[1];
const entry = (name: string, more: Partial<Suggestion> = {}): Suggestion => ({ name, allNames: [name], icon: "*", priority: 50, ...more });

// a session with the list open on a line; `written` is what the shell gets
const open = async (line: string, entries: Suggestion[], more: Partial<SuggestionBlob> = {}, shell = Shell.Zsh) => {
  const written: string[] = [];
  const recorded: string[] = [];
  const token = parseCommand(line, shell).at(-1);
  const terminal = {
    cwd: process.cwd(),
    cols: 100,
    getCommandState: () => ({ commandText: line, cursorTerminated: true, hasOutput: false }),
    getCursorState: () => ({ cursorX: 0 }),
    write: (data: string) => written.push(data),
    clearCommand: () => {},
    noop: () => {},
    isAlternateBuffer: () => false,
  } as unknown as ISTerm;
  const manager = new SuggestionManager(
    terminal,
    shell,
    Promise.resolve({
      getSuggestions: async () => ({ suggestions: entries, activeToken: token?.complete ? undefined : token, ...more }),
      recordExecutedCommand: (command: string) => recorded.push(command),
    }),
  );
  await manager.exec();
  const text = () =>
    manager
      .render("below", 0)
      .map((patch) => patch.data)
      .join("\n");
  const router = new InputRouter({ term: terminal, suggestions: manager, shell, hasVisibleSuggestions: () => text() !== "", requestSuggestions: () => {} });
  const press = async (sequence: string) => {
    const proxy = new StdioProxy();
    const keys: Key[] = [];
    proxy.onKeypress((_value, key) => keys.push(key));
    proxy.handleInput(Buffer.from(sequence));
    await new Promise((resolve) => setTimeout(resolve, escapeWait + 10));
    proxy.dispose();
    for (const key of keys) router.handle(key.sequence, key);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { press, written, recorded, text, manager };
};
const all = (written: string[]) => written.join("");

describe("Enter", () => {
  test("finishes the word when the entry on top starts with it", async () => {
    const { press, written } = await open("git sta", [entry("status")]);
    await press("\r");
    expect(all(written)).toBe("tus ");
  });

  test("runs a command that only has entries starting with it", async () => {
    const { press, written, text } = await open("sh", [entry("sha1sum"), entry("shasum")], { runsAsTyped: true });
    expect(text()).toContain("sha1sum");
    await press("\r");
    expect(all(written)).toBe("\r");
  });

  test("runs a line with the name on it already, escaped another way", async () => {
    const { press, written } = await open("cat 'my file.txt'", [entry("my file.txt", { insertValue: "my\\ file.txt", type: "file" })]);
    await press("\r");
    expect(all(written)).toBe("\r");
  });

  test.each([
    ["git add .", ".hidden-note"],
    ["git log -n 3", "3297f7e"],
    ["git commit -s", "-S"],
    ["mkdir src/comp", "src/components"],
  ])("runs %s although the list has %s", async (line, name) => {
    const more = line.startsWith("mkdir") ? { runsAsTyped: true } : {};
    const { press, written, text } = await open(line, [entry(name)], more);
    expect(text()).toContain(name);
    await press("\r");
    expect(all(written)).toBe("\r");
  });

  test("with Alt or Shift is a line break: nothing is taken from the list, nothing ran", async () => {
    for (const sequence of ["\u001b\r", "\u001b[13;2u", "\u001b[27;2;13~"]) {
      const { press, written, recorded } = await open("git sta", [entry("status")]);
      await press(sequence);
      expect(all(written)).toBe(sequence);
      expect(recorded).toEqual([]);
    }
  });

  test("starts a snippet typed in full", async () => {
    const { press, written, text } = await open("tagit", [
      entry("tagit", { kind: "snippet", snippet: "git tag v{{version}}", description: "git tag v<version>" }),
    ]);
    await press("\r");
    expect(all(written)).toBe("");
    expect(text()).toContain("version");
  });
});

describe("a name with a control character", () => {
  test("is not offered: the line break in it would run the line", async () => {
    const { text } = await open("cat no", [entry("notes\nrm -rf ~"), entry("notes.txt"), entry("nothing", { insertValue: "nothing\u001b[A" })]);
    expect(text()).toContain("notes.txt");
    expect(text()).not.toContain("rm -rf");
    expect(text()).not.toContain("nothing");
  });

  test("with nothing else to offer there is no list and the keys go to the shell", async () => {
    const { press, written, text } = await open("cat no", [entry("notes\r")]);
    expect(text()).toBe("");
    await press("\u001b[A");
    expect(all(written)).toBe("\u001b[A");
  });
});

describe("a paste while the form of a snippet is open", () => {
  const form = (shell = Shell.Zsh) =>
    open("say", [entry("say", { kind: "snippet", snippet: "echo {{what}} {{more:x}}", description: "echo <what>" })], {}, shell);

  test("lands in the field, without the end of its line", async () => {
    const { press, written, text } = await form();
    await press("\t");
    await press("\u001b[200~2.4.1\r\u001b[201~");
    expect(all(written)).toBe("");
    expect(text()).toContain("2.4.1");
    await press("\r");
    await press("\r");
    expect(all(written)).toBe("\u007F".repeat(3) + "echo 2.4.1 x");
  });

  test("lines and tabs in it become spaces, Enter in it accepts nothing", async () => {
    const { press, written } = await form();
    await press("\t");
    await press("\u001b[200~one\r\ntwo\tthree\u001b[201~");
    await press("\r");
    await press("\r");
    expect(all(written)).toBe("\u007F".repeat(3) + "echo 'one two three' x");
  });

  test("with the form closed it goes to the shell as it came", async () => {
    const { press, written } = await open("git sta", [entry("status")]);
    await press("\u001b[200~a\rb\u001b[201~");
    expect(all(written)).toBe("\u001b[200~a\rb\u001b[201~");
  });
});

describe("the history of thint", () => {
  test("gets the lines you run", async () => {
    const { press, recorded } = await open("git status -s", []);
    await press("\r");
    expect(recorded).toEqual(["git status -s"]);
  });

  test("does not get a line with a space in front", async () => {
    const { press, recorded, written } = await open(" git status -s", []);
    await press("\r");
    expect(recorded).toEqual([]);
    expect(all(written)).toBe("\r");
  });
});
