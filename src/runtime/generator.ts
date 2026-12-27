// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import os from "node:os";

import { runTemplates } from "./template.js";
import { buildExecuteShellCommand } from "./utils.js";
import { endTiming, startTiming } from "../utils/performance.js";
import { commandEnv } from "../utils/shellEnv.js";

const getGeneratorContext = (cwd: string): Fig.GeneratorContext => {
  return {
    // Windows sets no HOME, and the specs build ~/.ssh/config and the like from it
    environmentVariables: {
      HOME: os.homedir(),
      ...Object.fromEntries(Object.entries(commandEnv()).filter((entry): entry is [string, string] => entry[1] != null)),
    },
    currentWorkingDirectory: cwd,
    currentProcess: "", // TODO: define current process
    sshPrefix: "", // deprecated, should be empty
    isDangerous: false,
    searchTerm: "", // TODO: define search term
  };
};

// The output the specs were written for has no line breaks around it. With the one at the end npm uninstall looked for
// its package.json in a folder that does not exist. Spaces at the start stay: in " M src/a.ts" the first one says that
// the file is not staged yet, and without it the only changed file stood behind every folder after git add.
const withoutOuterBreaks = (text: string): string => text.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");

export const executeGenerator = async (generator: Fig.Generator, tokens: string[], cwd: string, signal?: AbortSignal): Promise<Fig.Suggestion[]> => {
  const generatorTiming = startTiming();
  try {
    signal?.throwIfAborted();
    const { script, postProcess, scriptTimeout, splitOn, custom, template, filterTemplateSuggestions } = generator;
    const run = buildExecuteShellCommand(scriptTimeout ?? 5000, signal);
    // A program a spec asks without naming a folder runs in yours: thint itself stays where the tab was opened, so after
    // a cd git branch -d and cargo run --bin listed what is there.
    const executeShellCommand: Fig.ExecuteCommandFunction = async (input) => {
      const output = await run({ ...input, cwd: input.cwd ?? cwd });
      return { ...output, stdout: withoutOuterBreaks(output.stdout), stderr: withoutOuterBreaks(output.stderr) };
    };
    const suggestions: Fig.Suggestion[] = [];

    if (script) {
      const shellInput = typeof script === "function" ? script(tokens) : script;
      const scriptOutput = Array.isArray(shellInput)
        ? await executeShellCommand({ command: shellInput.at(0) ?? "", args: shellInput.slice(1), cwd })
        : await executeShellCommand({ ...shellInput, cwd });

      const scriptStdout = scriptOutput.stdout.trimEnd();
      if (postProcess) {
        suggestions.push(...postProcess(scriptStdout, tokens));
      } else if (splitOn) {
        suggestions.push(...scriptStdout.split(splitOn).map((name) => ({ name })));
      }
    }

    if (custom) {
      suggestions.push(...(await custom(tokens, executeShellCommand, getGeneratorContext(cwd))));
    }

    if (template != null) {
      const templateSuggestions = await runTemplates(template, cwd, signal);
      suggestions.push(...(filterTemplateSuggestions ? filterTemplateSuggestions(templateSuggestions) : templateSuggestions));
    }

    signal?.throwIfAborted();
    return suggestions.filter((suggestion) => suggestion != null);
  } finally {
    endTiming("runtime.runGenerator", generatorTiming);
  }
};

export const getGeneratorQueryTerm = (generator: Fig.Generator, rawToken: string): string => {
  // the specs cut the typed folder off at "/" only; on Windows `cd src\comp` is the same as `cd src/comp`, or the
  // whole `src\comp` became the search and nothing in src matched it
  const token = process.platform === "win32" && generator.getQueryTerm != null && generator.getQueryTerm !== "\\" ? rawToken.replace(/\\/g, "/") : rawToken;
  if (typeof generator.getQueryTerm === "function") return generator.getQueryTerm(token);
  if (generator.getQueryTerm == null) return token;
  const delimiterIndex = token.lastIndexOf(generator.getQueryTerm);
  return delimiterIndex === -1 ? token : token.slice(delimiterIndex + generator.getQueryTerm.length);
};
