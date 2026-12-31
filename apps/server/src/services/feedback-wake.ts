// BOS-4261: a feedback note saved into the inbox wakes whoever triages it (the company's Support
// agent, or the CEO when the company has none). One wake per note arrival; notes arriving close
// together share one wake (scheduler.ts, via the reason's batch window), naming every note id.
import { and, desc, eq, like, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, wakes } from "../db/schema.js";
import { currentAgents } from "./agents.js";

/** Wake reason for a new feedback note handed to whoever triages it (wake-classes.ts). */
export const FEEDBACK_NOTE_REASON = "feedback note";
/** The quiet gap after a portal feedback wake starts, so public posts cannot start triage (Support, or the CEO fallback) back to back. */
export const PORTAL_FEEDBACK_WAKE_GAP_MS = 10 * 60_000;
/** How many note ids a merged feedback wake names before it summarises the rest. */
export const FEEDBACK_WAKE_MAX_LISTED = 10;

export type FeedbackWakeAgent = { id: string; name: string; template: string | null; role: string; paused: boolean };
export type FeedbackWakeNote = { id: string; source: string };

/** Whether an agent is a Support agent: by template or by a name starting with "Support". */
export function isSupportAgent(a: { name: string; template: string | null }): boolean {
  return a.template === "support" || /^support\b/i.test(a.name);
}

/** The company's Support agent: by template or name, active and not paused; null when the company has none. */
export async function supportAgentFor(db: Db, companyId: string): Promise<FeedbackWakeAgent | null> {
  const team = await db.select({ id: agents.id, name: agents.name, template: agents.template, role: agents.role, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), currentAgents()));
  return team.find((a) => !a.paused && a.template === "support") ?? team.find((a) => !a.paused && isSupportAgent(a)) ?? null;
}

/** Whether the company has a Support agent that is paused; used to word the CEO fallback note. */
export async function hasPausedSupport(db: Db, companyId: string): Promise<boolean> {
  const team = await db.select({ name: agents.name, template: agents.template, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), currentAgents()));
  return team.some((a) => a.paused && isSupportAgent(a));
}

/** The company's CEO, for the fallback when it has no Support agent. */
export async function ceoAgentFor(db: Db, companyId: string): Promise<{ id: string } | null> {
  return (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"))))[0] ?? null;
}

/**
 * When triage (Support, or the CEO fallback) was recently started for a portal feedback note, the next portal
 * note waits until the gap ends. Event-driven: the deferral is computed from the last wake's launch time,
 * never a clock-based wake. Both paths use the same wake reason, so the agent id finds the right one.
 */
export async function portalFeedbackWakeDeferral(db: Db, agentId: string, now: Date): Promise<{ until: Date; why: string } | undefined> {
  const started = sql`coalesce(${wakes.launchedAt}, ${wakes.createdAt})`;
  const [last] = await db
    .select({ startedAt: started })
    .from(wakes)
    .where(and(eq(wakes.agentId, agentId), eq(wakes.reason, FEEDBACK_NOTE_REASON), eq(wakes.status, "launched"), like(wakes.note, "%(via portal)%")))
    .orderBy(desc(started))
    .limit(1);
  if (!last?.startedAt) return undefined;
  const until = new Date(new Date(last.startedAt as Date | string).getTime() + PORTAL_FEEDBACK_WAKE_GAP_MS);
  return until > now ? { until, why: "waiting for the gap after the last portal feedback wake" } : undefined;
}

function parseFeedbackWakeText(text: string | null | undefined): { entries: FeedbackWakeNote[]; total: number; portal: boolean } {
  const entries: FeedbackWakeNote[] = [];
  const seen = new Set<string>(); // shortcut: local to one call, gone when it returns, so nothing to lose on restart
  if (text) {
    for (const m of text.matchAll(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) \(via ([a-z0-9_-]+)\)/gi)) {
      if (seen.has(m[1]!)) continue;
      seen.add(m[1]!);
      entries.push({ id: m[1]!, source: m[2]! });
    }
  }
  const totalMatch = text ? /New feedback notes? in the feedback inbox \((\d+) notes?\)/.exec(text) : null;
  const total = Math.max(entries.length, totalMatch ? Number(totalMatch[1]) : 0);
  return { entries, total, portal: !!text && /\(via portal\)/.test(text) };
}

function renderFeedbackWake(entries: FeedbackWakeNote[], total: number, opts: { forCeo: boolean; pausedSupport?: boolean; portal?: boolean }): string {
  const listed = entries.slice(0, FEEDBACK_WAKE_MAX_LISTED);
  const list = listed.map((e) => `${e.id} (via ${e.source})`).join(", ");
  const more = total > listed.length ? `, and ${total - listed.length} more in the inbox` : "";
  // BOS-4261 review: keep the portal mark even when the portal note falls past the listed ids, so the gap still sees it.
  const portalMark = !listed.some((e) => e.source === "portal") && (opts.portal || entries.slice(listed.length).some((e) => e.source === "portal")) ? " (via portal)" : "";
  const header = `New feedback note${total === 1 ? "" : "s"} in the feedback inbox (${total} note${total === 1 ? "" : "s"}): ${list}${more}${portalMark}.`;
  const look = total === 1 && listed.length === 1 ? `Read it with the feedback tool (action note, noteId ${listed[0]!.id});` : `Read each named note with the feedback tool (action note, noteId <id>);`;
  if (opts.forCeo) {
    const why = opts.pausedSupport ? "The company's Support agent is paused, so this came to you." : "The company has no Support agent, so this came to you.";
    return `${header} ${look} read the inbox too, link each request to a feature (create one if none fits) with how much it matters to them, and mark each note processed. Don't build anything yet; just triage. ${why}`;
  }
  return `${header} ${look} read the inbox too, link each request to an existing feature with how much it matters to them (if no feature fits, nudge the product manager, or the CEO if there is none, to create one), mark each note processed, or archive it when it is not feedback (a misfiled agent status note, a test, a duplicate).`;
}

/** The wake note: names the note id and where it came from, never the note's text (it may be from outside). */
export function feedbackNoteWakeText(note: FeedbackWakeNote, opts: { forCeo: boolean; pausedSupport?: boolean }): string {
  return renderFeedbackWake([{ id: note.id, source: note.source }], 1, opts);
}

/** Merges a new feedback-note wake into a waiting one: ids only, capped, with the instructions once. */
export function mergeFeedbackNoteWakeText(existing: string | null, incoming: string, opts: { forCeo: boolean; pausedSupport?: boolean } = { forCeo: false }): string {
  const a = parseFeedbackWakeText(existing);
  const b = parseFeedbackWakeText(incoming);
  const entries = [...a.entries];
  const seen = new Set(entries.map((e) => e.id));
  for (const e of b.entries) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    entries.push(e);
  }
  const alreadyCounted = b.entries.some((e) => a.entries.some((x) => x.id === e.id));
  const total = Math.max(entries.length, a.total + (alreadyCounted ? 0 : b.total));
  return renderFeedbackWake(entries, total, { ...opts, portal: a.portal || b.portal });
}
