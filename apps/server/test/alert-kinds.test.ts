import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALERT_KIND_NAMES, ALERT_KINDS, isAlertKind, kindCeiling, kindRow, kindStart } from "../src/services/alert-kinds.js";
import type { AlertRung } from "../src/services/alert-kinds.js";

const SRC = join(import.meta.dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/**
 * The raise sites: every call that raises one of Boss Man's own alerts. This is a list, not a
 * heuristic, so a new site has to be added here — and so a kind can't ship without a row.
 * Each entry is the file and the text its `kind:` must be set to.
 */
const RAISE_SITES: Array<{ file: string; kind: string; why: string }> = [
  { file: "services/alert-ladder.ts", kind: "ceo_blocked_owner", why: "a failure card would park with a CEO that can't run for a cause only the owner can fix (BOS-5088)" },
  { file: "services/sweeps.ts", kind: "stalled_run", why: "a stalled run" },
  { file: "services/sweeps.ts", kind: "ticketless_run", why: "a run with no ticket" },
  { file: "app.ts", kind: "watchdog_trip", why: "the Scrum Master watchdog pausing itself (BOS-1015)" },
  { file: "services/sweeps.ts", kind: "looks_stuck", why: "a ticket woken again and again with nothing running (BOS-1015)" },
  { file: "services/sweeps.ts", kind: "review_stall", why: "a review nobody is doing" },
  { file: "services/sweeps.ts", kind: "runner_boot", why: "runs that never started after a runner restart" },
  { file: "services/progress.ts", kind: "silent_run", why: "a silent run" },
  { file: "services/progress.ts", kind: "review_no_verdict", why: "a review with no verdict" },
  { file: "services/progress.ts", kind: "unproven_cause", why: "a ticket without a proven cause" },
  { file: "services/loop-guards.ts", kind: "review_loop", why: "a review that keeps coming back" },
  { file: "services/loop-guards.ts", kind: "repeated_failure", why: "the same failure, repeatedly" },
  { file: "services/loop-guards.ts", kind: "account_limit", why: "an account limit or auth error" },
  { file: "services/scheduler.ts", kind: "self_wake", why: "an agent waking itself" },
  { file: "services/scheduler.ts", kind: "chain_loop", why: "a chain of wake-ups" },
  { file: "services/scheduler.ts", kind: "ticketless_limit", why: "too many runs with no ticket" },
  { file: "services/scheduler.ts", kind: "nudge_loop", why: "two agents nudging each other" },
  { file: "services/scheduler.ts", kind: "could_not_start", why: "a run that couldn't start" },
  { file: "services/scheduler.ts", kind: "no_serving_source", why: "an agent's model fits none of the funding sources (BOS-3609)" },
  { file: "services/scheduler.ts", kind: "alert", why: "the add-on notice" },
  { file: "services/watchdog.ts", kind: "quota_held", why: "work held by the usage limit" },
  { file: "services/deploys.ts", kind: "deploy_tag", why: "a deploy tag that couldn't be moved (DR-033)" },
  { file: "services/no-progress.ts", kind: "no_progress", why: "a company with work waiting and nothing finishing (BOS-593)" },
  { file: "services/opencode-vacuum.ts", kind: "opencode_vacuum_cut", why: "the OpenCode prune's VACUUM killed at its cap" },
  { file: "services/runner-oom.ts", kind: "runner_oom_kill", why: "the runner's cgroup oom_kill counter rose (BOS-4036)" },
  { file: "services/cost-check.ts", kind: "cost_out_of_band", why: "a run's cost far from its tokens at list price (BOS-1866)" },
  { file: "services/cost-check.ts", kind: "unpriced_model", why: "the first run on a funding source whose model has no list price (BOS-3383)" },
  { file: "services/cost-repair.ts", kind: "cost_repair_held", why: "the one-time cost correction held back by its bounds check (BOS-3206)" },
  { file: "services/server-health.ts", kind: "server_memory", why: "the server's memory running high or climbing" },
  { file: "services/server-health.ts", kind: "server_freezes", why: "the server freezing again and again" },
  { file: "services/github-watch.ts", kind: "github_watch", why: "the GitHub watcher unable to read the repo (BOS-1393)" },
  { file: "services/github-calls.ts", kind: "github_calls_refused", why: "more than 5 GitHub calls refused in one hour (BOS-4245)" },
  { file: "services/github-calls.ts", kind: "github_calls_table_size", why: "github_call_counts over its 20 MB ceiling after daily prune (BOS-4245)" },
  { file: "services/housekeeping.ts", kind: "runner_events_table_size", why: "runner_events over its 8 GB ceiling after daily age/size prune (BOS-4755)" },
  { file: "services/github-rate-limit.ts", kind: "github_rate_limited", why: "GitHub answered a call with a rate-limit refusal (BOS-4319)" },
  { file: "services/merge-status.ts", kind: "ci_branch_sweep", why: "CI branch sweep saw > 25 live branches or > 5 consecutive delete failures (BOS-4308)" },
];

/**
 * Ratchet (BOS-1015): `decisions.tier` defaults to "owner", so a card inserted straight into the table without a
 * tier lands with the owner. Boss Man's own alerts must go through `alerts.raise` or name a tier. These are the
 * inserts that still leave the tier out (cards that are meant for the owner: plans, questions the owner asked
 * for, approvals); the count per file may only go down. A new insert without `tier:` fails here: name the tier,
 * or raise the alert through the ladder.
 */
const UNTIERED_INSERTS: Record<string, number> = {
  // A permission ask and an undelivered-answer notice: the owner is who they ask. (The agent's own question
  // now names its tier: owner-only kinds stay with the owner, the rest go to the CEO first, BOS-1318.)
  "services/decisions.ts": 2,
  // Disk, runner update, self-deploy, budget and cost-cap cards are the owner's own to answer. The third is
  // BOS-4051's "kept scratch is over 30 GiB" card, a disk alert like the other two.
  "services/disk.ts": 3,
  // An engagement's "approve the work?" card: the owner's to answer (it was hidden by the old scan's loose spread test).
  "services/engagements.ts": 1,
  "services/maintenance.ts": 1,
  "services/runners.ts": 1,
  "services/scheduler.ts": 3,
  "services/self-deploy.ts": 1,
};

describe("raw decision inserts name their tier (BOS-1015)", () => {
  it("no file has more inserts into decisions without a tier than the list allows", () => {
    const found: Record<string, number> = {};
    for (const file of files(SRC)) {
      const text = readFileSync(file, "utf8");
      const call = /insert\(decisions\)/g;
      let m: RegExpExecArray | null;
      while ((m = call.exec(text))) {
        // The insert's values run to its conflict clause or its returning clause.
        const rest = text.slice(m.index, m.index + 4000);
        const end = rest.search(/\.onConflict|\.returning\(|\n\s*\);?\n/);
        const body = end > 0 ? rest.slice(0, end) : rest.slice(0, 1500);
        // Only code counts: a comment that says "tier" is not a tier (BOS-1119).
        const code = body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
        if (!/\btier\b/.test(code) &&!/\.values\(\s*\{\s*\.\.\.[a-zA-Z]/.test(code)) {
          // (a spread opening the values, as in `{ ...ask, ... }`, may carry the tier; one deeper, inside `context`, never does)
          const rel = file.slice(SRC.length + 1);
          found[rel] = (found[rel] ?? 0) + 1;
        }
      }
    }
    expect(found).toEqual(UNTIERED_INSERTS);
  });
});

describe("the alert kinds table (DR-017 A, BOS-469)", () => {
  it("every kind a raise site names has a row, and the site really names it", () => {
    const cache = new Map<string, string>();
    const source = (file: string) => {
      if (!cache.has(file)) cache.set(file, readFileSync(join(SRC, file), "utf8"));
      return cache.get(file)!;
    };
    for (const site of RAISE_SITES) {
      expect(isAlertKind(site.kind), `${site.why} (${site.file}) names kind "${site.kind}", which has no row`).toBe(true);
      expect(source(site.file), `${site.file} should raise "${site.kind}" for ${site.why}`).toContain(`kind: "${site.kind}"`);
    }
  });

  it("every alert raise in the source names a kind, so none ships without a row", () => {
    // Every call into the ladder, and the scheduler's alert helper, must name a kind. The ladder's own
    // tests and the one place that raises a plain "alert" are the only exceptions, and both say so.
    // app.ts and main.ts only wire the ladder into the services: they pass on whatever the caller already
    // named, so they are not raise sites. Every raise is in a service, and each of those names its kind.
    const PROBLEMS: string[] = [];
    for (const file of files(SRC)) {
      if (file.endsWith(`${join("src", "app.ts")}`) || file.endsWith(`${join("src", "main.ts")}`)) continue;
      const text = readFileSync(file, "utf8");
      const call = /(?:alerts\.raise|opts\.alert|deps\.alert)\(/g;
      let m: RegExpExecArray | null;
      while ((m = call.exec(text))) {
        const rest = text.slice(m.index, m.index + 3000);
        if (!/kind:\s*"?[a-z_]+"?/.test(rest)) PROBLEMS.push(`${file}: ${rest.slice(0, 80).replace(/\s+/g, " ")}`);
      }
    }
    expect(PROBLEMS).toEqual([]);
  });

  it("no kind can reach the owner unless its row says so", () => {
    for (const name of ALERT_KIND_NAMES) {
      const row = ALERT_KINDS[name];
      expect(["scrum_master", "ceo", "owner"]).toContain(row.topRung);
    }
    // The alert kinds that must stop at the CEO (DR-017 A).
    for (const kind of ["stalled_run", "self_wake", "chain_loop", "ticketless_limit", "nudge_loop", "could_not_start", "repeated_failure", "review_loop", "review_no_verdict", "review_stall", "silent_run", "unproven_cause", "ticketless_run", "looks_stuck", "watchdog_trip", "runner_boot", "quota_held", "opencode_vacuum_cut", "runner_oom_kill", "idle_slots", "ci_branch_sweep"] as const) {
      expect(kindCeiling(kind, undefined), kind).toBe("ceo");
      expect(kindRow(kind, undefined).topRung, kind).toBe("ceo");
    }
    expect(kindCeiling("account_limit", undefined)).toBe("owner");
    expect(kindCeiling("owner", undefined)).toBe("owner");
    // A stopped company usually can't run its own CEO either, so this card may reach the owner (BOS-593).
    expect(kindCeiling("no_progress", "ceo")).toBe("owner");
  });

  it("kindStart starts at the Scrum Master unless the raise says higher, and passes any rung through (BOS-1945)", () => {
    expect(kindStart(undefined)).toBe("scrum_master");
    for (const rung of ["scrum_master", "ceo", "owner"] as const) expect(kindStart(rung)).toBe(rung);
    // The function validates nothing: an unknown rung is passed through as given.
    expect(kindStart("unknown" as AlertRung)).toBe("unknown");
  });

  it("an account limit card is per company and account, and clears when the account has room (BOS-498)", () => {
    const row = ALERT_KINDS.account_limit;
    const cause = { companyId: "co-1", account: { fundingSourceId: "fs-1", name: "Claude Max", window: "the weekly limit" } };
    expect(row.groupBy(cause)).toBe("account:co-1:fs-1:account_limit");
    expect(row.clearWhen(cause)).toEqual([{ kind: "limitReset", fundingSourceId: "fs-1" }]);
  });

  it("an auth or credit failure closes only on a clean run on the account, never on 'room again' (BOS-469, security review)", () => {
    const row = ALERT_KINDS.account_limit;
    const cause = { account: { fundingSourceId: "fs-1", name: "Claude Max", auth: true }, agents: ["a-1"] };
    expect(row.clearWhen(cause)).toEqual([{ kind: "accountRanOk", fundingSourceId: "fs-1" }]);
  });
});
