/**
 * BOS-4225: the daily-install-test check of the stuck-work ledger.
 *
 * BOS-4139's daily install test opens a CEO ticket when it fails and stores its newest result (latestDailyInstall in
 * main-ci.ts) for server_status. A run that never happens (the workflow disabled, GitHub skipping it) opens no ticket, so
 * this reads that same stored result every ledger pass: one CEO fault per company, keyed `daily-install-stale:<companyId>`,
 * when the newest run is over 36 hours old or failed. It closes by itself once a fresh green run is stored, and says what
 * to look at (the run page, the workflow, the failed step). An adapter kind like folder-over-ceiling: no deadline row.
 * The episode is the stretch the result stays stale, not the card, so an answered card does not start a new one until a
 * fresh green run has finished. Imports only types from the ledger, so the ledger can add its rule without a cycle.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, settings } from "../db/schema.js";
import type { ClearWhen } from "./alert-clearing.js";
import { DAILY_INSTALL_WORKFLOW, latestDailyInstall, type DailyInstallResult } from "./main-ci.js";
import type { ExpectRow, ExpectRule } from "./stuck-ledger.js";

/** How old the newest daily install result may be before the test counts as not running (BOS-4225). */
export const DAILY_INSTALL_STALE_MS = 36 * 3_600_000;

/** The companies already raised in this stale stretch (a settings row, so a restart does not raise again every minute). */
const RAISED_KEY = "daily_install_raised";

async function readRaised(db: Db): Promise<Record<string, string>> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RAISED_KEY));
  return (row?.value as Record<string, string> | undefined) ?? {};
}

async function writeRaised(db: Db, raised: Record<string, string>): Promise<void> {
  await db.insert(settings).values({ key: RAISED_KEY, value: raised }).onConflictDoUpdate({ target: settings.key, set: { value: raised } });
}

export const DAILY_INSTALL_KINDS = ["daily-install-stale"] as const;
export type DailyInstallKind = (typeof DAILY_INSTALL_KINDS)[number];

const hhmm = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** What a row's `subjectRef` carries: the stored result the fault was raised for. */
type DailyInstallRef = { result: DailyInstallResult };

/** Why the stored result is stale, or null while it is fresh and green. */
export function dailyInstallStaleReason(r: DailyInstallResult, now: Date): string | null {
  if (r.result === "fail") return `the newest "${DAILY_INSTALL_WORKFLOW}" run (${r.project}) failed`;
  const at = Date.parse(r.at);
  if (!Number.isFinite(at)) return `the newest "${DAILY_INSTALL_WORKFLOW}" run (${r.project}) has no readable time`;
  const age = now.getTime() - at;
  if (age > DAILY_INSTALL_STALE_MS) return `the newest "${DAILY_INSTALL_WORKFLOW}" run (${r.project}) started ${Math.floor(age / 3_600_000)} hours ago (over 36)`;
  return null;
}

/** The CEO's words for a stale daily install test: the result, the run to open, and what to look at. */
export function dailyInstallFaultWords(r: DailyInstallResult, now: Date): string {
  const when = hhmm(r.at);
  if (r.result === "fail") {
    const steps = r.failedSteps?.length ? ` Failed step: ${r.failedSteps.map((s) => `${s.job} → ${s.step}`).join(", ")}.` : "";
    return `The daily install test for ${r.project} is failing: the newest "${DAILY_INSTALL_WORKFLOW}" run started at ${when} and failed.${steps} Open the run for its output: ${r.url}. That test pastes the install command from the live website into a clean machine, so a red run means a visitor may not be able to install Boss Man. This card closes by itself once a new run finishes green.`;
  }
  const age = Math.max(0, Math.floor((now.getTime() - Date.parse(r.at)) / 3_600_000));
  return `The daily install test for ${r.project} has not finished a run in ${age} hours (over 36): the newest "${DAILY_INSTALL_WORKFLOW}" run started at ${when} and its result was ${r.result}. Last run: ${r.url}. Look at the GitHub Actions tab for the "${DAILY_INSTALL_WORKFLOW}" workflow (.github/workflows/live-install-test.yml): check that it is enabled and GitHub is not skipping or failing to start it, run it by hand, and read the run's output. This card closes by itself once a new run finishes green.`;
}

export const DAILY_INSTALL_RULES: Record<DailyInstallKind, ExpectRule> = {
  // An event, not a wait: the main-CI watcher stores the newest run, the ledger pass raises it and the closer withdraws it.
  "daily-install-stale": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    met: async () => "a stale daily install test is a reading, not a wait to end",
    // The CEO decides: it is the live website and the newest release, not one agent's work.
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `daily-install-stale:${row.subject}`,
    async words(_db, row, now) {
      const ref = row.subjectRef as Partial<DailyInstallRef> | null;
      // A bare reference (the guard test's placeholder) still reads as words.
      return ref?.result ? dailyInstallFaultWords(ref.result, now ?? new Date()) : `The daily install test has not finished a fresh, green run recently.`;
    },
    clearWhen: (row): ClearWhen => ({ kind: "dailyInstallFresh", companyId: row.subject }),
  },
};

/** A fault to raise for a stale daily install test: the ledger's raiseFault does the card (passed in to avoid a runtime cycle). */
export type DailyInstallFault = { companyId: string; kind: "daily-install-stale"; key: string; ticketId: null; evidence: string; fixerAgentId: null; blocksOwner: false; clearWhen: ClearWhen };

/**
 * One pass, every minute: raises the CEO's fault for each company whose daily install result is stale and has none yet in
 * this stretch, and forgets the companies that are fresh again. Reads BOS-4139's stored result through `dailyInstall`
 * (latestDailyInstall in main-ci.ts), so there is no second copy. A company with no stored result is skipped: no daily
 * install test has been read for it (so it is not configured or not watched), so there is nothing to call stale.
 */
export async function dailyInstallFaults(
  db: Db,
  at: Date,
  deps: {
    dailyInstall: (companyId: string) => Promise<DailyInstallResult | null>;
    raise: (f: DailyInstallFault) => Promise<{ id: string } | null | undefined | unknown>;
    openFault: (companyId: string, key: string) => Promise<{ id: string } | null>;
    capped: (companyId: string, t: Date) => Promise<boolean>;
    tally: (companyId: string, kind: string, at: Date, add: { checked: number; found: number; raised: number }) => Promise<void>;
  },
): Promise<number> {
  const companyRows = await db.select({ id: companies.id }).from(companies);
  const stale: Array<{ companyId: string; result: DailyInstallResult }> = [];
  for (const c of companyRows) {
    const r = await deps.dailyInstall(c.id);
    if (r && dailyInstallStaleReason(r, at) !== null) stale.push({ companyId: c.id, result: r });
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
  for (const { companyId, result } of stale) {
    if (raised[companyId]) continue;
    const row: ExpectRow = { id: null, companyId, kind: "daily-install-stale", subject: companyId, subjectRef: { result } satisfies DailyInstallRef, startedAt: at, dueAt: at };
    const key = rule.faultKey(row);
    const wasOpen = await deps.openFault(companyId, key);
    // Folding into an already-open card creates no new fault, so it never checks or trips the hourly cap.
    if (!wasOpen && (await deps.capped(companyId, at))) continue;
    const card = await deps.raise({ companyId, kind: "daily-install-stale", key, ticketId: null, evidence: await rule.words(db, row, at), fixerAgentId: null, blocksOwner: false, clearWhen: rule.clearWhen(row) as ClearWhen });
    // Marked only when a card came back, so a refused raise is tried again on the next pass.
    if (card) {
      raised[companyId] = at.toISOString();
      dirty = true;
      if (!wasOpen) count++;
    }
    await deps.tally(companyId, "daily-install-stale", at, { checked: 1, found: 1, raised: card && !wasOpen ? 1 : 0 });
  }
  if (dirty) await writeRaised(db, raised);
  return count;
}

/** The closer (`dailyInstallFresh`): why the card can go (a fresh green run is stored), or null while the result is still stale. */
export async function dailyInstallFreshReason(db: Db, companyId: string, now: Date): Promise<string | null> {
  const r = await latestDailyInstall(db, companyId);
  if (!r) return "no daily install test result is on record any more";
  if (r.result !== "pass") return null;
  const at = Date.parse(r.at);
  if (!Number.isFinite(at) || now.getTime() - at > DAILY_INSTALL_STALE_MS) return null;
  return `the daily install test passed at ${hhmm(r.at)} (${r.url})`;
}
