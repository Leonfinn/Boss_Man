import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALERT_KIND_NAMES, ALERT_KINDS, type AlertKind } from "../src/services/alert-kinds.js";
import { CHECK_AGAIN, ceoAnswerRefusal, OWNER_ONLY_ANSWER_TYPES, OWNER_ONLY_KINDS, routeAgentCard, type OwnerOnlyKind } from "../src/services/card-check.js";

/**
 * BOS-4558: a card or alert may be the owner's alone only when it needs the owner's own hands. Every one of
 * them is listed here with its reason, and the kinds are read from the code, so a new one fails until it is
 * listed. Add a reason only if it is true; otherwise send the new kind to the CEO first.
 */
type Reason = "permission" | "money" | "secret" | "sign-off" | "host step";

/** Alert kinds that can reach the owner (`topRung: "owner"`). null: none of the five, see NO_REASON. */
const ALERTS: Partial<Record<AlertKind, Reason | null>> = {
  run_time_limit: "money",
  github_watch: "secret",
  account_limit: "secret",
  account_used_up_owner: "money",
  no_progress: null,
  server_freezes: "host step",
  runner_memory_over: "host step",
  google_signin: "secret",
  google_agy_stopped_owner: null,
  idle_slots_owner: null,
  daily_backup_stale: "host step",
  host_warning_owner: "host step",
  sweep_step_failing: "host step",
  token_expiry: "secret",
  spend_rate: "money",
  review_hold_unreleased_owner: null,
  fault_owner: null,
  // The catch-all row. Its one use is the spending cap that can't be measured (pinned below).
  owner: "money",
};

/** The `ownerOnly` marks an agent may put on a question card. */
const MARKS: Record<OwnerOnlyKind, Reason | null> = {
  secret: "secret",
  money: "money",
  host: "host step",
  signoff: "sign-off",
  owner_setup: "host step",
  owner_choice: null,
};

/** Card types only the owner may answer, whatever tier the row is on. */
const ALWAYS_OWNER: Record<string, Reason | null> = {
  deploy: "sign-off",
  self_deploy: "host step",
  owner_todo: "host step",
  owner_setup: "host step",
  maintenance: "host step",
  deploy_wait: "host step",
  hire: "sign-off",
  instructions: "sign-off",
  rename: "sign-off",
  standing_rules: "sign-off",
  model_change: "sign-off",
  skill_removal: "sign-off",
  team_plan: "sign-off",
  risk_review: "sign-off",
  engagement: "sign-off",
  goal_check: "sign-off",
  feature_portal_hold: "sign-off",
  budget_limit: "money",
  project_cap: "money",
  run_time_limit: "money",
  ticket_cap: "money",
  fence_default: "permission",
  fence_unavailable: "permission",
  guard_unavailable: "permission",
  rule_proposal: "permission",
  report_ready: null,
};

/** Card types that are the owner's alone when the row is on the owner's tier. A question card needs MARKS or steps. */
const OWNER_BY_TIER: Record<string, Reason | "per card"> = {
  permission: "permission",
  question: "per card",
  carried: "sign-off",
  lesson: "sign-off",
  lesson_replace: "sign-off",
  skill: "sign-off",
  workflow_change: "sign-off",
  workflow_check: "sign-off",
  milestone_date: "sign-off",
};

/** Team cards and alert contexts the CEO may settle. */
const TEAM = ["stale_blocker", "stalled_run", "review_loop", "review_stall", "check_stuck", "hung_run", "hung_drain_command"];

/**
 * Cards written straight into the table that can land on the owner's tier and whose type above doesn't already
 * say why. One entry per insert.
 */
const DIRECT_INSERTS: Record<string, Array<Reason | null>> = {
  "services/data-health.ts": ["host step"],
  // In order: the permission card for a stored request; the CEO's rewording of a card (null: it takes the place
  // of the card it rewords); "your answer couldn't reach the runner" (null).
  "services/decisions.ts": ["permission", null, null],
  "services/disk.ts": ["host step", "host step", "host step", "host step", "host step"],
  // The review-loop and repeated-failure fallbacks (null) and the account-limit one: used only with no alert ladder.
  "services/loop-guards.ts": [null, "secret", null],
  // The stuck merge check: the CEO may answer it wherever it sits (null).
  "services/review-common.ts": [null],
  "services/runners.ts": ["money"],
  "services/self-deploy.ts": ["host step"],
};

/**
 * Alerts raised with `from: "owner"` reach the owner whatever their row says, so each such place names its
 * kinds. A start rung passed in a variable is not seen here.
 */
const OWNER_STARTS: Record<string, { places: number; kinds: AlertKind[] }> = {
  "app.ts": { places: 2, kinds: ["google_agy_stopped_owner", "google_signin"] },
  "services/account-used-up.ts": { places: 1, kinds: ["account_used_up_owner"] },
  "services/daily-backup.ts": { places: 1, kinds: ["daily_backup_stale"] },
  // A wait for the owner's reply, not an alert.
  "services/event-waits.ts": { places: 1, kinds: [] },
  "services/owner-follow-up.ts": { places: 1, kinds: ["idle_slots_owner", "host_warning_owner"] },
  "services/run-time-limit.ts": { places: 1, kinds: ["run_time_limit"] },
  "services/server-health.ts": { places: 1, kinds: ["server_freezes"] },
  "services/spend-rate.ts": { places: 1, kinds: ["spend_rate"] },
  "services/stuck-ledger.ts": { places: 1, kinds: ["fault_owner"] },
  "services/sweep-step-guard.ts": { places: 1, kinds: ["sweep_step_failing"] },
  "services/token-expiry.ts": { places: 1, kinds: ["token_expiry"] },
};

/** Owner-only today for none of the five reasons (named on BOS-4558). This list must not grow. */
const NO_REASON = [
  "alert fault_owner",
  "alert google_agy_stopped_owner",
  "alert idle_slots_owner",
  "alert no_progress",
  "alert review_hold_unreleased_owner",
  "card report_ready",
  "insert services/decisions.ts",
  "insert services/decisions.ts",
  "insert services/loop-guards.ts",
  "insert services/loop-guards.ts",
  "insert services/review-common.ts",
  "mark owner_choice",
];

const SRC = join(import.meta.dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const sources = files(SRC).map((file) => ({ rel: file.slice(SRC.length + 1), text: code(readFileSync(file, "utf8")) }));

/** The `type` of every member of the DecisionContext union. Throws on a member it can't read. */
function unionTypes(): string[] {
  const head = "export type DecisionContext =";
  const source = readFileSync(join(SRC, "services/decisions.ts"), "utf8");
  expect(source).toContain(head);
  const members: string[] = [];
  let member = "";
  let depth = 0;
  for (const ch of code(source.slice(source.indexOf(head) + head.length))) {
    if ("{([".includes(ch)) depth++;
    if ("})]".includes(ch)) depth--;
    if (depth === 0 && (ch === "|" || ch === ";")) {
      if (member.trim()) members.push(member.trim());
      member = "";
      if (ch === ";") break;
      continue;
    }
    member += ch;
  }
  return members.map((m) => {
    const type = /^\(?\s*\{\s*type:\s*"([a-z_]+)"/.exec(m)?.[1];
    if (!type) throw new Error(`Can't read this DecisionContext member: ${m.slice(0, 80)}`);
    return type;
  });
}

/** Card types: the union, plus any written straight into a card's context without being in it. */
function cardTypes(): string[] {
  const written = sources.flatMap((s) => [...s.text.matchAll(/context:\s*\{\s*type:\s*"([a-z_]+)"/g)].map((m) => m[1]!));
  return [...new Set([...unionTypes(), ...written])].sort();
}

/** Inserts into `decisions` that don't name the CEO's tier and aren't a type whose reason is listed above. */
function directInserts(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { rel, text } of sources) {
    for (const m of text.matchAll(/insert\(decisions\)/g)) {
      const rest = text.slice(m.index, m.index + 5000);
      const end = rest.search(/\.onConflict|\.returning\(|\n\s*\);?\n/);
      const body = end > 0 ? rest.slice(0, end) : rest;
      // An agent's own card (routeAgentCard) and the alert ladder name "ceo" here; both are covered above.
      if (/\btier:\s*"ceo"/.test(body)) continue;
      const type = /context:\s*\{\s*type:\s*"([a-z_]+)"/.exec(body)?.[1];
      if (type && type !== "question" && (type in ALWAYS_OWNER || type in OWNER_BY_TIER)) continue;
      found[rel] = (found[rel] ?? 0) + 1;
    }
  }
  return found;
}

function ownerStarts(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { rel, text } of sources) {
    const n = [...text.matchAll(/\bfrom:[^,\n}]*"owner"/g)].length;
    if (n) found[rel] = n;
  }
  return found;
}

describe("only a card that needs the owner's own hands is owner-only (BOS-4558)", () => {
  it("every alert kind that can reach the owner is listed with its reason", () => {
    const ownerKinds = ALERT_KIND_NAMES.filter((k) => ALERT_KINDS[k].topRung === "owner");
    expect(Object.keys(ALERTS).sort()).toEqual([...ownerKinds].sort());
  });

  it("every place that starts an alert with the owner names owner-only kinds", () => {
    expect(ownerStarts()).toEqual(Object.fromEntries(Object.entries(OWNER_STARTS).map(([file, s]) => [file, s.places])));
    for (const [file, { kinds }] of Object.entries(OWNER_STARTS)) {
      for (const kind of kinds) expect(Object.keys(ALERTS), `${file} starts "${kind}" with the owner`).toContain(kind);
    }
  });

  it("the catch-all owner alert has no new user", () => {
    const users = sources.flatMap((s) => [...s.text.matchAll(/\bkind:\s*"owner"(?!\s*\}|,\s*by:)/g)].map(() => s.rel));
    expect(users).toEqual(["services/scheduler.ts"]);
  });

  it("every ownerOnly mark is listed with its reason", () => {
    expect(Object.keys(MARKS).sort()).toEqual([...OWNER_ONLY_KINDS].sort());
  });

  it("every card type in the code is classed once, and the owner-only ones have a reason", () => {
    expect([...Object.keys(ALWAYS_OWNER), ...Object.keys(OWNER_BY_TIER), ...TEAM].sort()).toEqual(cardTypes());
    expect(Object.keys(ALWAYS_OWNER).sort()).toEqual([...OWNER_ONLY_ANSWER_TYPES].sort());
  });

  it("every card written straight onto the owner's tier is listed with its reason", () => {
    expect(directInserts()).toEqual(Object.fromEntries(Object.entries(DIRECT_INSERTS).map(([file, reasons]) => [file, reasons.length])));
  });

  it("nothing new is owner-only without one of the five reasons", () => {
    const without = [
      ...Object.entries(ALERTS).filter(([, r]) => r === null).map(([k]) => `alert ${k}`),
      ...Object.entries(MARKS).filter(([, r]) => r === null).map(([k]) => `mark ${k}`),
      ...Object.entries(ALWAYS_OWNER).filter(([, r]) => r === null).map(([k]) => `card ${k}`),
      ...Object.entries(DIRECT_INSERTS).flatMap(([file, reasons]) => reasons.filter((r) => r === null).map(() => `insert ${file}`)),
    ];
    expect(without.sort()).toEqual(NO_REASON);
  });
});

describe("permission, money, secret, sign-off and host-step cards reach only the owner (BOS-4558)", () => {
  const options = ["Yes", "No"];
  const raiser = { raiserRole: "developer", ceoAvailable: true };

  it("an agent's card with an ownerOnly mark, steps or ownerMustDo goes to the owner, and the CEO can't answer it", () => {
    const asks = [...OWNER_ONLY_KINDS.map((ownerOnly) => ({ ownerOnly })), { steps: ["Open Settings."] }, { ownerMustDo: true as const }];
    for (const ask of asks) {
      expect(routeAgentCard({ ...ask, ...raiser }).tier, JSON.stringify(ask)).toBe("owner");
      expect(ceoAnswerRefusal({ kind: "question", tier: "ceo", options, context: { type: "question", ...ask } }), JSON.stringify(ask)).not.toBeNull();
    }
  });

  it("the CEO can't answer an always-owner card even from the CEO's tier", () => {
    for (const type of Object.keys(ALWAYS_OWNER)) {
      for (const tier of ["ceo", "owner"]) expect(ceoAnswerRefusal({ kind: "approval", tier, options, context: { type } }), `${type} on ${tier}`).not.toBeNull();
    }
  });

  it("the CEO can't answer an owner-tier permission or sign-off card, or an alert that has reached the owner", () => {
    for (const type of Object.keys(OWNER_BY_TIER)) {
      expect(ceoAnswerRefusal({ kind: "approval", tier: "owner", options, context: { type } }), type).not.toBeNull();
    }
    for (const type of TEAM) {
      expect(ceoAnswerRefusal({ kind: "approval", tier: "owner", options: [CHECK_AGAIN], context: { type, ladder: { rung: "owner" } } }, CHECK_AGAIN), type).not.toBeNull();
    }
  });
});
