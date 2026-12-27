/**
 * BOS-4262: a gate fault no branch caused (the git host refusing a push for an account, token, permission, billing or
 * repository fault, or the runner machine out of disk or memory) stops the merge queue after the first failure under one
 * shared-fault card instead of one merge-stuck card per ticket. Approved tickets wait in "Passed, held" on that card and
 * Boss Man probes every GATE_FAULT_PROBE_MS by merging one of them. Only a push of the kind that was refused clears the
 * fault; answering the card does not.
 */
import { and, asc, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { normaliseFailure, redactForModel } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, reviewHolds, reviewHoldWaits, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { NOT_A_FAULT } from "./alert-kinds.js";
import { isGitTransportFault } from "./git-transport-fault.js";
import { queueEnteredAt } from "./merge-line.js";

/** How often Boss Man probes a held project (default 5 minutes; tests override via env). */
export const GATE_FAULT_PROBE_MS =
  Number(process.env.BOSSMAN_GATE_FAULT_PROBE_MS) > 0 ? Number(process.env.BOSSMAN_GATE_FAULT_PROBE_MS) : 5 * 60_000;

/** Activity kind recorded when a push clears a standing fault, so alert-clearing sees it too. */
export const GATE_PUSH_OK_KIND = "gate_push_ok";

/** How long after a fault cleared a ticket refused under it is still known as the one with its own fault. */
const OWN_FAULT_MEMORY_MS = 24 * 60 * 60_000;

export type GateFaultCategory = "push_refused" | "runner_infra";
/** Which push the runner was making: the merge to the default branch, the CI branch, or a pull request's branch. */
export type PushKind = "main" | "ci" | "pr";
export type GateFaultMatch = { key: string; category: GateFaultCategory; push: PushKind | null; summary: string };

// The runner's own words for a push the git host didn't take (apps/runner/src/workspace.ts). Any other message may quote a
// ticket title or a file name, so it is never read as the host's answer.
const PUSH_PREFIXES: [PushKind, RegExp][] = [
  ["ci", /^Couldn't push the merge commit to /],
  ["main", /^Couldn't push the merge to /],
  ["pr", /^Couldn't push bossman\/[^\s:]+: /],
];

/** Refusals that are about one branch's commits or refs, even when the same answer also carries a status code. */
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
  /\bGH001\b|\bGH006\b|\bGH007\b|\bGH008\b|\bGH009\b|\bGH013\b/,
  /push protection/i,
  /exceeds[^\n]*file size limit|large files detected/i,
  /pack exceeds maximum allowed size/i,
  /unpack failed/i,
  /cannot lock ref/i,
  /branch_moved|branch changed/i,
];

/**
 * The host's own words for an account, token, permission, billing or repository fault. Only these stop the whole queue:
 * a refusal worded any other way stays on its own ticket.
 */
const HOST_REFUSALS: RegExp[] = [
  /permission to \S+ denied/i,
  /write access to (this )?repository not granted/i,
  /permission denied \(publickey/i,
  /key you are authenticating with (has been |is )?(marked as |set to )?read[- ]only/i,
  /you are not allowed to push code to this project/i,
  /resource not accessible by (personal access token|integration)/i,
  /authentication failed/i,
  /invalid username or (password|token)/i,
  /could not read (username|password)/i,
  /http basic: access denied/i,
  /bad credentials/i,
  /(password authentication was|support for password authentication was) removed/i,
  /returned error: 40[123]\b/i,
  /repository (not found|'[^'\n]*' not found)/i,
  /account (has been |is |was )?(suspended|blocked|disabled|locked)/i,
  /locked due to (a )?billing/i,
  /billing (issue|problem)/i,
  /spending limit/i,
  /payment required/i,
  /access to this repository has been disabled/i,
  /repository (was|is|has been) (archived|disabled)/i,
];

/** Runner machine faults that affect every merge on the host, not just one branch. */
const RUNNER_INFRA: RegExp[] = [
  /(?<![/\\])(?:\bENOSPC\b|\bno space left on device\b)(?![/\\]|\.[a-z0-9])/i,
  /(?<![/\\])(?:\bout of memory\b|\bENOMEM\b|\bcannot allocate memory\b)(?![/\\]|\.[a-z0-9])/i,
];

/** Text that can quote a ticket title or a path, and the git host's own lines: none says anything about the runner machine. */
const NOT_THE_RUNNER = /"[^"\n]*"|(?<=^|[\s(:])'[^'\n]*'|remote:[^\n]*/g;

const KEY_BODY_MAX = 140;

/**
 * Classifies a merge error into a project-wide gate fault (no branch caused it) or null (a branch's own refusal, a network
 * blip BOS-1860 retries, or anything not recognised).
 */
export function gateFaultKey(message: string | null | undefined): GateFaultMatch | null {
  const raw = String(message ?? "").trim();
  if (!raw) return null;
  // BOS-1860's network-blip retry handles transient transport faults first.
  if (isGitTransportFault(raw)) return null;
  if (BRANCH_SPECIFIC.some((re) => re.test(raw))) return null;

  const push = PUSH_PREFIXES.find(([, re]) => re.test(raw))?.[0] ?? null;
  let category: GateFaultCategory;
  if (RUNNER_INFRA.some((re) => re.test(raw.replace(NOT_THE_RUNNER, " ")))) category = "runner_infra";
  else if (push && HOST_REFUSALS.some((re) => re.test(raw))) category = "push_refused";
  else return null;

  const redacted = redactForModel(raw);
  const stripped = redacted
    .replace(/\bbossman-ci\/\S+/gi, "bossman-ci/<branch>")
    .replace(/\bbossman\/\S+/gi, "bossman/<branch>")
    .replace(/\brefs\/(?:heads|remotes)\/\S+/gi, "refs/<ref>");
  const body = normaliseFailure(stripped).slice(0, KEY_BODY_MAX);
  const summary = redacted.replace(/\s+/g, " ").trim().slice(0, 300);
  return { key: `gate-fault:${category}:${body}`, category, push: category === "push_refused" ? push : null, summary };
}

export type GateFault = {
  id: string;
  companyId: string;
  projectId: string;
  key: string;
  category: GateFaultCategory;
  push: PushKind | null;
  createdAt: Date;
  lastProbeAt: string | null;
  /** Tickets probed in this round, so the next probe takes another. */
  tried: string[];
  /** Tickets the host refused while this card stood. */
  refused: string[];
};

type FaultFields = { key?: string; projectId?: string; category?: string; push?: string; lastProbeAt?: string; tried?: string[]; refused?: string[]; clearedBy?: string | null; clearedAt?: string; own?: string };

const IS_GATE_FAULT = sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner') and ${decisions.context}->'fault'->>'kind' = 'shared-gate-fault'`;

/**
 * A fault card that still holds the merge queue: open, or answered with anything but "Not a fault" ("Got it" says the card
 * was read, not that the host takes pushes again), and not yet cleared by a push.
 */
export const STANDING_GATE_FAULT: SQL = and(
  IS_GATE_FAULT,
  sql`${decisions.context}->'fault'->>'clearedAt' is null`,
  or(eq(decisions.status, "open"), and(eq(decisions.status, "answered"), sql`coalesce(${decisions.answer}, '') <> ${NOT_A_FAULT}`)),
)!;

const patchFault = (patch: FaultFields) => sql`jsonb_set(${decisions.context}, '{fault}', (${decisions.context}->'fault') || ${JSON.stringify(patch)}::jsonb)`;

const faultFields = (context: unknown): FaultFields => (context as { fault?: FaultFields } | null)?.fault ?? {};

function asGateFault(d: { id: string; companyId: string; createdAt: Date; context: unknown }): GateFault {
  const f = faultFields(d.context);
  return {
    id: d.id,
    companyId: d.companyId,
    projectId: f.projectId ?? "",
    key: f.key ?? `shared-gate-fault:${f.projectId ?? ""}`,
    category: f.category === "runner_infra" ? "runner_infra" : "push_refused",
    push: f.push === "main" || f.push === "ci" || f.push === "pr" ? f.push : null,
    createdAt: d.createdAt,
    lastProbeAt: f.lastProbeAt ?? null,
    tried: f.tried ?? [],
    refused: f.refused ?? [],
  };
}

const FAULT_COLUMNS = { id: decisions.id, companyId: decisions.companyId, createdAt: decisions.createdAt, context: decisions.context };

async function standingFaults(db: Db, companyId: string, projectId: string): Promise<GateFault[]> {
  const rows = await db
    .select(FAULT_COLUMNS)
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), STANDING_GATE_FAULT, sql`${decisions.context}->'fault'->>'projectId' = ${projectId}`))
    .orderBy(desc(decisions.createdAt));
  return rows.map(asGateFault);
}

/** The fault card holding this project's merge queue, if any. */
export async function standingProjectGateFault(db: Db, companyId: string, projectId: string): Promise<GateFault | null> {
  return (await standingFaults(db, companyId, projectId))[0] ?? null;
}

/** Records on the card that the host refused this ticket, and on a new card which push it was. */
export async function noteGateFaultRefusal(db: Db, cardId: string, ticketId: string, push: PushKind | null): Promise<void> {
  const [d] = await db.select(FAULT_COLUMNS).from(decisions).where(eq(decisions.id, cardId));
  if (!d) return;
  const f = asGateFault(d);
  await db
    .update(decisions)
    .set({ context: patchFault({ refused: [...f.refused.filter((id) => id !== ticketId), ticketId], ...(push && !f.push ? { push } : {}) }) })
    .where(eq(decisions.id, cardId));
}

/**
 * A ticket refused under an earlier card that another ticket's push then cleared has a refusal of its own (`own`: the
 * per-ticket merge-stuck path), but only until a second ticket is refused with no push of that kind in between: without that
 * limit a second outage gave every ticket the first one saw its own merge card. `first` is the ticket taken for its own
 * before, which now waits under the shared card too. The mark is on the cleared card, claimed by a conditional update.
 */
export async function claimOwnRefusal(
  db: Db,
  companyId: string,
  projectId: string,
  ticketId: string,
  push: PushKind | null,
  now: Date,
): Promise<{ own: true } | { own: false; first: string | null }> {
  const rows = await db
    .select(FAULT_COLUMNS)
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), IS_GATE_FAULT, sql`${decisions.context}->'fault'->>'projectId' = ${projectId}`, sql`${decisions.context}->'fault'->>'clearedBy' is not null`))
    .orderBy(desc(decisions.createdAt));
  const cleared = rows.map((d) => ({ id: d.id, f: faultFields(d.context) })).filter((d) => (d.f.push ?? null) === push);
  const first = cleared.map((d) => d.f.own).find((id) => id && id !== ticketId);
  if (first) return { own: false, first };
  const listed = cleared.some(({ f }) => f.clearedBy !== ticketId && (f.refused ?? []).includes(ticketId) && now.getTime() - Date.parse(f.clearedAt ?? "") < OWN_FAULT_MEMORY_MS);
  if (!listed) return { own: false, first: null };
  const [marked] = await db
    .update(decisions)
    .set({ context: patchFault({ own: ticketId }) })
    .where(and(eq(decisions.id, cleared[0]!.id), sql`coalesce(${decisions.context}->'fault'->>'own', ${ticketId}) = ${ticketId}`))
    .returning({ id: decisions.id });
  return marked ? { own: true } : claimOwnRefusal(db, companyId, projectId, ticketId, push, now);
}

/** A push of this kind went through, or a shared card now stands: the next refusal is judged afresh. */
export async function forgetOwnRefusals(db: Db, companyId: string, projectId: string, push: PushKind | null): Promise<void> {
  await db
    .update(decisions)
    .set({ context: sql`${decisions.context} #- '{fault,own}'` })
    .where(
      and(
        eq(decisions.companyId, companyId),
        IS_GATE_FAULT,
        sql`${decisions.context}->'fault'->>'projectId' = ${projectId}`,
        sql`${decisions.context}->'fault'->>'own' is not null`,
        sql`coalesce(${decisions.context}->'fault'->>'push', '') in ('', ${push ?? ""})`,
      ),
    );
}

/**
 * Ends the project's standing faults that `only` accepts, so held tickets are released with no owner step: an open card is
 * withdrawn, an answered one is marked cleared. `by` is the ticket whose push proved it. Returns how many ended.
 */
export async function clearProjectGateFaults(
  db: Db,
  companyId: string,
  projectId: string,
  o: { reason: string; now: Date; by: string; only: (fault: GateFault) => boolean },
): Promise<number> {
  let cleared = 0;
  for (const f of (await standingFaults(db, companyId, projectId)).filter(o.only)) {
    const context = patchFault({ clearedAt: o.now.toISOString(), clearedBy: o.by });
    const [withdrawn] = await db
      .update(decisions)
      .set({ status: "withdrawn", answeredAt: o.now, dedupeKey: null, context: sql`${context} || ${JSON.stringify({ withdrawn: { by: "system", note: o.reason, at: o.now.toISOString() } })}::jsonb` })
      .where(and(eq(decisions.id, f.id), eq(decisions.status, "open")))
      .returning({ question: decisions.question });
    if (!withdrawn) {
      const [marked] = await db.update(decisions).set({ context }).where(and(eq(decisions.id, f.id), STANDING_GATE_FAULT)).returning({ id: decisions.id });
      if (marked) cleared++;
      continue;
    }
    cleared++;
    await record(db, {
      companyId,
      kind: "decision_withdrawn",
      summary: `Boss Man closed "${withdrawn.question.slice(0, 120)}" by itself: ${o.reason}`,
      at: o.now,
    });
  }
  return cleared;
}

/** A push of this kind went through: it ends a fault raised for the same kind of push, and no other. */
export async function gatePushSucceeded(db: Db, o: { companyId: string; projectId: string; ticketId: string; push: PushKind; now: Date }): Promise<number> {
  const only = (f: GateFault) => f.push === o.push;
  await forgetOwnRefusals(db, o.companyId, o.projectId, o.push);
  if (!(await standingFaults(db, o.companyId, o.projectId)).some(only)) return 0;
  await record(db, { companyId: o.companyId, ticketId: o.ticketId, kind: GATE_PUSH_OK_KIND, summary: "A push to the git host went through.", detail: { projectId: o.projectId, push: o.push }, at: o.now });
  return clearProjectGateFaults(db, o.companyId, o.projectId, { reason: "A push succeeded, so the git host is accepting pushes again.", now: o.now, by: o.ticketId, only });
}

/** The place a ticket held on a shared gate fault keeps: when it entered the merge queue. Null when it was never so held. */
export async function gateFaultPlace(db: Db, ticketId: string): Promise<Date | null> {
  const [held] = await db
    .select({ id: reviewHolds.id })
    .from(reviewHoldWaits)
    .innerJoin(reviewHolds, eq(reviewHolds.id, reviewHoldWaits.holdId))
    .innerJoin(decisions, eq(decisions.id, reviewHoldWaits.blockerDecisionId))
    .where(and(eq(reviewHolds.ticketId, ticketId), IS_GATE_FAULT))
    .limit(1);
  return held ? queueEnteredAt(db, ticketId) : null;
}

/**
 * Holds in merge queue order: a gate-fault hold by the place its ticket keeps, any other by its age (BOS-1173). A hold is
 * stamped when its waiting ticket happens to wake, which says nothing about who was ahead.
 */
export async function inQueueOrder<T extends { ticketId: string; createdAt: Date }>(db: Db, holds: T[]): Promise<T[]> {
  const placed: { hold: T; at: number }[] = [];
  for (const hold of holds) placed.push({ hold, at: ((await gateFaultPlace(db, hold.ticketId)) ?? hold.createdAt).getTime() });
  return placed.sort((a, b) => a.at - b.at).map((p) => p.hold);
}

export type DueGateFaultProbe = {
  cardId: string;
  companyId: string;
  projectId: string;
  /** Held tickets in the order to try: those not yet probed this round first; urgent, then merge queue order. */
  ticketIds: string[];
};

/**
 * Standing faults whose last probe (or creation) is at least `probeMs` old, each with its held tickets. `lastProbeAt` is
 * stamped by a conditional update, so concurrent passes never launch two probes.
 */
export async function dueGateFaultProbes(
  db: Db,
  now: Date = new Date(),
  probeMs: number = GATE_FAULT_PROBE_MS,
): Promise<DueGateFaultProbe[]> {
  const rows = await db.select(FAULT_COLUMNS).from(decisions).where(STANDING_GATE_FAULT).orderBy(asc(decisions.createdAt), asc(decisions.id));

  const due: DueGateFaultProbe[] = [];
  for (const d of rows) {
    const f = asGateFault(d);
    if (!f.projectId) continue;
    const lastMs = f.lastProbeAt ? Date.parse(f.lastProbeAt) : f.createdAt.getTime();
    if (!Number.isFinite(lastMs) || now.getTime() - lastMs < probeMs) continue;

    const waiting = await db
      .select({ ticketId: reviewHolds.ticketId, createdAt: reviewHolds.createdAt, urgent: tickets.urgent })
      .from(reviewHoldWaits)
      .innerJoin(reviewHolds, eq(reviewHolds.id, reviewHoldWaits.holdId))
      .innerJoin(tickets, eq(tickets.id, reviewHolds.ticketId))
      .where(and(eq(reviewHoldWaits.blockerDecisionId, f.id), eq(reviewHolds.status, "open"), eq(tickets.systemState, "review")))
      .orderBy(asc(reviewHolds.createdAt), asc(reviewHolds.id));
    const held = (await inQueueOrder(db, waiting)).sort((a, b) => Number(b.urgent) - Number(a.urgent)).map((h) => h.ticketId);
    if (!held.length) continue;
    const roundOver = held.every((id) => f.tried.includes(id));
    const tried = roundOver ? [] : f.tried;

    const unchanged = f.lastProbeAt ? sql`${decisions.context}->'fault'->>'lastProbeAt' = ${f.lastProbeAt}` : sql`${decisions.context}->'fault'->>'lastProbeAt' is null`;
    const [claimed] = await db
      .update(decisions)
      .set({ context: patchFault({ lastProbeAt: now.toISOString(), tried }) })
      .where(and(eq(decisions.id, f.id), STANDING_GATE_FAULT, unchanged))
      .returning({ id: decisions.id });
    if (!claimed) continue;

    due.push({ cardId: f.id, companyId: f.companyId, projectId: f.projectId, ticketIds: [...held.filter((id) => !tried.includes(id)), ...held.filter((id) => tried.includes(id))] });
  }
  return due;
}

/** Records which held ticket the probe took, so the next probe takes another. */
export async function noteGateFaultProbe(db: Db, cardId: string, ticketId: string): Promise<void> {
  const [d] = await db.select(FAULT_COLUMNS).from(decisions).where(eq(decisions.id, cardId));
  if (!d) return;
  await db
    .update(decisions)
    .set({ context: patchFault({ tried: [...asGateFault(d).tried.filter((id) => id !== ticketId), ticketId] }) })
    .where(eq(decisions.id, cardId));
}
