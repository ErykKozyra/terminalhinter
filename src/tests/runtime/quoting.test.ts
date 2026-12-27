// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// What gets typed for you has to reach the shell as one word that means the same thing, whatever is in the name.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getSuggestions } from "../../runtime/runtime.js";
import { applyReplacement, calculateReplacement, isTypedInFull } from "../../runtime/replacement.js";
import { backspacesFor, parseCommand } from "../../runtime/parser.js";
import { escapePath, escapeValue, folderAtStart, resolveCwd } from "../../runtime/utils.js";
import { Suggestion } from "../../runtime/model.js";
import { unpackResources } from "../../utils/node.js";
import { Shell } from "../../utils/shell.js";

const { Bash, Zsh, Fish, Pwsh, Cmd, Xonsh, Nushell } = Shell;
const left = "\u001B[D";
const windows = process.platform === "win32";

beforeAll(async () => {
  process.env.THINT_TEST_DIR = os.tmpdir();
  await unpackResources();
});
afterAll(() => {
  delete process.env.THINT_TEST_DIR;
});

const paths: [Shell, string, string][] = [
  [Zsh, "src/index.ts", "src/index.ts"],
  [Zsh, "My Project/", "My\\ Project/"],
  [Bash, "app/(auth)/page.tsx", "app/\\(auth\\)/page.tsx"],
  [Zsh, "app/[slug]/", "app/\\[slug\\]/"],
  [Fish, "it's", "it\\'s"],
  [Bash, 'say "hi"', 'say\\ \\"hi\\"'],
  [Bash, "R&D", "R\\&D"],
  [Bash, "a;b.txt", "a\\;b.txt"],
  [Bash, "$(touch pwned)", "\\$\\(touch\\ pwned\\)"],
  [Bash, "`id`", "\\`id\\`"],
  [Bash, "price$HOME", "price\\$HOME"],
  [Bash, "#notes", "\\#notes"],
  [Bash, "c#/", "c#/"],
  [Bash, "~", "~"],
  [Bash, "~/My Files/", "~/My\\ Files/"],
  [Bash, "~backup", "\\~backup"],
  [Bash, "$THINT_TEST_DIR/a b", "$THINT_TEST_DIR/a\\ b"],
  [Bash, "${THINT_TEST_DIR}/a b", "${THINT_TEST_DIR}/a\\ b"],
  [Bash, "$THINT_NOT_SET/a", "\\$THINT_NOT_SET/a"],
  [Bash, "日本語/", "日本語/"],
  [Pwsh, "src/index.ts", "src/index.ts"],
  [Pwsh, "My Project/", "'My Project/'"],
  [Pwsh, "it's", "'it''s'"],
  [Pwsh, "it\u2019s", "'it\u2019\u2019s'"],
  [Pwsh, "app/(auth)/", "'app/(auth)/'"],
  [Pwsh, "$(touch pwned)", "'$(touch pwned)'"],
  [Pwsh, "@types/", "'@types/'"],
  [Pwsh, "a,b", "'a,b'"],
  [Pwsh, "$env:THINT_TEST_DIR/a b", '"$env:THINT_TEST_DIR/a b"'],
  [Pwsh, "$env:THINT_TEST_DIR/a$b", '"$env:THINT_TEST_DIR/a`$b"'],
  [Cmd, "My Project\\", '"My Project\\"'],
  [Cmd, "R&D", '"R&D"'],
  [Cmd, "src\\index.ts", "src\\index.ts"],
  [Xonsh, "it's", "'it\\'s'"],
  [Nushell, "My Project/", "`My Project/`"],
];

describe("a name as each shell has to get it", () => {
  test.each(paths)("%s: %s", (shell, name, expected) => expect(escapePath(name, shell)).toBe(expected));

  test("nothing stays nothing", () => expect(escapePath(undefined, Bash)).toBeUndefined());
});

const values: [Shell, string, string][] = [
  [Bash, "main", "main"],
  [Bash, "Google Chrome", "Google\\ Chrome"],
  [Bash, "$HOME", "$HOME"],
  [Bash, "*.ts", "*.ts"],
  [Bash, "stash@{0}", "stash@{0}"],
  [Bash, "'already quoted'", "'already quoted'"],
  [Bash, "feature/$(id)", "feature/\\$\\(id\\)"],
  [Bash, "a;b", "a\\;b"],
  [Bash, "don't", "don\\'t"],
  [Pwsh, "stash@{0}", "'stash@{0}'"],
  [Pwsh, "@acme/web", "'@acme/web'"],
  [Pwsh, "main", "main"],
];

describe("a value from a generator", () => {
  test.each(values)("%s: %s", (shell, value, expected) => expect(escapeValue(value, shell)).toBe(expected));
});

describe("the folder a path starts with", () => {
  test("~ and variables that are set", () => {
    expect(folderAtStart("~/x", Zsh)).toEqual({ text: "~", folder: os.homedir() });
    expect(folderAtStart("$THINT_TEST_DIR/x", Zsh)).toEqual({ text: "$THINT_TEST_DIR", folder: os.tmpdir() });
    expect(folderAtStart("${THINT_TEST_DIR}", Zsh)).toEqual({ text: "${THINT_TEST_DIR}", folder: os.tmpdir() });
    expect(folderAtStart("$env:THINT_TEST_DIR/x", Pwsh)).toEqual({ text: "$env:THINT_TEST_DIR", folder: os.tmpdir() });
    expect(folderAtStart("$HOME/x", Pwsh)).toEqual({ text: "$HOME", folder: os.homedir() });
    expect(folderAtStart("%THINT_TEST_DIR%\\x", Cmd)).toEqual({ text: "%THINT_TEST_DIR%", folder: os.tmpdir() });
  });

  test("anything else is a name", () => {
    expect(folderAtStart("$THINT_NOT_SET/x", Zsh)).toBeUndefined();
    expect(folderAtStart("~user/x", Zsh)).toBeUndefined();
    expect(folderAtStart("src/x", Zsh)).toBeUndefined();
    expect(folderAtStart("/usr", Zsh)).toBeUndefined();
    expect(folderAtStart("$THINT_TEST_DIR/x", Cmd)).toBeUndefined();
  });

  (windows ? test.skip : test)("its contents are listed, and a variable nobody set lists nothing", async () => {
    const token = (text: string) => parseCommand(`cd ${text}`, Zsh).at(-1);
    const { cwd, pathy } = await resolveCwd(token("$THINT_TEST_DIR/"), "/", Zsh);
    expect([path.resolve(cwd), pathy]).toEqual([path.resolve(os.tmpdir()), true]);
    expect((await resolveCwd(token("$THINT_NOT_SET/"), "/", Zsh)).pathy).toBe(false);
  });
});

describe("how many times Backspace is pressed", () => {
  const counts: [Shell, string, number][] = [
    [Bash, "abc", 3],
    [Bash, "日本", 2],
    [Bash, "🎉", 1],
    [Bash, "e\u0301", 1],
    [Pwsh, "日本", 2],
    [Pwsh, "🎉", 2],
    [Cmd, "🎉", 2],
  ];
  test.each(counts)("%s: %s", (shell, text, count) => expect(backspacesFor(text, shell)).toBe(count));
});

const entry = (name: string, insertValue?: string): Suggestion => ({ name, allNames: [name], icon: "", priority: 50, insertValue });
const last = (line: string, shell: Shell = Bash) => parseCommand(line, shell).at(-1);

describe("taking an entry", () => {
  test("a word with an open quote is written anew, without it", () => {
    const action = calculateReplacement(last('cat "REA'), entry("README.md"), Bash);
    expect(action).toEqual({ backspaceCount: 4, insertText: "README.md " });
    expect(calculateReplacement(last("cat 'my"), entry("my file"), Bash)?.insertText).toBe("my\\ file ");
    expect(calculateReplacement(last("cat 'my", Pwsh), entry("my file"), Pwsh)?.insertText).toBe("'my file' ");
  });

  test("a variable stays in its quotes", () => {
    expect(calculateReplacement(last('echo "$HO'), entry("$HOME"), Bash)?.insertText).toBe("ME ");
  });

  test("{cursor} is where the cursor ends up", () => {
    expect(applyReplacement({ backspaceCount: 0, insertText: "git commit -am '{cursor}'" })).toBe(`git commit -am ''${left}`);
    expect(applyReplacement({ backspaceCount: 1, insertText: "-m '{cursor}' ok" })).toBe(`\u007F-m '' ok${left.repeat(4)}`);
    expect(applyReplacement({ backspaceCount: 0, insertText: "plain " })).toBe("plain ");
  });
});

const typedInFull: [string, Shell, string, string, boolean][] = [
  // [the line, shell, name, what the entry types, is that on the line already]
  ["cd src/", Zsh, "src", "src/", true],
  ["cd my\\ dir/", Zsh, "my dir", "my\\ dir/", true],
  ["cd 'my dir/'", Zsh, "my dir", "my\\ dir/", true],
  ["cat (auth)", Zsh, "(auth)", "\\(auth\\)", false],
  ["cat \\(auth\\)", Zsh, "(auth)", "\\(auth\\)", true],
  ["cat [slug]", Bash, "[slug]", "\\[slug\\]", true],
  ["cat [slug]", Zsh, "[slug]", "\\[slug\\]", false],
  ["cat it's", Pwsh, "it's", "'it''s'", false],
  ["cat 'it''s'", Pwsh, "it's", "'it''s'", true],
  ["cd sr", Zsh, "src", "src/", false],
];

describe("Enter runs a line that has the entry already", () => {
  test.each(typedInFull)("%s in %s", (line, shell, name, insert, expected) => {
    const token = last(line, shell);
    const action = calculateReplacement(token, entry(name, insert), shell);
    expect(isTypedInFull(token, action!, shell)).toBe(expected);
  });
});

describe("words in PowerShell quotes", () => {
  test("two apostrophes are one", () => {
    const token = last("cat 'it''s'", Pwsh);
    expect(token).toEqual(expect.objectContaining({ token: "it's", tokenLength: 7, isQuoted: true }));
    expect(last("cat 'it''s", Pwsh)).toEqual(expect.objectContaining({ token: "it's", complete: false, tokenLength: 6 }));
  });

  test("in other shells they end one quote and open the next", () => {
    expect(last("cat 'it''s'", Bash)?.token).not.toBe("it's");
  });
});

(windows ? describe.skip : describe)("names on the disk", () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "thint-quoting-"));
    for (const dir of ["(auth)", "[slug]", "My Project", "it's", "$(touch pwned)", "R&D"]) fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, "a;b.txt"), "");
    fs.symlinkSync("My Project", path.join(root, "linked"));
    fs.symlinkSync("nowhere", path.join(root, "broken"));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const typed = async (line: string, shell: Shell) => {
    const blob = await getSuggestions(line, root, shell);
    return Object.fromEntries((blob?.suggestions ?? []).map((s) => [s.name, calculateReplacement(blob?.activeToken, s, shell)?.insertText.trimEnd()]));
  };

  test("each goes in protected", async () => {
    expect(await typed("cd ", Zsh)).toEqual(
      expect.objectContaining({
        "(auth)": "\\(auth\\)/",
        "[slug]": "\\[slug\\]/",
        "My Project": "My\\ Project/",
        "it's": "it\\'s/",
        "$(touch pwned)": "\\$\\(touch\\ pwned\\)/",
        "R&D": "R\\&D/",
      }),
    );
    expect(await typed("cd ", Pwsh)).toEqual(expect.objectContaining({ "it's": "'it''s/'", "R&D": "'R&D/'" }));
    expect((await typed("cat ", Bash))["a;b.txt"]).toBe("a\\;b.txt");
  });

  test("a link is what it points to, and one that points nowhere is still a file to remove", async () => {
    expect((await typed("cd ", Zsh)).linked).toBe("linked/");
    expect(Object.keys(await typed("cd ", Zsh))).not.toContain("broken");
    expect(Object.keys(await typed("rm ", Zsh))).toContain("broken");
  });

  test("a variable in front stays open", async () => {
    process.env.THINT_TEST_ROOT = root;
    expect((await typed("cd $THINT_TEST_ROOT/My", Zsh))["My Project"]).toBe("$THINT_TEST_ROOT/My\\ Project/");
    expect((await typed("cd $env:THINT_TEST_ROOT/My", Pwsh))["My Project"]).toBe('"$env:THINT_TEST_ROOT/My Project/"');
    delete process.env.THINT_TEST_ROOT;
  });
});
