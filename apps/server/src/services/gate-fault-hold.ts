/**
 * BOS-4262: a gate fault no branch caused (for example, a refused push from the git host because of an
 * expired token, missing permissions, a billing block or a suspended account, or a runner machine fault
 * such as ENOSPC / OOM) stops the merge queue after the first failure under one shared-fault card instead
 * of raising one merge-stuck card per ticket. Approved tickets wait in "Passed, held" on that card, and
 * Boss Man probes every GATE_FAULT_PROBE_MS with the oldest held ticket; once a push or probe succeeds,
 * the card withdraws itself and the remaining held tickets merge in order with no owner step.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { normaliseFailure, redactForModel } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, reviewHolds, reviewHoldWaits, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { mergeContext } from "./decision-context.js";
import { isGitTransportFault } from "./git-transport-fault.js";

/** How often Boss Man probes a held project with the oldest held ticket (default 5 minutes; tests override via env). */
export const GATE_FAULT_PROBE_MS =
  Number(process.env.BOSSMAN_GATE_FAULT_PROBE_MS) > 0 ? Number(process.env.BOSSMAN_GATE_FAULT_PROBE_MS) : 5 * 60_000;

/** Activity kind recorded when a non-merge gate push (such as a CI publish) succeeds, so alert-clearing sees it too. */
export const GATE_PUSH_OK_KIND = "gate_push_ok";

export type GateFaultCategory = "push_refused" | "runner_infra";
export type GateFaultMatch = { key: string; category: GateFaultCategory; summary: string };

/**
 * Branch-specific or single-ticket push refusals: never stop the merge queue for these.
 * Every other ticket's branch can still land normally.
 */
const BRANCH_SPECIFIC: RegExp[] = [
  /secrets scan found something/i,
  /isn't the one this ticket's merge prepared/i,
  /non-fast-forward/i,
  /\(fetch first\)/i,
  /\(stale info\)/i,
  /without [`']?workflows?[`']? (scope|permission)/i,
  /refusing to allow[^\n]*workflow/i,
  /protected branch/i,
  /hook declined/i,
  /pre-receive hook/i,
  /\bGH001\b|\bGH006\b|\bGH009\b|\bGH013\b/,
  /push protection/i,
  /exceeds[^\n]*file size limit|large files detected/i,
  /cannot lock ref/i,
  /branch_moved|branch changed/i,
];

/** Runner machine faults that affect every merge on the host, not just one branch. */
const RUNNER_INFRA: RegExp[] = [
  /\bENOSPC\b|no space left on device/i,
  /out of memory|\bENOMEM\b|cannot allocate memory/i,
];

/** Host, account, token, permission, billing or repository refusals that stop every push in the project. */
const SHARED_PUSH_REFUSAL: RegExp[] = [
  /couldn't push the merge\b/i,
  /authentication failed/i,
  /permission denied/i,
  /permission to \S+ denied/i,
  /repository not found/i,
  /could not read username/i,
  /invalid username or password/i,
  /returned error:\s*4(?!08|29)\d\d/i,
  /\bHTTP 4(?!08|29)\d\d\b/,
  /account[^\n]*suspend|suspended[^\n]*account|your account has been suspended/i,
  /billing|payment required|spending limit|locked due to billing/i,
  /read-only|repository[^\n]*archived|write access[^\n]*disabled|insufficient permissions/i,
];

const KEY_BODY_MAX = 140;

/**
 * Classifies a merge error into a project-wide gate fault (no branch caused it) or null (branch-specific
 * refusal, transient transport blip handled by BOS-1860, or unrelated error).
 */
export function gateFaultKey(message: string | null | undefined): GateFaultMatch | null {
  const raw = String(message ?? "").trim();
  if (!raw) return null;
  // BOS-1860's network-blip retry handles transient transport faults first.
  if (isGitTransportFault(raw)) return null;
  if (BRANCH_SPECIFIC.some((re) => re.test(raw))) return null;

  let category: GateFaultCategory | null = null;
  if (RUNNER_INFRA.some((re) => re.test(raw))) category = "runner_infra";
  else if (SHARED_PUSH_REFUSAL.some((re) => re.test(raw))) category = "push_refused";
  if (!category) return null;

  const redacted = redactForModel(raw);
  const stripped = redacted
    .replace(/\bbossman-ci\/\S+/gi, "bossman-ci/<branch>")
    .replace(/\bbossman\/\S+/gi, "bossman/<branch>")
    .replace(/\brefs\/(?:heads|remotes)\/\S+/gi, "refs/<ref>");
  const body = normaliseFailure(stripped).slice(0, KEY_BODY_MAX);
  const summary = redacted.replace(/\s+/g, " ").trim().slice(0, 300);
  return { key: `gate-fault:${category}:${body}`, category, summary };
}

export type OpenGateFault = {
  id: string;
  key: string;
  question: string;
  category: GateFaultCategory;
  lastProbeAt: Date;
};

/** The open shared-gate-fault card for this project, if any. */
export async function openProjectGateFault(db: Db, companyId: string, projectId: string): Promise<OpenGateFault | null> {
  const [d] = await db
    .select({ id: decisions.id, question: decisions.question, createdAt: decisions.createdAt, context: decisions.context })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "open"),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        sql`${decisions.context}->'fault'->>'kind' = 'shared-gate-fault'`,
        sql`${decisions.context}->'fault'->>'projectId' = ${projectId}`,
      ),
    )
    .orderBy(desc(decisions.createdAt))
    .limit(1);
  if (!d) return null;
  const fault = (d.context as { fault?: { key?: string; category?: string; lastProbeAt?: string } } | null)?.fault;
  const parsed = fault?.lastProbeAt ? Date.parse(fault.lastProbeAt) : NaN;
  return {
    id: d.id,
    key: fault?.key ?? `shared-gate-fault:${projectId}`,
    question: d.question,
    category: fault?.category === "runner_infra" ? "runner_infra" : "push_refused",
    lastProbeAt: Number.isFinite(parsed) ? new Date(parsed) : d.createdAt,
  };
}

/**
 * Withdraws every open shared-gate-fault card for a project once a push or merge succeeds, so held
 * tickets are released immediately with no owner step. Returns how many cards were cleared.
 */
export async function clearProjectGateFaults(
  db: Db,
  companyId: string,
  projectId: string,
  reason: string,
  now: Date = new Date(),
): Promise<number> {
  const open = await db
    .select({ id: decisions.id, question: decisions.question })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "open"),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        sql`${decisions.context}->'fault'->>'kind' = 'shared-gate-fault'`,
        sql`${decisions.context}->'fault'->>'projectId' = ${projectId}`,
      ),
    );
  let cleared = 0;
  for (const d of open) {
    const [done] = await db
      .update(decisions)
      .set({
        status: "withdrawn",
        answeredAt: now,
        dedupeKey: null,
        context: mergeContext({ withdrawn: { by: "system", note: reason, at: now.toISOString() } }),
      })
      .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")))
      .returning({ id: decisions.id, question: decisions.question });
    if (!done) continue;
    cleared++;
    await record(db, {
      companyId,
      kind: "decision_withdrawn",
      summary: `Boss Man closed "${done.question.slice(0, 120)}" by itself: ${reason}`,
      at: now,
    });
  }
  return cleared;
}

export type DueGateFaultProbe = {
  cardId: string;
  companyId: string;
  projectId: string;
  ticketIds: string[];
};

/**
 * Finds open shared-gate-fault cards whose last probe (or creation time) is at least `probeMs` old,
 * atomically stamps `lastProbeAt` in PostgreSQL so concurrent passes never launch duplicate probes,
 * and returns the held tickets waiting on each card ordered oldest-first.
 */
export async function dueGateFaultProbes(
  db: Db,
  now: Date = new Date(),
  probeMs: number = GATE_FAULT_PROBE_MS,
): Promise<DueGateFaultProbe[]> {
  const open = await db
    .select({ id: decisions.id, companyId: decisions.companyId, createdAt: decisions.createdAt, context: decisions.context })
    .from(decisions)
    .where(
      and(
        eq(decisions.status, "open"),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        sql`${decisions.context}->'fault'->>'kind' = 'shared-gate-fault'`,
      ),
    )
    .orderBy(asc(decisions.createdAt), asc(decisions.id));

  const due: DueGateFaultProbe[] = [];
  for (const d of open) {
    const fault = (d.context as { fault?: Record<string, unknown> } | null)?.fault;
    if (!fault) continue;
    const projectId = typeof fault.projectId === "string" && fault.projectId ? fault.projectId : null;
    if (!projectId) continue;
    const prevIso = typeof fault.lastProbeAt === "string" && fault.lastProbeAt ? fault.lastProbeAt : null;
    const lastMs = prevIso ? Date.parse(prevIso) : d.createdAt.getTime();
    if (!Number.isFinite(lastMs) || now.getTime() - lastMs < probeMs) continue;

    const held = await db
      .select({ ticketId: reviewHolds.ticketId })
      .from(reviewHoldWaits)
      .innerJoin(reviewHolds, eq(reviewHolds.id, reviewHoldWaits.holdId))
      .innerJoin(tickets, eq(tickets.id, reviewHolds.ticketId))
      .where(
        and(
          eq(reviewHoldWaits.blockerDecisionId, d.id),
          eq(reviewHolds.status, "open"),
          eq(tickets.systemState, "review"),
        ),
      )
      .orderBy(asc(reviewHolds.createdAt), asc(reviewHolds.id));
    if (!held.length) continue;

    // Conditional update on lastProbeAt guarantees concurrent sweeps never launch duplicate probes.
    const prevCond =
      prevIso === null
        ? sql`${decisions.context}->'fault'->>'lastProbeAt' is null`
        : sql`${decisions.context}->'fault'->>'lastProbeAt' = ${prevIso}`;
    const [claimed] = await db
      .update(decisions)
      .set({ context: mergeContext({ fault: { ...fault, lastProbeAt: now.toISOString() } }) })
      .where(and(eq(decisions.id, d.id), eq(decisions.status, "open"), prevCond))
      .returning({ id: decisions.id });
    if (!claimed) continue;

    due.push({ cardId: d.id, companyId: d.companyId, projectId, ticketIds: held.map((h) => h.ticketId) });
  }
  return due;
}
