/**
 * The same failing check on several tickets is one fault, not one send-back each (BOS-3247, DR-085 section 4 class A and section
 * 10 row 2; the case that started it, A1 on 1 Dec: a check line failed on unrelated tickets and each failure went only to its own
 * assignee, who each chased the same machine fault).
 *
 * Every failed check at the merge gate (the gate's own check, and GitHub CI at the gate) records its failure key as an activity
 * row. The key is the step and the first error line, normalised, or GitHub's workflow, job, step and first failing test. When 2 or
 * more different tickets have failed with the same key within 2 hours, and none of those branches changed the failing file, the
 * failure is not the branch's: one fault goes to the infra engineer with every ticket and log, and the failing tickets are held on
 * it instead of being sent back (review-ctx holdForFault). A main-CI failure with the same key joins the fault.
 */
import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { checkLogFacts, failingLines, normaliseFailure } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, decisions, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { knownDiffFiles } from "./review-holds.js";
import { namedFiles } from "./main-ci.js";
import { isShellTest, repoRelative, SAFE_TEST_PATH } from "./ci-flake.js";
import { failingTestFiles } from "./main-rerun.js";
import { suspectMain } from "./main-rot.js";
import { faultHasKindAndKeyPrefix, matchingFaultKey } from "./fault-match.js";
import type { LineFound } from "./stuck-line-rules.js";

export const CHECK_FAILURE_KIND = "check_failure_key";
/** How far back a failure counts toward "on 2 or more tickets". */
export const SHARED_WINDOW_MS = 2 * 3_600_000;
/** Distinct tickets that make a failure shared. */
export const SHARED_TICKETS = 2;

export type FailureSource = "gate_check" | "github_ci" | "pre_review" | "main_ci";
/** `tests` (BOS-3567): the failing test files as repo paths, for the main re-run (main-rot.ts). Absent when none is named. */
export type FailureKey = { key: string; files: string[]; tests?: string[] };

const KEY_LINE_MAX = 160;

/** A step's label as printed (`FAIL  typecheck (exit 2)`) without its exit code. */
const stepName = (s: string) => s.replace(/\s*\(exit \d+\)\s*$/i, "").trim().toLowerCase();

/**
 * The key of a failed check from its log: the first failed step and the first line that says what went wrong, normalised so
 * numbers, ids and temp paths do not split one fault into many. Null when the log names neither (nothing to match on).
 */
export function logFailureKey(output: string, jobId?: string | null): FailureKey | null {
  const facts = checkLogFacts(output);
  const step = facts.steps[0] ? stepName(facts.steps[0]) : null;
  // The first line that says what went wrong: a failing test, else the first error-looking line that is not a step header.
  const errorLine = facts.test ?? failingLines(output, 40).find((l) => !/^FAIL\s/.test(l)) ?? null;
  if (!step && !errorLine) return null;
  const line = errorLine ? normaliseFailure(errorLine).slice(0, KEY_LINE_MAX) : "";
  const files = [...new Set([...facts.files, ...namedFiles(failingLines(output, 40))])].slice(0, 20);
  const tests = failingTestFiles(output, jobId);
  return { key: `check-step:${step ?? "check"}:${line}`, files, ...(tests.length ? { tests } : {}) };
}

/** GitHub's failing job at the gate: workflow, job and step (as the main-CI watcher keys them), plus the first failing test when known. */
export function ciBaseKey(workflow: string | undefined, job: string, step: string | undefined): string {
  return `ci:${workflow ?? "ci"} / ${job} / ${step ?? "(job failed before any step)"}`.toLowerCase();
}
export function ciFailureKey(f: { workflow?: string; job: string; step?: string; test?: string | null; paths?: string[] | null; lines?: string[] }): FailureKey {
  const test = f.test ? ` > ${normaliseFailure(f.test).slice(0, KEY_LINE_MAX)}` : "";
  const files = [...new Set([...(f.paths ?? []), ...namedFiles(f.lines ?? [])])].slice(0, 20);
  // BOS-3567: GitHub's annotations give repo paths, so its failing test files can be re-run on main as they are.
  const tests = [...new Set((f.paths ?? []).map(repoRelative))].filter((p) => SAFE_TEST_PATH.test(p) && !isShellTest(p)).slice(0, 20);
  return { key: `${ciBaseKey(f.workflow, f.job, f.step)}${test}`, files, ...(tests.length ? { tests } : {}) };
}

/** Whether a repo path is the file a log named (by path suffix: logs often print `test/a.test.ts` for `apps/server/test/a.test.ts`). */
const sameFile = (repoPath: string, named: string) => repoPath === named || repoPath.endsWith(`/${named}`) || named.endsWith(`/${repoPath}`);

/**
 * Whether this branch's failure could be its own: it changed a file the failure names. A failure that names no file (a full disk,
 * a lost connection) cannot be pinned on a branch. A failure that names a file for a branch whose changed files are unknown is
 * counted as its own, so nothing is held or called shared on a guess.
 */
export async function branchOwnsFailure(db: Db, ticketId: string, failingFiles: string[]): Promise<boolean> {
  if (!failingFiles.length) return false;
  const changed = await knownDiffFiles(db, ticketId);
  if (!changed) return true;
  return changed.some((p) => failingFiles.some((f) => sameFile(p, f)));
}

/** Whether this check job's failure is already recorded for the ticket (BOS-3567: a held ticket is settled again every sweep). */
export async function failureRecorded(db: Db, ticketId: string, jobId: string): Promise<boolean> {
  const [had] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, CHECK_FAILURE_KIND), sql`${activity.detail}->>'jobId' = ${jobId}`)).limit(1);
  return !!had;
}

type Row = { ticketId: string; files: string[]; jobId: string | null; at: Date; source: string };

/** The failures with this key in the last 2 hours (main's, with no ticket, left out), newest per ticket. */
async function recentFailures(db: Db, companyId: string, key: string, at: Date): Promise<Row[]> {
  const rows = await db
    .select({ ticketId: activity.ticketId, detail: activity.detail, at: activity.at })
    .from(activity)
    .where(and(eq(activity.companyId, companyId), eq(activity.kind, CHECK_FAILURE_KIND), gte(activity.at, new Date(at.getTime() - SHARED_WINDOW_MS)), isNotNull(activity.ticketId), sql`${activity.detail}->>'key' = ${key}`))
    .orderBy(activity.at);
  // not state: a per-call local that keeps the newest row of each ticket.
  const newest = new Map<string, Row>();
  for (const r of rows) {
    const d = (r.detail ?? {}) as { files?: string[]; jobId?: string; source?: string };
    newest.set(r.ticketId!, { ticketId: r.ticketId!, files: Array.isArray(d.files) ? d.files : [], jobId: d.jobId ?? null, at: r.at, source: d.source ?? "gate_check" });
  }
  return [...newest.values()];
}

/** The fault card to hold the ticket on, and the earlier tickets that failed the same way (with when), so a ticket sent back before the fault was known can be held too. */
export type SharedOutcome = { cardId: string; words: string; earlier: Array<{ ticketId: string; at: Date }> } | null;

/**
 * Records one failed check and decides whether it is a shared fault. Returns the open fault card the ticket should be held on,
 * or null when it is this branch's own failure (send it back as before). `open` finds an already-open fault with the key, so a
 * later ticket is held on it at once even when it is the first of a new window. Never throws: a failure to judge is logged by the
 * caller's catch and the ticket is sent back as it always was.
 */
export async function noteCheckFailure(
  db: Db,
  deps: { fault?: LineFound; open?: (companyId: string, key: string) => Promise<{ id: string } | null>; ownerHeld?: (companyId: string, projectId: string | null) => Promise<boolean> },
  t: { id: string; companyId: string; projectId: string; title: string },
  f: FailureKey & { source: FailureSource; jobId?: string; at?: Date; /** BOS-3671: the known-failures signature, kept so record_failure records what the bounce matched on. */ signature?: string | null; /** Whether to raise or hold; false records the failure only (the pre-review bounce). */ judge?: boolean },
): Promise<SharedOutcome> {
  const at = f.at ?? new Date();
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: CHECK_FAILURE_KIND, summary: `A check failed: ${f.key.slice(0, 200)}`, detail: { key: f.key, source: f.source, files: f.files, ...(f.tests?.length ? { tests: f.tests } : {}), ...(f.jobId ? { jobId: f.jobId } : {}), ...(f.signature ? { signature: f.signature } : {}) }, at });
  // BOS-3567 rule A: a second ticket failing the same test file neither branch changes re-runs it on main's tip. Whatever the key
  // (the first failing line may differ), and for every source, the pre-review bounce included. A failure here never stops the rest.
  if (f.tests?.length) await suspectMain(db, t, f.tests, at).catch((err: Error) => console.warn(`main re-run for ${t.id}: ${err.message}`));
  if (f.judge === false || !deps.fault) return null;
  // This ticket's own branch changed the failing file: it is its failure, whatever the others say.
  if (await branchOwnsFailure(db, t.id, f.files)) return null;
  const recent = await recentFailures(db, t.companyId, f.key, at);
  const others: Row[] = [];
  for (const r of recent) if (r.ticketId !== t.id && !(await branchOwnsFailure(db, r.ticketId, r.files.length ? r.files : f.files))) others.push(r);
  const open = (await deps.open?.(t.companyId, f.key)) ?? null;
  if (!open && others.length + 1 < SHARED_TICKETS) return null;
  const names = new Map((await db.select({ id: tickets.id, title: tickets.title }).from(tickets).where(inArray(tickets.id, [t.id, ...others.map((o) => o.ticketId)]))).map((r) => [r.id, r.title]));
  const line = (ticketId: string, jobId: string | null) => `"${names.get(ticketId) ?? ticketId}"${jobId ? ` (log: tickets tool, action check_log, ticketId ${ticketId}, jobId ${jobId})` : ""}`;
  const words = `The same check failure is on ${others.length + 1} tickets within 2 hours, and none of their branches changed what it names: ${f.key}. Failed: ${[line(t.id, f.jobId ?? null), ...others.map((o) => line(o.ticketId, o.jobId))].join("; ")}. Look at the machine the checks ran on first. These tickets are held on this fault, not sent back; they are tried again when it closes.`;
  const signedOffHeld = deps.ownerHeld ? await deps.ownerHeld(t.companyId, t.projectId).catch(() => false) : false;
  const card = await deps.fault("shared-check-failure", { companyId: t.companyId, subject: f.key, ticketId: t.id, ref: { key: f.key, words, signedOffHeld } });
  return card ? { cardId: card.id, words, earlier: others.map((o) => ({ ticketId: o.ticketId, at: o.at })) } : null;
}

/**
 * A main-CI failure (the watcher, BOS-1072) joins an open shared-check fault whose key starts with the same workflow, job and step
 * (the gate's key may add the first failing test). It never counts toward the 2 tickets and never opens a fault of its own.
 */
export async function joinMainCiFailure(
  db: Db,
  deps: { fault?: LineFound },
  p: { companyId: string; mainKey: string; url: string; line: string },
): Promise<boolean> {
  if (!deps.fault) return false;
  const base = `ci:${p.mainKey}`.toLowerCase();
  const [open] = await db
    .select({ context: decisions.context })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, p.companyId),
        eq(decisions.status, "open"),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        faultHasKindAndKeyPrefix(decisions.context, "shared-check-failure", base),
      ),
    )
    .limit(1);
  const key = open ? matchingFaultKey(open.context, "shared-check-failure", (k) => k === base || k.startsWith(`${base} > `)) : null;
  if (!key) return false;
  await deps.fault("shared-check-failure", { companyId: p.companyId, subject: key, ref: { key, words: `${p.line} It is failing on main too (${p.url}), so it is not any one ticket's branch.`, signedOffHeld: false } });
  return true;
}
