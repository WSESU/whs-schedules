// Parser smoke test against the live grids: every non-empty cell must become
// a game or a note (no silent drops), and per-team counts are printed for
// eyeballing against the sheet.
import { SEASONS, csvUrl, htmlUrl } from "../config.js";
import { parseCSV, parseGrid, normalizeHeader, parseCell, parseStruck, struckKey } from "../parser.js";

let failures = 0;

for (const season of SEASONS) {
  const res = await fetch(csvUrl(season));
  if (!res.ok) { console.error(`FAIL fetch ${season.id}: HTTP ${res.status}`); failures++; continue; }
  const csv = await res.text();
  const hres = await fetch(htmlUrl(season));
  const struck = hres.ok ? parseStruck(await hres.text()) : null;
  const { teams, warnings } = parseGrid(csv, season, struck);
  console.log(`\n=== ${season.label} ===`);
  if (!hres.ok) { console.log(`  WARNING: HTML view HTTP ${hres.status} (strikethrough not checked)`); failures++; }
  else console.log(`  struck through (hidden): ${struck.size ? [...struck].join("  ·  ") : "none"}`);
  for (const w of warnings) { console.log(`  WARNING: ${w}`); failures++; }

  // no-silent-drop check: count non-empty cells under each mapped column
  const rows = parseCSV(csv);
  const headerRow = rows[0].map(normalizeHeader);
  for (const team of season.teams) {
    const idx = headerRow.findIndex((h) => h === normalizeHeader(team.header));
    if (idx === -1) continue;
    let nonEmpty = 0;
    for (let r = 1; r < rows.length; r++) {
      const hasDate = /^\d{1,2}\/\d{1,2}$/.test(String(rows[r][1] || "").trim());
      const struckCell = struck && struck.has(struckKey(rows[r][1], rows[r][idx]));
      if (hasDate && String(rows[r][idx] || "").trim() && !struckCell) nonEmpty++;
    }
    const entries = teams[team.slug] || [];
    const games = entries.filter((e) => e.kind === "game").length;
    const notes = entries.filter((e) => e.kind === "note").length;
    const status = nonEmpty === entries.length ? "ok" : `MISMATCH cells=${nonEmpty}`;
    if (nonEmpty !== entries.length) failures++;
    console.log(`  ${team.slug.padEnd(6)} ${String(games).padStart(3)} games ${String(notes).padStart(3)} notes  (${status})`);
    for (const e of entries.filter((e) => e.kind === "game").slice(0, 3)) {
      console.log(`         e.g. ${e.date.toDateString()} ${e.away ? "@" : "vs"} ${e.opponent}${e.time ? " " + e.time : ""}${e.venue ? " [" + e.venue + "]" : ""}`);
    }
  }
}

// strikethrough cases (HTML shaped like Google's htmlview)
{
  const html = `<style>.ritz .waffle .s3{color:#000;}.ritz .waffle .s9{text-decoration:line-through;color:#000;}</style>
<table><tr><td class="s3">Day</td><td class="s3">Date</td><td class="s3">Boys</td></tr>
<tr><td class="s3">Wed</td><td class="s3">12/23</td><td class="s9">@ Thetford 7:00PM</td><td class="s3">@ Thetford 5:30PM</td></tr>
<tr><td class="s3">Fri</td><td class="s3">1/8</td><td class="s3"><span style="text-decoration:line-through">Springfield 7:00PM</span></td><td class="s3"><span style="text-decoration:line-through">Old</span> New 5:30PM</td></tr>
<tr><td class="s3" colspan="3">Theater &amp; Music - no games</td></tr></table>`;
  const got = [...parseStruck(html)].sort();
  const want = ["1/8|Springfield 7:00PM", "12/23|@ Thetford 7:00PM"];
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`\n=== strikethrough ===\n  ${ok ? "ok  " : "FAIL"} struck cell + fully struck text found; partly struck and unstruck cells kept ${ok ? "" : JSON.stringify(got)}`);
  const ok2 = parseStruck("").size === 0 && parseStruck(null).size === 0;
  if (!ok2) failures++;
  console.log(`  ${ok2 ? "ok  " : "FAIL"} no HTML -> nothing struck`);
}

// targeted cell-grammar cases
const cases = [
  ["@ Woodstock 4:00PM", { kind: "game", away: true, opponent: "Woodstock", time: "4:00PM" }],
  ["Hillsboro 10:00", { kind: "game", away: false, opponent: "Hillsboro", time: "10:00" }],
  ["JV @ Bellows Falls 3:30", { kind: "game", away: true, opponent: "Bellows Falls", squad: "JV" }],
  ["@ B&B", { kind: "game", away: true, opponent: "B&B" }],
  ["Sr. Night Bellows Falls 7:00PM", { kind: "game", opponent: "Bellows Falls", note: "Sr. Night" }],
  ["PPD - Woodstock 4:30", { kind: "game", opponent: "Woodstock", status: "postponed" }],
  ["Cancelled - @ Thetford 4:30PM", { kind: "game", away: true, opponent: "Thetford", status: "cancelled" }],
  ["Woodstock 4:30 W 21-14", { kind: "game", opponent: "Woodstock", manualResult: { letter: "W", us: 21, them: 14 } }],
  ["1st Practice", { kind: "note" }],
  ["Labor Day", { kind: "note" }],
  ["OPEN", { kind: "note" }],
  ["Boys Playdowns", { kind: "note" }],
  ["Theater Performances - No Home Scrimages or Games", { kind: "note" }],
  ["@ Crown Point (SVL) TBD", { kind: "game", away: true, time: "TBD" }],
  ["", null],
  ["   ", null],
];
console.log("\n=== cell grammar ===");
for (const [input, want] of cases) {
  const got = parseCell(input);
  let ok = true;
  if (want === null) ok = got === null;
  else if (!got) ok = false;
  else for (const k of Object.keys(want)) {
    const g = got[k], w = want[k];
    if (typeof w === "object" && w !== null) {
      ok = ok && g && Object.keys(w).every((kk) => g[kk] === w[kk]);
    } else ok = ok && g === w;
  }
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${JSON.stringify(input)} -> ${JSON.stringify(got)}`);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
