// Copyright (c) 2026 Eryk Kozyra.
// Licensed under the MIT License.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { commandEnv } from "../../utils/shellEnv.js";

// Runs a program and gives back its output, or "" when it is missing, fails or takes too long. Never throws.
export const run = (command: string, args: string[], cwd?: string, timeout = 1500): Promise<string> =>
  new Promise((resolve) => {
    try {
      execFile(command, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: { ...commandEnv(), NO_COLOR: "1" } }, (error, stdout) =>
        resolve(error != null && !stdout ? "" : String(stdout)),
      );
    } catch {
      resolve("");
    }
  });

// Remembers an answer for a while per key, and shares one call between requests made at the same time.
export const memo = <T>(ttlMs: number) => {
  const entries = new Map<string, { at: number; value: Promise<T> }>();
  return (key: string, make: () => Promise<T>): Promise<T> => {
    const hit = entries.get(key);
    if (hit != null && Date.now() - hit.at < ttlMs) return hit.value;
    const value = make();
    entries.set(key, { at: Date.now(), value });
    if (entries.size > 200) entries.delete(entries.keys().next().value as string);
    return value;
  };
};

export const findUp = (start: string, names: string[]): string | undefined => {
  let dir = path.resolve(start);
  for (;;) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
};

export const readText = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

// the way git says it: "6 seconds ago", "3 minutes ago", "2 days ago"
export const relativeAge = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"} ago`;
  if (s < 90) return unit(s, "second");
  const m = Math.round(s / 60);
  if (m < 90) return unit(m, "minute");
  const h = Math.round(m / 60);
  if (h < 36) return unit(h, "hour");
  const d = Math.round(h / 24);
  if (d < 14) return unit(d, "day");
  if (d < 70) return unit(Math.round(d / 7), "week");
  if (d < 365) return unit(Math.round(d / 30), "month");
  return unit(Math.round(d / 365), "year");
};

export const tildify = (dir: string, home = process.env.HOME ?? ""): string =>
  home && (dir === home || dir.startsWith(home + path.sep)) ? "~" + dir.slice(home.length) : dir;

// Levenshtein distance, stops early once it is past `max`
export const editDistance = (a: string, b: string, max = 3): number => {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let before: number[] = [];
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      // a swap of two neighbours counts as one edit: "gti" for "git"
      let value = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, (before[j - 2] ?? value) + 1);
      cur.push(value);
      best = Math.min(best, value);
    }
    if (best > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length];
};

// the closest name to `word`, if it is near enough to be a typo
// `preferred` (the programs on PATH and the aliases) comes before a name that only has a spec, even one letter
// further: `awl` is awk the user has, not aws they may not have, and `cls` is ls, not the serverless `sls`. A
// spec-only name is still the fix when nothing installed is near (`nvm` is a shell function, not on PATH).
// keys next to each other on a QWERTY keyboard: a finger that slips hits one of these
const keyRows = ["1234567890-", "qwertyuiop[", "asdfghjkl;'", "zxcvbnm,./"];
const keyAt = new Map<string, [number, number]>();
keyRows.forEach((row, r) => [...row].forEach((key, c) => keyAt.set(key, [r, c])));
const nextKeys = (a: string, b: string) => {
  const [p, q] = [keyAt.get(a.toLowerCase()), keyAt.get(b.toLowerCase())];
  return p != null && q != null && Math.abs(p[0] - q[0]) <= 1 && Math.abs(p[1] - q[1]) <= 1;
};
// every letter that differs was a slip to a neighbouring key: `awl` is awk (l is next to k), not aws
const slipsOnly = (word: string, name: string) =>
  word.length === name.length && [...word].every((ch, i) => ch === name[i] || nextKeys(ch, name[i])) && word !== name;

export const closest = (word: string, names: Iterable<string>, max = word.length <= 4 ? 1 : 2, preferred?: Set<string>): string | undefined => {
  let best: string | undefined;
  let bestScore = max + 1;
  const sorted = [...word].sort().join("");
  const all = [...names];
  // a known name is not a typo: `git` not installed is not a reason to offer `gt`
  if (all.includes(word)) return undefined;
  for (const name of all) {
    const d = editDistance(word, name, max);
    if (d > max) continue;
    // on a tie, a name of the same length wins (a swap or a wrong letter, "gti" → git rather than gt), and one
    // made of the same letters wins over that
    const score =
      d +
      (name.length === word.length ? 0 : 0.5) -
      ([...name].sort().join("") === sorted ? 0.25 : 0) -
      (slipsOnly(word, name) ? 0.05 : 0) +
      (preferred && !preferred.has(name) ? 0.6 : 0);
    if (score < bestScore) {
      best = name;
      bestScore = score;
    }
  }
  return best;
};

// The programs in the folders on PATH, by the name you type (`node`, not `node.exe`). Read when a command was not
// found, and kept for a minute so a run of typos does not read the folders again.
let pathCache: { key: string; at: number; names: Set<string> } | undefined;
export const pathCommands = (env: NodeJS.ProcessEnv = commandEnv(), platform = process.platform): Set<string> => {
  const key = (env.PATH ?? env.Path ?? "") + "|" + (env.PATHEXT ?? "");
  if (pathCache && pathCache.key === key && Date.now() - pathCache.at < 60_000) return pathCache.names;
  const exts = platform === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean) : [];
  const names = new Set<string>();
  for (const dir of key.split("|")[0].split(path.delimiter)) {
    if (!dir) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (platform !== "win32") {
        names.add(entry);
        continue;
      }
      const ext = path.extname(entry).toLowerCase();
      if (exts.includes(ext)) names.add(entry.slice(0, -ext.length).toLowerCase());
    }
  }
  pathCache = { key, at: Date.now(), names };
  return names;
};

// Words that look like secrets never get stored or shown from history: values after --token or --password,
// NAME_KEY=value assignments, and long random strings.
const secretShapes = [
  /\b(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|private-token|cookie):\s*\S/i, // curl -H "Authorization: Bearer ..."
  /_?auth_?token\b/i, // npm config set //registry.npmjs.org/:_authToken ...
  /\b(npm|glpat|pypi|dop_v1|hf)[-_][A-Za-z0-9_-]{16,}/, // npm, GitLab, PyPI, DigitalOcean, Hugging Face tokens
  /\bredis-cli\b.*\s-a\s*\S/,
  /\bopenssl\b.*\s-(k|pass|passin|passout)\s+\S/,
  /\bhtpasswd\b.*\s-[a-zA-Z]*b/,
  /\bbearer\s+[\w.~+/-]{8,}/i,
  /\b\w+:\/\/[^\s/:@]+:[^\s/@]+@/, // https://user:pass@host
  // curl -u admin:s3cr3t and --user admin:s3cr3t. In docker run -u app:app it is a user and a group, there only a curl
  // that runs in the container counts.
  /^(?!.*\b(docker|docker-compose|podman|nerdctl)\b).*\s(-u\s*|--user[\s=])['"]?(?!\d+:\d+\b)[^\s:'"$)]+:\S+/,
  /\b(curl|wget|https?|xh)\b.*\s(-u\s*|--user[\s=])['"]?[^\s:'"$)]+:\S+/,
  /\b(mysql|mysqldump|mariadb)\b.*\s-p\S/, // mysql -pHunter2
  /\b(docker|podman|helm|npm|buildah|oras|skopeo)\b[^|;&]*?\slogin\b.*\s(-p|--password)[\s=]?\S/, // helm registry login -p x
  /\bsshpass\b.*\s-p\s*\S/,
  /\b(un)?zip\b.*\s-P\s*\S/,
  /\bssh-keygen\b.*\s-N\s*['"]?[^\s'"]/,
  // aws configure set aws_secret_access_key x, git config github.token x
  /\bconfig(ure)?\s+(set\s+)?(-\S+\s+)*[\w.:/-]*(secret|token|passw(or)?d)[\w.:/-]*[\s=]+[^\s-]/i,
  /\bconfigure\s+set\s+\S*access_key\S*\s+\S/i,
  // set -gx API_TOKEN x in fish, $env:API_TOKEN = 'x' and $password = "x" in PowerShell
  /\bset\s+(-\S+\s+)*\w*(token|secret|passw(or)?d|api_?key|access_?key|private_?key|credentials?)\w*\s+[^\s<>|&;-]/i,
  /\$(env:)?\w*(token|secret|passw(or)?d|api_?key|access_?key|private_?key|credentials?)\w*\s*=\s*[^\s=]/i,
  /\bConvertTo-SecureString\b.*\S/i,
  // kubectl create secret generic x --from-literal=key=x, gh secret set KEY --body x, fly secrets set KEY=x
  /--from-literal[\s=]\S+=\S/,
  /\bsecrets?\s+(set|put|add|create)\b.*(\s(-b|--body|-v|--value)[\s=]?\S|\s\w+=\S)/i,
  /--secret-string[\s=]\S/,
  /\b(echo|printf)\b.*\|.*(--password-stdin|\bsudo\b.*\s-S\b|\bchpasswd\b)/, // echo hunter2 | sudo -S ...
];

// a run of 32+ letters and digits that switches between capitals, small letters and digits as often as random text
// does; CamelCase file names and paths (src/components/UserProfileSettingsPanel2) switch far less
const randomLooking = (word: string): boolean =>
  word.split(/[/+_-]/).some((part) => {
    if (part.length < 32 || !/\d/.test(part) || !/[a-z]/.test(part) || !/[A-Z]/.test(part)) return false;
    const kind = (c: string) => (/\d/.test(c) ? 0 : /[a-z]/.test(c) ? 1 : 2);
    let changes = 0;
    for (let i = 1; i < part.length; i++) if (kind(part[i]) !== kind(part[i - 1])) changes++;
    return changes / part.length >= 0.3;
  });

// tokens that announce themselves: GitHub, GitLab, OpenAI and Anthropic, Slack, AWS access keys, Google API keys
const knownTokens =
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|sk-(?:proj-|ant-)?[\w-]{20,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35})/;

export const looksSecret = (command: string): boolean =>
  secretShapes.some((shape) => shape.test(command)) ||
  knownTokens.test(command) ||
  // --token x, --password=x, and NAME_TOKEN=x / api_key=x (a whole word, so --tokenizer=gpt2 is not one)
  /(--?(token|password|passwd|passphrase|secret|api[-_]?key|auth)[= ]\S)|(\b[A-Z0-9_]*(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_KEY|CREDENTIALS?)(_[A-Z0-9]+)*=\S)/i.test(
    command,
  ) ||
  // --pass x and --db-pass=x, but not ansible's --ask-pass or the -pass 1 of ffmpeg
  /(?<!ask)(?<!become)-pass[= ](?![123](\s|$))[^\s-]/i.test(command) ||
  // DB_PASS=x, MYSQL_PWD=x and pass=x; PWD= alone is the current folder
  /(^|[^A-Za-z0-9_])([A-Za-z0-9_]*_)?pass(_\w+)?=[^\s&]|\w_pwd=\S/i.test(command) ||
  command.split(/[\s"'=:@]+/).some(randomLooking);
