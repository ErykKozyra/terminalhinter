// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import fsAsync from "node:fs/promises";
import path from "node:path";

import log from "../utils/log.js";
import { readDirectory } from "./templateCache.js";

type Entry = { name: string; type: "folder" | "file" };

// What a link points to, remembered for a while. A link into a network folder that is gone has no answer for minutes and
// holds one of the four threads Node reads files with, so only two links are read at a time, one without an answer counts
// as a file, and so do all others while two of them hang. A link that points nowhere is a file too: rm has to find it.
const linkTypes = new Map<string, { until: number; type: Entry["type"] }>();
const linksAtOnce = 2;
const linkPatience = 100;
const linkMemory = 10_000;
let reading = 0;
let hanging = 0;
const waiting: (() => void)[] = [];

const readLink = async (file: string): Promise<Entry["type"]> => {
  while (reading === linksAtOnce) {
    if (hanging === linksAtOnce) return "file";
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  reading++;
  const type = await new Promise<Entry["type"] | undefined>((resolve) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      hanging++;
      if (hanging === linksAtOnce) waiting.splice(0).forEach((wake) => wake());
      resolve(undefined);
    }, linkPatience);
    const answer = (type: Entry["type"]) => {
      clearTimeout(timer);
      if (late) hanging--;
      reading--;
      waiting.pop()?.();
      resolve(type);
    };
    fsAsync.stat(file).then(
      (stat) => answer(stat.isDirectory() ? "folder" : "file"),
      () => answer("file"),
    );
  });
  if (linkTypes.size > 20_000) linkTypes.clear();
  linkTypes.set(file, { until: Date.now() + (type == null ? 6 : 1) * linkMemory, type: type ?? "file" });
  return type ?? "file";
};

const typeOfLink = (file: string): Entry["type"] | Promise<Entry["type"]> => {
  const known = linkTypes.get(file);
  return known != null && known.until > Date.now() ? known.type : readLink(file);
};

// the files and folders in a folder, a symbolic link as what it points to
const entriesOf = async (cwd: string, signal?: AbortSignal): Promise<Entry[]> => {
  const entries = (await readDirectory(cwd, signal)).flatMap((f): (Entry | Promise<Entry>)[] => {
    if (f.isDirectory()) return [{ name: f.name, type: "folder" }];
    if (f.isFile()) return [{ name: f.name, type: "file" }];
    if (!f.isSymbolicLink()) return [];
    const type = typeOfLink(path.join(cwd, f.name));
    return [typeof type === "string" ? { name: f.name, type } : type.then((type) => ({ name: f.name, type }))];
  });
  return Promise.all(entries);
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
