// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

// Your own order of the list. Shift+Up / Shift+Down (or Alt+Up / Alt+Down) on a selected entry moves it, and the
// order is kept per spot in a command line: what you arrange after `pnpm` applies every time you type `pnpm`.
// Entries you placed come first, in your order, among the ones that match what you typed.

import fs from "node:fs";
import path from "node:path";

import { allResourcesPath } from "../utils/constants.js";
import log from "../utils/log.js";

export const orderPath = () => process.env.THINT_ORDER_FILE ?? path.join(allResourcesPath, "order.json");

type Orders = Record<string, string[]>;

let cache: { key: string; orders: Orders } | undefined;

// Read again whenever the file changed: every tab keeps running, and an order set or forgotten in one of them (or by
// `thint order reset`) counts in all of them. Kept forever, the old order came back with the next move in another tab.
const load = (): Orders => {
  let key = "none";
  try {
    const { mtimeMs, size, ino } = fs.statSync(orderPath());
    key = `${orderPath()}|${ino}|${mtimeMs}|${size}`;
  } catch {
    // no order set yet
  }
  if (cache?.key === key) return cache.orders;
  let orders: Orders = {};
  try {
    const parsed = key === "none" ? undefined : (JSON.parse(fs.readFileSync(orderPath(), "utf8")) as unknown);
    if (parsed != null && typeof parsed === "object") orders = parsed as Orders;
  } catch {
    // a broken file counts as none
  }
  cache = { key, orders };
  return orders;
};

const save = (orders: Orders) => {
  try {
    fs.mkdirSync(path.dirname(orderPath()), { recursive: true });
    fs.writeFileSync(orderPath(), JSON.stringify(orders, null, 2) + "\n");
  } catch (e) {
    log.debug({ msg: "could not save the list order", e: (e as Error).message });
  }
};

// The position you gave an entry after these words, or undefined when you never placed it. The file is looked at once
// for a whole list, not for each entry: with 8,000 branches that took 50 ms at every key.
export const orderAfter = (context: string): ((name: string) => number | undefined) => {
  const places = new Map((load()[context] ?? []).map((name, index) => [name, index]));
  return (name) => places.get(name);
};

export const orderRank = (context: string, name: string): number | undefined => orderAfter(context)(name);

// `names` is the list as it should look from the top; entries not in it keep their usual place after them
export const setOrder = (context: string, names: string[]) => {
  const all = load();
  const kept = (all[context] ?? []).filter((n) => !names.includes(n));
  all[context] = [...names, ...kept];
  save(all);
};

export const hasCustomOrder = (): boolean => Object.keys(load()).length > 0;

export const listOrders = (): Record<string, string[]> => ({ ...load() });

// forgets the order after these words, or every order when no words are given; returns how many were removed
export const resetOrder = (context?: string): number => {
  const all = load();
  const keys = context == null ? Object.keys(all) : Object.keys(all).filter((k) => k === context);
  for (const k of keys) delete all[k];
  save(all);
  return keys.length;
};

// for tests
export const reloadOrder = () => {
  cache = undefined;
};
