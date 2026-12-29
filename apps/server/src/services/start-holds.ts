// BOS-5074: one server answer to "can this start, and if not, why?".
// The company answer (companyGateHolds) is read by setup.startBlock and the per-task check; the per-task answer
// (ticketStartHolds) adds the task's own waits and the wake's stored reason, mapped to the same codes shared with the web.
import { and, desc, eq, gte, inArray, isNull, like, or } from "drizzle-orm";
import { WORKING_HOURS_REASON, SHARE_HELD_PREFIX, readShareHold, shareHoldEnds, type SandboxReport, type StartHold, type StartHoldCode } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, runners, settings, tickets, wakes } from "../db/schema.js";
import { USED_UP_NO_RESET, USED_UP_PREFIX } from "./account-used-up.js";
import { agentWipHolds, WIP_REFUSED_REASON } from "./agent-wip.js";
import { CEO_BATCH_BUSY_WHY } from "./ceo-batch.js";
import { HELD_AGENT, HELD_ALL_COMPANIES, HELD_BACKGROUND, HELD_CHAT, HELD_COMPANY, HELD_REPLY } from "./fair-share.js";
import { agentHold, FENCE_HELD, FENCE_KEEP_STOPPED, fenceUnavailableKey, GUARD_HELD, GUARD_KEEP_STOPPED, guardUnavailableKey, REPORT_STALE_MS, UNPROVEN_HELD } from "./fence-default.js";
import { getHold, HOLD_REASON, HOLD_RELEASED_REASON, holdBlocksStarts, WRAPUP_HOLD_REASON } from "./maintenance.js";
import { openBlockersForTickets } from "./ticket-links.js";
import { HELD_ASSIGNED_TICKET, HELD_CHECK_RESULT } from "./wake-reasons.js";

export type StartHoldDeps = { isConnected: (runnerId: string) => boolean; requireProof: boolean; now: Date };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Soo's {time}: "at 14:00 UTC" today, "on 30 Dec at 14:00 UTC" on another day (BOS-5074). */
export function untilWords(at: Date, now: Date, lead = ", "): string {
  const sameDay = at.getUTCFullYear() === now.getUTCFullYear() && at.getUTCMonth() === now.getUTCMonth() && at.getUTCDate() === now.getUTCDate();
  const hm = `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")}`;
  if (sameDay) return `${lead}at ${hm} UTC`;
  return `${lead}on ${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} at ${hm} UTC`;
}

/** What setup.startBlock returns for a company; the per-task check reads its legacy account/funding facts too. */
export type CompanyStartBlock = { holds: StartHold[]; noFunding: string[]; ceoId: string | null; ceoNeedsFunding: boolean; ceoName: string | null; companyName: string | null };

/** The stored wake reason (scheduler status_reason) as a shared hold code, or null when it is not a hold. */
export function holdFromWakeReason(reason: string | null | undefined): StartHoldCode | null {
  if (!reason) return null;
  const r = reason.trim();
  if (r === FENCE_HELD) return "fence";
  if (r === GUARD_HELD) return "guard";
  if (r === UNPROVEN_HELD) return "unproven";
  if (r === "company paused") return "company_paused";
  if (r === "agent paused") return "agent_paused";
  if (r === HOLD_REASON) return "update";
  if (r === WRAPUP_HOLD_REASON) return "wrapup";
  if (r === "quiet hours") return "quiet_hours";
  if (r === WORKING_HOURS_REASON) return "working_hours";
  // The scheduler's own slot-cap reasons (with or without its "(n of m slots busy)" suffix).
  const slotCap = (base: string) => r === base || r.startsWith(`${base} (`);
  if (slotCap(HELD_AGENT)) return "slots_agent";
  if (slotCap(HELD_BACKGROUND)) return "slots_background";
  if (slotCap(HELD_COMPANY)) return "slots_company";
  if (slotCap(HELD_ALL_COMPANIES)) return "slots_all";
  // The other ordinary waits the scheduler stores on a wake: yields while its agent starts its assigned ticket or
  // picks up a check result, the CEO's own batch lane, and a chat/reply slot. All mean the agent is busy for now.
  if (r === HELD_ASSIGNED_TICKET || r === HELD_CHECK_RESULT || r === HELD_CHAT || r === HELD_REPLY || r === CEO_BATCH_BUSY_WHY) return "slots_agent";
  if (r === "runner offline") return "runner";
  if (r === WIP_REFUSED_REASON) return "wip_agent";
  if (r === HOLD_RELEASED_REASON) return "starting";
  if (r === "budget limit reached") return "budget";
  if (r === "budget check failed") return "budget_check";
  if (r === "project monthly cap reached") return "project_cap";
  if (r === "ticket cost cap reached") return "ticket_cap";
  if (r.startsWith("waiting briefly for more")) return "starting";
  if (r.startsWith(SHARE_HELD_PREFIX)) return "share";
  if (r.startsWith(USED_UP_PREFIX)) return "used_up";
  if (r.startsWith("subscription ")) return "quota";
  if (r.startsWith("Google sign-in needed")) return "google_signin";
  return null;
}

async function openChoiceCards(db: Db, companyId: string): Promise<{ fence?: string; guard?: string }> {
  const keys = [fenceUnavailableKey(companyId), guardUnavailableKey(companyId)];
  const rows = await db
    .select({ id: decisions.id, dedupeKey: decisions.dedupeKey })
    .from(decisions)
    .where(and(inArray(decisions.dedupeKey, keys), eq(decisions.status, "open")));
  const out: { fence?: string; guard?: string } = {};
  for (const r of rows) {
    if (r.dedupeKey === keys[0]) out.fence = r.id;
    if (r.dedupeKey === keys[1]) out.guard = r.id;
  }
  return out;
}

/**
 * True when the owner chose to keep agents stopped in the current episode: the current episode's card was answered that
 * way, or the latest choice in Settings (made during this episode) was to keep them stopped. An older episode's choice,
 * a saved fence mode (Watch is not "keep stopped"), or a later choice to run without it does not count (BOS-5074 review).
 */
async function choseKeepStopped(db: Db, companyId: string, feature: "fence" | "guard"): Promise<boolean> {
  const key = feature === "fence" ? fenceUnavailableKey(companyId) : guardUnavailableKey(companyId);
  const [card] = await db
    .select({ status: decisions.status, answer: decisions.answer, createdAt: decisions.createdAt })
    .from(decisions)
    .where(eq(decisions.dedupeKey, key))
    .orderBy(desc(decisions.createdAt))
    .limit(1);
  // No current episode card means no current-episode choice to show; the choice-needed message is shown instead.
  if (!card) return false;
  const keepStopped = feature === "fence" ? FENCE_KEEP_STOPPED : GUARD_KEEP_STOPPED;
  if (card.status === "answered" && card.answer === keepStopped) return true;
  // Settings records these choices in the activity log (no column holds "keep stopped" for the guard). The latest
  // choice wins, and it must have been made during this episode (not before the episode's card was raised).
  const keepStoppedSummary = feature === "fence" ? "Owner chose to keep agents stopped until the fence works" : "Owner chose to keep agents stopped until the network guard is proven";
  const choice = feature === "fence"
    ? or(eq(activity.summary, keepStoppedSummary), eq(activity.summary, "Owner chose to run agents without the fence: this company's runner can't fence agents"), like(activity.summary, "Owner set the agent fence to %"))
    : or(eq(activity.summary, keepStoppedSummary), eq(activity.summary, "Owner chose to run agents without the network guard on this runner"));
  const [latest] = await db
    .select({ summary: activity.summary })
    .from(activity)
    .where(and(eq(activity.companyId, companyId), eq(activity.kind, "settings"), gte(activity.at, card.createdAt), choice))
    .orderBy(desc(activity.at), desc(activity.id))
    .limit(1);
  return latest?.summary === keepStoppedSummary;
}

/**
 * The company-wide holds besides the setup checklist's account, funding and runner facts: the runner's safety gate
 * (fence, network guard, no report yet), all work stopped, the company paused, and an update or wrap-up hold.
 * Uses the same facts and the same agentHold rule as the scheduler's tickOnce.
 */
export async function companyGateHolds(db: Db, companyId: string, deps: StartHoldDeps): Promise<{ holds: StartHold[]; companyName: string | null }> {
  const [row] = await db
    .select({
      id: companies.id,
      name: companies.name,
      paused: companies.paused,
      fenceMode: companies.fenceMode,
      fenceModeChosenAt: companies.fenceModeChosenAt,
      fenceOffFingerprint: companies.fenceOffFingerprint,
      guardOffChosenAt: companies.guardOffChosenAt,
      guardOffFingerprint: companies.guardOffFingerprint,
      runnerId: runners.id,
      sandbox: runners.sandbox,
      sandboxCheckedAt: runners.sandboxCheckedAt,
    })
    .from(companies)
    .leftJoin(runners, eq(runners.companyId, companies.id))
    .where(eq(companies.id, companyId));
  if (!row) return { holds: [], companyName: null };
  const holds: StartHold[] = [];
  if (row.runnerId && deps.isConnected(row.runnerId)) {
    const sandbox = (row.sandbox as SandboxReport | null) ?? null;
    const checkedAt = row.sandboxCheckedAt ?? null;
    const why = agentHold(row, sandbox, checkedAt, { requireProof: deps.requireProof, now: deps.now });
    if (why === FENCE_HELD) {
      const stopped = await choseKeepStopped(db, companyId, "fence");
      holds.push(stopped ? { code: "fence", variant: "stopped", companyName: row.name } : { code: "fence", cardId: (await openChoiceCards(db, companyId)).fence ?? null, companyName: row.name });
    } else if (why === GUARD_HELD) {
      const stopped = await choseKeepStopped(db, companyId, "guard");
      holds.push(stopped ? { code: "guard", variant: "stopped", companyName: row.name } : { code: "guard", cardId: (await openChoiceCards(db, companyId)).guard ?? null, companyName: row.name });
    } else if (why === UNPROVEN_HELD) {
      const stale = !!checkedAt && deps.now.getTime() - checkedAt.getTime() >= REPORT_STALE_MS;
      holds.push({ code: "unproven", ...(stale ? { variant: "stale" as const } : {}), companyName: row.name });
    }
  }
  const [pausedRow] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, "paused"));
  if (pausedRow?.value === true) holds.push({ code: "all_paused", companyName: row.name });
  if (row.paused) holds.push({ code: "company_paused", companyName: row.name });
  const hold = await getHold(db);
  if (hold && holdBlocksStarts(hold, deps.now)) holds.push({ code: hold.kind === "wrapup" ? "wrapup" : "update", companyName: row.name });
  return { holds, companyName: row.name };
}

export type TicketRow = { id: string; companyId?: string; projectName?: string | null; systemState: string; assigneeAgentId: string | null; planFirst: boolean; planApprovedAt: Date | string | null; plan?: string | null; hasPlan?: boolean };

/**
 * The shared answer for one task given to an agent that has not started: the first hold that applies, or the momentary
 * "starting" line when its run is queued, the no-start line when nothing is queued, or the unknown-reason line when the
 * stored reason is not one we know. Null for a task that is not a fresh assigned task (done, in progress, in review,
 * unassigned, or one that has already run).
 */
export async function ticketStartHolds(db: Db, companyId: string, rows: TicketRow[], block: CompanyStartBlock, deps: StartHoldDeps): Promise<Map<string, StartHold>> {
  // not state: built for this call and returned to the caller.
  const out = new Map<string, StartHold>();
  const candidates = rows.filter((t) => (t.systemState === "backlog" || t.systemState === "ready") && t.assigneeAgentId);
  if (!candidates.length) return out;
  const ids = candidates.map((t) => t.id);
  // BOS-5074 review: use the same "not started" rule as wasStarted: a state change to in progress, not any run on the
  // ticket (a colleague's run, an owner chat run or a limit-refused start are not the assignee starting the task).
  const started = new Set((await db.select({ ticketId: activity.ticketId }).from(activity).where(and(inArray(activity.ticketId, ids), eq(activity.kind, "state"), like(activity.summary, "% -> in_progress%")))).map((r) => r.ticketId));
  const fresh = candidates.filter((t) => !started.has(t.id));
  if (!fresh.length) return out;
  const freshIds = fresh.map((t) => t.id);
  const agentIds = [...new Set(fresh.map((t) => t.assigneeAgentId!))];
  // Batch every per-task fact once: no query here grows with the number of unstarted tasks on the board.
  const fullRows = new Map((await db.select().from(tickets).where(inArray(tickets.id, freshIds))).map((t) => [t.id, t]));
  const people = new Map((await db.select({ id: agents.id, name: agents.name, paused: agents.paused, duty: agents.duty }).from(agents).where(inArray(agents.id, agentIds))).map((a) => [a.id, a]));
  const blockersBy = await openBlockersForTickets(db, freshIds);
  const wakeRows = await db
    .select({ ticketId: wakes.ticketId, agentId: wakes.agentId, status: wakes.status, statusReason: wakes.statusReason, notBefore: wakes.notBefore })
    .from(wakes)
    .where(and(inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId), inArray(wakes.ticketId, freshIds), inArray(wakes.agentId, agentIds)))
    .orderBy(desc(wakes.createdAt));
  const wakeBy = new Map<string, (typeof wakeRows)[number]>(); // not state: local to this call
  for (const w of wakeRows) {
    const key = `${w.ticketId}:${w.agentId}`;
    if (!wakeBy.has(key)) wakeBy.set(key, w);
  }
  const wipBy = await agentWipHolds(db, fresh.map((t) => fullRows.get(t.id)).filter((x): x is typeof tickets.$inferSelect => !!x));
  const blockIds = new Set(block.noFunding);
  const gate = block.holds.filter((h) => h.code !== "account" && h.code !== "funding" && h.code !== "runner");
  const runnerHeld = block.holds.some((h) => h.code === "runner");
  const companyName = block.companyName ?? null;
  for (const t of fresh) {
    const person = people.get(t.assigneeAgentId!);
    const agentName = person?.name ?? null;
    const projectName = t.projectName ?? null;
    const hold = (code: StartHoldCode, extra: Partial<StartHold> = {}): StartHold => ({ code, agentName, agentId: t.assigneeAgentId, companyName, projectName, ...extra });
    // 1. The company-wide holds that stop this assignee.
    if (blockIds.has(t.assigneeAgentId!)) {
      out.set(t.id, hold("account", { ceoBlocked: t.assigneeAgentId === block.ceoId, workerOnly: t.assigneeAgentId !== block.ceoId }));
      continue;
    }
    if (block.ceoNeedsFunding && t.assigneeAgentId === block.ceoId) {
      out.set(t.id, hold("funding", { ceoBlocked: true }));
      continue;
    }
    if (runnerHeld) {
      out.set(t.id, hold("runner"));
      continue;
    }
    // BOS-5074 review: the scheduler lets a board-tools-only agent (the personal assistant) start without the fence/guard.
    const boardToolsOnly = person?.duty === "assistant";
    const gateHit = gate.find((h) => (!h.agentId || h.agentId === t.assigneeAgentId) && !(boardToolsOnly && (h.code === "fence" || h.code === "guard" || h.code === "unproven")));
    if (gateHit) {
      out.set(t.id, hold(gateHit.code, { cardId: gateHit.cardId ?? null, variant: gateHit.variant ?? null, kind: gateHit.kind ?? null, reason: gateHit.reason ?? null, attempt: gateHit.attempt ?? null, nextTryAt: gateHit.nextTryAt ?? null, installing: gateHit.installing ?? null, otherPrograms: gateHit.otherPrograms ?? null }));
      continue;
    }
    if (person?.paused) {
      out.set(t.id, hold("agent_paused"));
      continue;
    }
    // 2. The task's own waits: blockers (or an open owner question), an unapproved plan (once one exists), then the
    // start limits (WIP, next up, the queue).
    const blockers = blockersBy.get(t.id) ?? [];
    if (blockers.length) {
      out.set(t.id, hold("blocked", { variant: blockers.some((b) => b.kind === "decision") ? "question" : null }));
      continue;
    }
    const fullRow = fullRows.get(t.id);
    if (t.planFirst && !t.planApprovedAt && (t.plan || t.hasPlan || !!fullRow?.plan)) {
      out.set(t.id, hold("plan"));
      continue;
    }
    const wip = fullRow ? (wipBy.get(t.id) ?? null) : null;
    if (wip) {
      const code: StartHoldCode = wip.scope === "queue" ? "queue" : wip.scope === "next_up" ? "next_up" : wip.scope === "company" ? "wip_company" : "wip_agent";
      let variant: StartHold["variant"] = null;
      if (code === "queue" && wip.queueLimits) {
        const ownerOver = wip.queueLimits.owner;
        const otherOver = wip.queueLimits.merges || wip.queueLimits.checks;
        if (ownerOver) variant = otherOver ? "ownerQueueBoth" : "ownerQueue";
      }
      out.set(t.id, hold(code, variant ? { variant } : {}));
      continue;
    }
    // 3. The task's own wake and its stored reason (account holds, slots, quiet/working hours, update, budget, share...).
    const wake = wakeBy.get(`${t.id}:${t.assigneeAgentId!}`);
    if (!wake) {
      out.set(t.id, hold("no_start"));
      continue;
    }
    const wakeCode = holdFromWakeReason(wake.statusReason);
    // A stored gate reason can outlive the state it named (an owner's choice or a working fence clears the gate at once,
    // before the scheduler rewrites the wake): the live company answer above wins, so show the task starting instead.
    const gateCodes: StartHoldCode[] = ["fence", "guard", "unproven", "all_paused", "company_paused", "agent_paused", "update", "wrapup"];
    if (wakeCode && gateCodes.includes(wakeCode)) {
      out.set(t.id, hold("starting"));
      continue;
    }
    if (wakeCode === "starting" || (wake.status === "queued" && !wake.statusReason)) {
      out.set(t.id, hold("starting"));
      continue;
    }
    if (wakeCode) {
      let variant: StartHold["variant"] = null;
      if (wakeCode === "share") {
        const h = readShareHold(wake.statusReason);
        if (h && !shareHoldEnds(h)) variant = "firm";
      }
      // Soo's {time}: when the wait has a known end, say when it ends; leave it out when unknown or already past.
      const hasUntil = !!wake.notBefore && wake.notBefore.getTime() > deps.now.getTime();
      let until = hasUntil ? untilWords(wake.notBefore!, deps.now) : null;
      if (wakeCode === "budget" && until) {
        variant = "reset";
        until = untilWords(wake.notBefore!, deps.now, " ");
      }
      if (wakeCode === "used_up" && (wake.statusReason ?? "").includes(USED_UP_NO_RESET)) {
        variant = "noReset";
        if (until) until = untilWords(wake.notBefore!, deps.now, " ");
      }
      out.set(t.id, hold(wakeCode, { variant, until }));
      continue;
    }
    // A stored reason we do not recognise: say so, with the reason itself, rather than claiming it is starting.
    if (wake.statusReason) {
      out.set(t.id, hold("unknown_reason", { reason: wake.statusReason }));
      continue;
    }
    out.set(t.id, hold("starting"));
  }
  return out;
}
