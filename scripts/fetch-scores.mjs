// Fetch final scores from MaxPreps for every team with a `maxpreps` path in
// config.js and write data/scores.json. Runs on a schedule in GitHub Actions;
// the page merges these results into the schedule client-side.
//
// MaxPreps schedule pages are Next.js: game data is the `contests` prop, found
// in the __NEXT_DATA__ blob (old layout) or the streamed self.__next_f chunks
// (App Router layout, since 2026-12-09). Entries are positional arrays, so we
// extract defensively — anything that doesn't match is skipped, never fatal.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SEASONS } from "../config.js";
import { fetchWithRetry } from "./http.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "data", "scores.json");

// Previous sync, used to skip no-op writes and to carry a team forward when its
// fetch fails — otherwise one blocked request blanks that team on the live site
// until the next good run.
let previous = null;
if (existsSync(OUT)) {
  try { previous = JSON.parse(readFileSync(OUT, "utf8")); } catch { /* treat as absent */ }
}

// Returns the raw contests array, or null if the page has none we can find.
function extractContests(html) {
  // Old Pages Router layout: one __NEXT_DATA__ JSON blob.
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>(.*?)<\/script>/s);
  if (m) {
    const contests = JSON.parse(m[1])?.props?.pageProps?.contests;
    if (Array.isArray(contests)) return contests;
  }
  // App Router layout (MaxPreps switched on 2026-12-09): the same props are
  // streamed as strings in self.__next_f.push([1,"..."]) chunks. Join them and
  // pull out the "contests":[...] array; it has the same positional shape.
  let flight = "";
  for (const p of html.matchAll(/self\.__next_f\.push\((\[.*?\])\)<\/script>/gs)) {
    try {
      const arr = JSON.parse(p[1]);
      if (typeof arr[1] === "string") flight += arr[1];
    } catch { /* not a data chunk */ }
  }
  // "contests" can appear more than once; keep the longest array.
  let best = null;
  for (const k of flight.matchAll(/"contests":\[/g)) {
    const arr = sliceJsonArray(flight, k.index + k[0].length - 1);
    if (arr && (!best || arr.length > best.length)) best = arr;
  }
  return best;
}

// Parse the JSON array that starts at text[start] === "[" by bracket matching.
function sliceJsonArray(text, start) {
  let depth = 0, inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      if (--depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

// A "team entry" is an array holding [... , "W"|"L"|"T", score, ..., shortName, ...].
function readTeamEntry(entry) {
  if (!Array.isArray(entry)) return null;
  let letter = null, score = null;
  for (let i = 0; i < entry.length - 1; i++) {
    if ((entry[i] === "W" || entry[i] === "L" || entry[i] === "T") && typeof entry[i + 1] === "number") {
      letter = entry[i];
      score = entry[i + 1];
      break;
    }
  }
  // short display name: first string after the team-URL element. (That URL
  // used to end in /<season>/schedule/ but MaxPreps dropped the suffix in
  // Sep 2026 — match any maxpreps.com team URL so both shapes work.)
  let name = null;
  const urlIdx = entry.findIndex((x) => typeof x === "string" && /^https?:\/\/www\.maxpreps\.com\//.test(x));
  if (urlIdx !== -1 && typeof entry[urlIdx + 1] === "string") name = entry[urlIdx + 1];
  if (!name) return null;
  return { name: name.replace(/\*+$/, "").trim(), letter, score };
}

function gameDateFrom(contest) {
  // most reliable: the boxscore URL ends /M-D-YYYY/
  for (const el of contest) {
    if (typeof el === "string" && el.includes("/game/")) {
      const m = el.match(/\/(\d{1,2})-(\d{1,2})-(\d{4})\//);
      if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
    }
  }
  // fallback: an ISO datetime that is NOT a creation timestamp is hard to tell
  // apart, so take the last ISO string (game datetime follows created-at).
  const isos = contest.filter((el) => typeof el === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}/.test(el));
  return isos.length ? isos[isos.length - 1].slice(0, 10) : null;
}

function parseContests(contests) {
  if (!Array.isArray(contests)) return [];
  const out = [];
  for (const contest of contests) {
    if (!Array.isArray(contest) || !Array.isArray(contest[0])) continue;
    const entries = contest[0].map(readTeamEntry).filter(Boolean);
    if (entries.length !== 2) continue;
    const us = entries.find((e) => /windsor/i.test(e.name));
    const them = entries.find((e) => !/windsor/i.test(e.name));
    if (!us || !them || !us.letter || typeof us.score !== "number" || typeof them.score !== "number") continue;
    const date = gameDateFrom(contest);
    if (!date) continue;
    out.push({ date, opponent: them.name, letter: us.letter, us: us.score, them: them.score });
  }
  return out;
}

const result = { generated: new Date().toISOString(), teams: {} };
let hadError = false;
let fetchedAny = false; // a real fetch succeeded (carried-forward data does not count)

for (const season of SEASONS) {
  for (const team of season.teams) {
    if (!team.maxpreps) continue;
    const url = `https://www.maxpreps.com${team.maxpreps}`;
    try {
      const res = await fetchWithRetry(url);
      const contests = extractContests(await res.text());
      if (!contests) throw new Error("no contests data found (page layout changed?)");
      const scores = parseContests(contests);
      // Canary: if the raw contests visibly contain W/L results but we parsed
      // none, the page shape changed — fail loudly instead of syncing nothing.
      const raw = JSON.stringify(contests);
      if (!scores.length && /"[WL]",\d/.test(raw.replace(/",\s*/g, '",'))) {
        throw new Error("contests contain results but none parsed (page shape changed?)");
      }
      result.teams[team.slug] = scores;
      fetchedAny = true;
      console.log(`${team.slug}: ${scores.length} result(s) from ${url}`);
    } catch (err) {
      console.error(`${team.slug}: FAILED ${url} — ${err.message}`);
      hadError = true;
      const carried = previous?.teams?.[team.slug];
      if (carried?.length) {
        result.teams[team.slug] = carried;
        console.error(`${team.slug}: carrying ${carried.length} previous result(s) forward`);
      }
    }
    await new Promise((r) => setTimeout(r, 1500)); // be polite
  }
}

// Never clobber good data with an empty/failed run.
if (hadError && !fetchedAny && existsSync(OUT)) {
  console.error("All fetches empty/failed — keeping existing scores.json");
  process.exit(1);
}

mkdirSync(dirname(OUT), { recursive: true });

// Skip the write (and the downstream commit) when nothing but the timestamp changed.
if (previous && JSON.stringify(previous.teams) === JSON.stringify(result.teams)) {
  console.log("No score changes.");
  process.exit(0);
}
writeFileSync(OUT, JSON.stringify(result, null, 1) + "\n");
console.log(`Wrote ${OUT}`);
