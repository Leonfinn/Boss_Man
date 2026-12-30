/**
 * BOS-4225: the daily-install-test check of the stuck-work ledger.
 *
 * BOS-4139's daily install test opens a CEO ticket when it fails and stores its newest result (latestDailyInstall in
 * main-ci.ts) for server_status. A run that never happens (the workflow disabled, GitHub skipping it) opens no ticket, so
 * this reads that same stored result every ledger pass: one CEO fault per company, keyed `daily-install-stale:<companyId>`,
 * when the newest run is over 36 hours old or failed. It closes by itself once a fresh green run is stored, and says what
 * to look at (the run page, the workflow, the failed step). An adapter kind like folder-over-ceiling: no deadline row.
 * The episode is the stretch the result stays stale, not the card, so an answered card does not start a new one until a
 * fresh green run has finished; if the reason changes (red then stopped), the open card is reworded or a new one raised.
 * A project where the watcher has seen the workflow but no run ever tested the website counts from when it was first
 * seen, and a project without the workflow stays quiet. Imports only types from the ledger, so the ledger can add its
 * rule without a cycle.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, settings } from "../db/schema.js";
import type { ClearWhen } from "./alert-clearing.js";
import { DAILY_INSTALL_WORKFLOW, dailyInstallWatch, type DailyInstallResult, type DailyInstallWatch } from "./main-ci.js";
import type { ExpectRow, ExpectRule } from "./stuck-ledger.js";

/** How old the newest daily install result may be before the test counts as not running (BOS-4225). */
export const DAILY_INSTALL_STALE_MS = 36 * 3_600_000;

/** The companies already raised in this stretch (a settings row, so a restart does not raise again every minute). */
const RAISED_KEY = "daily_install_raised";

export type DailyInstallProblemKind = "failed" | "stale";
type RaisedMark = { at: string; reason: DailyInstallProblemKind };

async function readRaised(db: Db): Promise<Record<string, RaisedMark>> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RAISED_KEY));
  const raw = (row?.value as Record<string, unknown> | undefined) ?? {};
  const out: Record<string, RaisedMark> = {};
  for (const [companyId, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && typeof (v as { at?: unknown }).at === "string" && ((v as { reason?: unknown }).reason === "failed" || (v as { reason?: unknown }).reason === "stale")) {
      out[companyId] = { at: (v as { at: string }).at, reason: (v as { reason: DailyInstallProblemKind }).reason };
    }
  }
  return out;
}

async function writeRaised(db: Db, raised: Record<string, RaisedMark>): Promise<void> {
  await db.insert(settings).values({ key: RAISED_KEY, value: raised }).onConflictDoUpdate({ target: settings.key, set: { value: raised } });
}

export const DAILY_INSTALL_KINDS = ["daily-install-stale"] as const;
export type DailyInstallKind = (typeof DAILY_INSTALL_KINDS)[number];

const hhmm = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** A daily install test that needs the CEO's attention, and why: a recent red run, or no tested run for over 36 hours. */
export type DailyInstallProblem =
  | { kind: "failed"; result: DailyInstallResult }
  | { kind: "stale"; result?: DailyInstallResult; seen?: { project: string; at: string }; age: number };

/** What a row's `subjectRef` carries: the problem the fault was raised for. */
type DailyInstallRef = { problem: DailyInstallProblem };

/** Whether the stored result (or first sight of the workflow) is a problem, and which one, or null while it is fresh and green. */
export function dailyInstallProblem(watch: DailyInstallWatch, now: Date): DailyInstallProblem | null {
  const r = watch.result;
  if (r) {
    const at = Date.parse(r.at);
    const ms = now.getTime() - at;
    const age = Number.isFinite(at) ? Math.max(0, Math.floor(ms / 3_600_000)) : 0;
    const tooOld = !Number.isFinite(at) || ms > DAILY_INSTALL_STALE_MS;
    if (r.result === "fail") return tooOld ? { kind: "stale", result: r, age } : { kind: "failed", result: r };
    return tooOld ? { kind: "stale", result: r, age } : null;
  }
  if (watch.seen) {
    const at = Date.parse(watch.seen.at);
    const ms = now.getTime() - at;
    const age = Number.isFinite(at) ? Math.max(0, Math.floor(ms / 3_600_000)) : 0;
    if (!Number.isFinite(at) || ms > DAILY_INSTALL_STALE_MS) return { kind: "stale", seen: watch.seen, age };
  }
  return null;
}

const LOOK_AT_STALE = `Look at the GitHub Actions tab for the "${DAILY_INSTALL_WORKFLOW}" workflow (.github/workflows/live-install-test.yml): check that it is enabled and GitHub is not skipping or failing to start it, run it by hand, and read the run's output. Also check any open "The daily install test could not run cleanly" ticket, and main's CI status in server_status: if Boss Man cannot read this project's GitHub (no token, or the watcher is unreadable), no new result can reach this card.`;

/** The CEO's words for a daily install problem: the result, the run to open, and what to look at. */
export function dailyInstallFaultWords(problem: DailyInstallProblem): string {
  if (problem.kind === "failed") {
    const r = problem.result;
    const when = hhmm(r.at);
    const steps = r.failedSteps?.length ? ` Failed step: ${r.failedSteps.map((s) => `${s.job} → ${s.step}`).join(", ")}.` : "";
    return `The daily install test for ${r.project} is failing: the newest "${DAILY_INSTALL_WORKFLOW}" run started at ${when} and failed.${steps} Open the run for its output: ${r.url}. That test pastes the install command from the live website into a clean machine, so a red run means a visitor may not be able to install Boss Man. This card closes by itself once a new run finishes green.`;
  }
  if (problem.result) {
    const r = problem.result;
    return `The daily install test for ${r.project} has not tested the website in ${problem.age} hours (over 36): Boss Man has read no run that tested the website since the newest "${DAILY_INSTALL_WORKFLOW}" run started at ${hhmm(r.at)} and ${r.result === "pass" ? "passed" : "failed"}. Last run: ${r.url}. ${LOOK_AT_STALE} This card closes by itself once a new run finishes green.`;
  }
  const s = problem.seen!;
  return `The daily install test for ${s.project} has not tested the website in ${problem.age} hours (over 36): Boss Man has read no "${DAILY_INSTALL_WORKFLOW}" run that reached the install step (the workflow was first seen at ${hhmm(s.at)}). ${LOOK_AT_STALE} This card closes by itself once a new run finishes green.`;
}

export const DAILY_INSTALL_RULES: Record<DailyInstallKind, ExpectRule> = {
  // An event, not a wait: the main-CI watcher stores the newest run, the ledger pass raises it and the closer withdraws it.
  "daily-install-stale": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    closesWhen: "a new daily install test has finished and passed",
    met: async () => "a stale daily install test is a reading, not a wait to end",
    // The CEO decides: it is the live website and the newest release, not one agent's work.
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `daily-install-stale:${row.subject}`,
    async words(_db, row, _now) {
      const ref = row.subjectRef as Partial<DailyInstallRef> | null;
      // A bare reference (the guard test's placeholder) still reads as words.
      return ref?.problem ? dailyInstallFaultWords(ref.problem) : `The daily install test has not tested the website in a fresh, green run recently.`;
    },
    clearWhen: (row): ClearWhen => ({ kind: "dailyInstallFresh", companyId: row.subject }),
  },
};

/** A fault to raise for a stale daily install test: the ledger's raiseFault does the card (passed in to avoid a runtime cycle). */
export type DailyInstallFault = { companyId: string; kind: "daily-install-stale"; key: string; ticketId: null; evidence: string; fixerAgentId: null; blocksOwner: false; clearWhen: ClearWhen };

/**
 * One pass, every minute: raises the CEO's fault for each company whose daily install test is stale or failed and has none
 * yet in this stretch, and forgets the companies that are fresh again. Reads BOS-4139's stored result through
 * `dailyInstallWatch` (main-ci.ts), so there is no second copy. A project with no result and no run of the workflow seen
 * is skipped: no daily install test has been read for it (so it is not configured or not watched), and it stays quiet.
 */
export async function dailyInstallFaults(
  db: Db,
  at: Date,
  deps: {
    dailyInstallWatch: (companyId: string) => Promise<DailyInstallWatch>;
    raise: (f: DailyInstallFault) => Promise<{ id: string } | null | undefined | unknown>;
    openFault: (companyId: string, key: string) => Promise<{ id: string } | null>;
    reword: (companyId: string, key: string, evidence: string) => Promise<void>;
    capped: (companyId: string, t: Date) => Promise<boolean>;
    tally: (companyId: string, kind: string, at: Date, add: { checked: number; found: number; raised: number }) => Promise<void>;
  },
): Promise<number> {
  const companyRows = await db.select({ id: companies.id }).from(companies);
  const stale: Array<{ companyId: string; problem: DailyInstallProblem }> = [];
  for (const c of companyRows) {
    const watch = await deps.dailyInstallWatch(c.id);
    const problem = dailyInstallProblem(watch, at);
    if (problem) stale.push({ companyId: c.id, problem });
  }
  const raised = await readRaised(db);
  let dirty = false;
  // Fresh (or no longer on record): the stretch is over, so a later stale period raises a new fault.
  for (const id of Object.keys(raised)) {
    if (!stale.some((s) => s.companyId === id)) {
      delete raised[id];
      dirty = true;
    }
  }
  let count = 0;
  const rule = DAILY_INSTALL_RULES["daily-install-stale"];
  for (const { companyId, problem } of stale) {
    const prior = raised[companyId];
    const row: ExpectRow = { id: null, companyId, kind: "daily-install-stale", subject: companyId, subjectRef: { problem } satisfies DailyInstallRef, startedAt: at, dueAt: at };
    const key = rule.faultKey(row);
    const wasOpen = await deps.openFault(companyId, key);
    if (prior && prior.reason === problem.kind) continue;
    const evidence = await rule.words(db, row, at);
    // The reason changed inside the same stretch (red then stopped, or stopped then red): update the open card.
    if (prior && wasOpen) {
      await deps.reword(companyId, key, evidence);
      raised[companyId] = { at: at.toISOString(), reason: problem.kind };
      dirty = true;
      await deps.tally(companyId, "daily-install-stale", at, { checked: 1, found: 1, raised: 0 });
      continue;
    }
    // Folding into an already-open card creates no new fault, so it never checks or trips the hourly cap.
    if (!wasOpen && (await deps.capped(companyId, at))) continue;
    const card = await deps.raise({ companyId, kind: "daily-install-stale", key, ticketId: null, evidence, fixerAgentId: null, blocksOwner: false, clearWhen: rule.clearWhen(row) as ClearWhen });
    // Marked only when a card came back, so a refused raise is tried again on the next pass.
    if (card) {
      raised[companyId] = { at: at.toISOString(), reason: problem.kind };
      dirty = true;
      if (!wasOpen) count++;
    }
    await deps.tally(companyId, "daily-install-stale", at, { checked: 1, found: 1, raised: card && !wasOpen ? 1 : 0 });
  }
  if (dirty) await writeRaised(db, raised);
  return count;
}

/**
 * The closer (`dailyInstallFresh`): why the card can go (a fresh green run is stored, or nothing is on record any more),
 * or null while the raiser (`dailyInstallProblem`) still finds a problem. Both use the same reading so they cannot
 * disagree: a card raised because the workflow was seen but never tested stays open until a fresh green run is stored.
 */
export async function dailyInstallFreshReason(db: Db, companyId: string, now: Date): Promise<string | null> {
  const watch = await dailyInstallWatch(db, companyId);
  if (dailyInstallProblem(watch, now)) return null;
  const r = watch.result;
  // With no result, close for "nothing on record" only when the workflow was never seen either (project archived or removed).
  if (!r) return watch.seen ? null : "no daily install test result is on record any more";
  return `the daily install test passed at ${hhmm(r.at)} (${r.url})`;
}
