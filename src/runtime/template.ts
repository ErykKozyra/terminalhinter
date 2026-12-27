// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import fsAsync from "node:fs/promises";
import path from "node:path";

import log from "../utils/log.js";
import { readDirectory } from "./templateCache.js";

type Entry = { name: string; type: "folder" | "file" };

// the files and folders in a folder, a symbolic link as what it points to
const entriesOf = async (cwd: string, signal?: AbortSignal): Promise<Entry[]> => {
  const entries = await Promise.all(
    (await readDirectory(cwd, signal)).map(async (f): Promise<Entry | undefined> => {
      if (f.isDirectory()) return { name: f.name, type: "folder" };
      if (f.isFile()) return { name: f.name, type: "file" };
      if (!f.isSymbolicLink()) return;
      try {
        return { name: f.name, type: (await fsAsync.stat(path.join(cwd, f.name))).isDirectory() ? "folder" : "file" };
      } catch {
        return { name: f.name, type: "file" }; // it points nowhere, and rm still has to find it
      }
    }),
  );
  return entries.filter((e): e is Entry => e != null);
};

const filepathsTemplate = async (cwd: string, signal?: AbortSignal): Promise<Fig.TemplateSuggestion[]> =>
  (await entriesOf(cwd, signal)).map(({ name, type }) => ({ name, priority: 55, context: { templateType: "filepaths" }, type }));

const foldersTemplate = async (cwd: string, signal?: AbortSignal): Promise<Fig.TemplateSuggestion[]> =>
  (await entriesOf(cwd, signal))
    .filter(({ type }) => type === "folder")
    .map(({ name, type }) => ({ name, priority: 55, context: { templateType: "folders" }, type }));

// TODO: implement history template
const historyTemplate = (): Fig.TemplateSuggestion[] => {
  return [];
};

// TODO: implement help template
const helpTemplate = (): Fig.TemplateSuggestion[] => {
  return [];
};

export const runTemplates = async (template: Fig.TemplateStrings[] | Fig.Template, cwd: string, signal?: AbortSignal): Promise<Fig.TemplateSuggestion[]> => {
  const templates = template instanceof Array ? template : [template];
  return (
    await Promise.all(
      templates.map(async (t) => {
        try {
          switch (t) {
            case "filepaths":
              return await filepathsTemplate(cwd, signal);
            case "folders":
              return await foldersTemplate(cwd, signal);
            case "history":
              return historyTemplate();
            case "help":
              return helpTemplate();
          }
        } catch (e) {
          log.debug({ msg: "template failed", e, template: t, cwd });
          return [];
        }
      }),
    )
  ).flat();
};
