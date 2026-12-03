import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Allowed, APPS, SCAN_TEST_MS, SHARED, describeHit, scanSource, sourcesUnder, unaccountedHits } from "./owner-text-scan.js";

// BOS-3447 (BOS-3438 design, N4 / case 6): one "who acts next" for every alert. Case 6 of BOS-3436: a banner named the CEO as
// acting after the card had moved on, because each screen worked out "who has it" from the rung its own way.
// actsNext (packages/shared/src/acts-next.ts) is now the only function that turns a card's rung and forAgentId into who is on it.
//
// Two checks, so a new writer fails here and not on a screen:
//   1. SHAPES: the words only actsNext and holdsLine may write ("plans to act by", "has it and", "with the CEO until"), and a
//      rung or hop picked apart into a holder's name ("the CEO", "the owner", "the Scrum Master", "the agent named to fix it")
//      on one line. A line outside acts-next.ts that does either fails, unless it is listed in ALLOWED with why.
//   2. PLACES: every file that says who is on an alert imports and calls actsNext (or holdsLine). The list below is the review's
//      list of places; a place that stops calling it fails, and a new place is added here.

/** The places that say who is acting on an alert, each reading actsNext. The review lists them too. */
export const PLACES: Array<{ file: string; says: string }> = [
  { file: "server/src/services/line-faults.ts", says: "the Merges are stuck banner: who has the fault card and whether they started a run (holdsLine)" },
  { file: "server/src/services/decisions.ts", says: "withTeam: the holder and the plan line on Decisions → Being handled by the team" },
  { file: "server/src/services/second-open-card.ts", says: "an agent's own card list: with the CEO until HH:MM UTC, or on the owner's queue" },
  { file: "server/src/services/stuck-ledger.ts", says: "server_status faults (acts next, plan time) and the not-delivered reason" },
  { file: "server/src/services/alert-ladder.ts", says: "hop history, skip reasons, 'That alert is with X now' and the wake notes' next step (LABEL)" },
  { file: "server/src/services/watchdog.ts", says: "the open-issues list: 'Passed to X' in what was done" },
  { file: "server/src/mcp-watchdog.ts", says: "pass_alert's reply: where the alert is now" },
  { file: "web/src/components/OpenIssues.tsx", says: "Settings open issues: 'With X since …' and the CSV holder" },
  { file: "web/src/pages/Decisions.tsx", says: "the card list's 'for X' tag" },
];

/** Words only acts-next.ts writes. */
const OWN_WORDS = [/plans? to act by/i, /\bhas it and\b/i, /with the CEO until/i];
/** A holder's name as a whole string literal: a rung or hop turned into words by hand. */
const HOLDER_LITERAL = [/(["'`])(the CEO|the owner|the Scrum Master|the agent named to fix it)\1/i];
/** The line also reads a ladder rung, a hop target or a card's forAgentId. */
const READS_RUNG = /\brung\b|\bhop\b|\bh\.to\b|\br\.to\b|forAgent/;

export const ALLOWED: Allowed[] = [
  { file: "server/src/mcp.ts", text: "with the CEO until a time", why: "the description of the list tool, read by agents: it names the place a card can be, it does not say who acts on a live card" },
];

const files = () => [...sourcesUnder(join(APPS, "server/src"), APPS), ...sourcesUnder(join(APPS, "web/src"), APPS), ...sourcesUnder(SHARED, join(SHARED, "../.."))].filter((f) => f.file !== "packages/shared/src/acts-next.ts");

const shapeHits = (fs: Array<{ file: string; source: string }>) => [
  ...unaccountedHits(fs, OWN_WORDS, ALLOWED),
  ...fs.flatMap((f) => scanSource(f.file, f.source, HOLDER_LITERAL)).filter((h) => READS_RUNG.test(h.text) && !ALLOWED.some((a) => a.file === h.file && h.region.includes(a.text))),
];

describe("one 'who acts next' for every alert (BOS-3447)", () => {
  it("fails on a rung turned into a holder's name by hand, and on words only actsNext writes", () => {
    const hit = (source: string, file = "server/src/services/x.ts") => shapeHits([{ file, source }]).map(describeHit);
    // The case 6 shape: the rung picks the words, the banner then names whoever the code last thought held it.
    expect(hit('const who = l.rung === "ceo" ? "the CEO" : (name ?? "the Scrum Master");')).toHaveLength(2);
    expect(hit('label: `Passed to ${h.to === "owner" ? "the owner" : "the CEO"}`')).toHaveLength(2);
    expect(hit("const s = `${name} has it and has not started a run on it yet.`;")).toEqual(['server/src/services/x.ts:1: "const s = `${name} has it and has not started a run on it yet.`;"']);
    expect(hit('return `${n} plans to act by ${t}`;')).toHaveLength(1);
    expect(hit('return "with the CEO until 14:30 UTC";')).toHaveLength(1);
  });

  it("lets through a holder's name that no rung picked, and a comment", () => {
    const hit = (source: string) => shapeHits([{ file: "server/src/services/x.ts", source }]);
    expect(hit('const by = me.name ?? "the CEO";')).toEqual([]);
    expect(hit('reviewer: "the owner",')).toEqual([]);
    expect(hit('// the rung says "the CEO" here\n/* r.to === "ceo" ? "the CEO" */')).toEqual([]);
  });

  it("no other function in the app writes who is on an alert", () => {
    expect(shapeHits(files()).map(describeHit), "read actsNext (packages/shared/src/acts-next.ts) for who is on the alert; or, if the line names nobody as acting, add it to ALLOWED with why").toEqual([]);
  }, SCAN_TEST_MS);

  it("every ALLOWED entry still matches a real line, so the list can't rot", () => {
    const hits = files().flatMap((f) => scanSource(f.file, f.source, [...OWN_WORDS, ...HOLDER_LITERAL]));
    const stale = ALLOWED.filter((a) => !hits.some((h) => h.file === a.file && h.region.includes(a.text))).map((a) => a.file);
    expect(stale, "remove the ALLOWED entry, or fix its file/text: it no longer matches any line").toEqual([]);
  }, SCAN_TEST_MS);

  it("every place that says who is on an alert imports and calls actsNext or holdsLine", () => {
    const apps = join(APPS);
    const missing = PLACES.filter((p) => {
      const source = readFileSync(join(apps, p.file), "utf8");
      return !/\b(actsNext|holdsLine)\(/.test(source) || !/@boss-man\/shared/.test(source);
    });
    expect(missing.map((p) => `${p.file}: ${p.says}`), "this place stopped reading actsNext").toEqual([]);
  });
});
