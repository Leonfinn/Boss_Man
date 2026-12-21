// BOS-3558: a wake that only exists to ask the CEO about a card is worth nothing once the card is answered.
//
// On 4 Dec the CEO was woken 4 times in 5 minutes for permission cards another CEO run had already settled, each time
// ending with "That decision has already been answered". With the CEO busy, one card's wake is queued twice: as a
// "decision" wake and again as a "ceo reply" wake (scheduler.ts replyLane). The run that answered the card left both
// behind. Two things here close it:
//   - dropSettledCardWakes(): when a card is answered, the queued or held CEO wakes whose note names only settled cards go.
//   - settledCardLines(): a wake that is starting anyway (a merged note, a card answered a moment before) says up front
//     which of its cards are settled, by whom and with what answer, so the run never asks for an answer.
// The tick also calls settledCardWake() before it launches one, so a card closed by any other path (withdrawn, closed by
// the system) is covered too. Only the card header "(decision <id>)" counts as naming a card: a note that mentions a card
// in passing is not "for" it.

import { and, eq, inArray, isNull, like, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, decisions, wakes } from "../db/schema.js";
import { record } from "./activity.js";
import { FAULT_REASON, UPDATE_FAULT_REASON } from "./alert-kinds.js";

/**
 * The wake reasons that carry a card to the CEO. Written out (not imported from scheduler.ts, which imports this file):
 * "decision" is the shared card wake, "ceo reply" its reply-lane twin. settled-card-wakes.test.ts checks both names.
 */
export const CARD_WAKE_REASONS = ["decision", "ceo reply"];

/**
 * BOS-4124: the wake reasons of a stuck-work fault card (alert-kinds.ts), sent to its fixer ("(fault <id>)") and to the CEO
 * ("(decision <id>)"). A fault card closes by itself when its cause is gone (alert-clearing.ts), and its wake can sit
 * queued or held (busy fixer, update hold) for hours: on 11 Dec a "fault" wake started a full fixer run 104 minutes after
 * its card was withdrawn.
 */
export const FAULT_WAKE_REASONS: string[] = [FAULT_REASON, UPDATE_FAULT_REASON];

export const SETTLED_CARD_DROP_WHY = "the card it was for was already answered";
export const SETTLED_FAULT_DROP_WHY = "the fault card it was for was already closed";

const CARD_HEADER = /\(decision ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;
const FAULT_HEADER = /\((?:fault|decision) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;

/**
 * The fault cards a fault wake's note names ("(fault <id>)" for a fixer, "(decision <id>)" for the CEO), or null when the
 * note is not provably only about fault cards. A fault note is a few lines about one card, with the card's own text in an
 * <untrusted> block that may hold blank lines; notes of the same agent, ticket and reason are joined with a blank line
 * (scheduler.ts notify). So with the untrusted blocks taken out, every paragraph must open with its header: a paragraph
 * that does not (the owner's message before or after, a command) means the wake carries other work and is left alone.
 * Only headers outside the untrusted blocks count, so card text cannot add or hide a card. A block that never closes is
 * not taken out, its blank lines split it, and the pieces without a header keep the wake.
 */
export function faultCardsOfNote(note: string | null | undefined): string[] | null {
  const outside = (note ?? "").replace(/<untrusted\b[^>]*>[\s\S]*?<\/untrusted>/gi, "[card text]");
  const paragraphs = outside.split(/\n\s*\n/).filter((p) => p.trim());
  if (!paragraphs.length) return null;
  const ids = new Set<string>(); // not state: local to one call, gone when it returns
  for (const p of paragraphs) {
    if (!new RegExp(FAULT_HEADER.source, "i").test(p.trim().split("\n")[0]!)) return null;
    for (const m of p.matchAll(FAULT_HEADER)) ids.add(m[1]!.toLowerCase());
  }
  return [...ids];
}

/**
 * BOS-4184: a fault wake's note as paragraphs, each with the fault cards it opens with. The card's own <untrusted> text may
 * hold blank lines, so each block is set aside before the split and put back after it; a header inside card text never
 * counts. `ids` is empty for a paragraph that does not open with a fault header (the owner's words, a command): such a
 * paragraph is never taken out. A block that never closes is not set aside, so its pieces have no header and stay.
 */
function faultParagraphs(note: string | null | undefined): { text: string; ids: string[] }[] {
  const blocks: string[] = [];
  const masked = (note ?? "").replace(/<untrusted\b[^>]*>[\s\S]*?<\/untrusted>/gi, (b) => `\u0000${blocks.push(b) - 1}\u0000`);
  return masked
    .split(/\n\s*\n/)
    .filter((p) => p.trim())
    .map((p) => ({
      text: p.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => blocks[Number(i)]!),
      ids: new RegExp(FAULT_HEADER.source, "i").test(p.trim().split("\n")[0]!) ? [...new Set([...p.matchAll(FAULT_HEADER)].map((m) => m[1]!.toLowerCase()))] : [],
    }));
}

/** The activity line for a dropped card wake: a card wake is the CEO's, a fault wake is its fixer's or the CEO's. */
export const droppedCardWakeSummary = (reason: string, why: string): string => `Dropped a "${reason}" wake${FAULT_WAKE_REASONS.includes(reason) ? "" : " for the CEO"}: ${why}`;

/**
 * The cards a wake note is for: the ids in its "(decision <id>)" headers, but only when every paragraph names one. A note
 * with a paragraph that names no card (a joined message about something else, or a command with a blank line in it) is
 * not provably only about cards, so it returns null and the wake is left alone.
 */
export function cardsOnlyNote(note: string | null | undefined): string[] | null {
  const paragraphs = (note ?? "").split(/\n\s*\n/).filter((p) => p.trim());
  if (!paragraphs.length) return null;
  const ids = new Set<string>(); // shortcut: local to one call, gone when it returns, so nothing to lose on restart
  for (const p of paragraphs) {
    const found = [...p.matchAll(CARD_HEADER)].map((m) => m[1]!.toLowerCase());
    if (!found.length) return null;
    for (const id of found) ids.add(id);
  }
  return [...ids];
}

/** Every card a wake note names by its header, whatever else the note says. */
export const cardsNamedBy = (note: string | null | undefined): string[] => [...new Set([...(note ?? "").matchAll(CARD_HEADER)].map((m) => m[1]!.toLowerCase()))];

export type SettledCard = { id: string; question: string; answer: string | null; by: string };

type CardRow = { id: string; question: string; status: "open" | "answered" | "withdrawn"; answer: string | null; context: unknown };

/** Who settled a closed card, in words: the CEO run that did it, the judge, an identical earlier request, or the owner. */
export function settledByOf(c: { status: string; context: unknown }): string {
  if (c.status === "withdrawn") return "withdrawn by the one who raised it";
  const ctx = (c.context ?? {}) as { settled?: { name?: string | null }; settledByRepeat?: unknown };
  return ctx.settled?.name ?? (ctx.settledByRepeat ? "an earlier identical request" : "the owner");
}

async function settledCards(db: Db, companyId: string, ids: string[]): Promise<{ settled: SettledCard[]; open: number }> {
  const rows: CardRow[] = ids.length
    ? await db.select({ id: decisions.id, question: decisions.question, status: decisions.status, answer: decisions.answer, context: decisions.context }).from(decisions).where(and(eq(decisions.companyId, companyId), inArray(decisions.id, ids)))
    : [];
  const settled = rows.filter((r) => r.status !== "open").map((r) => ({ id: r.id, question: r.question.split("\n")[0]!.slice(0, 200), answer: r.answer, by: settledByOf(r) }));
  // A card the note names that is not in the table at all counts as still open: nothing proves it is settled.
  return { settled, open: ids.length - settled.length };
}

/**
 * Why this waiting wake is no longer worth starting, or null: it is a CEO card wake whose note is only about cards, and
 * every one of them is settled. A wake that has already started (runId) is never judged here.
 */
export async function settledCardWake(db: Db, w: { companyId: string; agentId: string; reason: string; note: string | null; runId: string | null }): Promise<string | null> {
  if (w.runId) return null;
  // BOS-4124: a fault wake belongs to whoever it was sent to (the fixer or the CEO), so the CEO check below does not apply.
  if (FAULT_WAKE_REASONS.includes(w.reason)) {
    const faults = faultCardsOfNote(w.note);
    if (!faults) return null;
    const { open } = await settledCards(db, w.companyId, faults);
    return open === 0 ? SETTLED_FAULT_DROP_WHY : null;
  }
  if (!CARD_WAKE_REASONS.includes(w.reason)) return null;
  const ids = cardsOnlyNote(w.note);
  if (!ids) return null;
  const [who] = await db.select({ role: agents.role }).from(agents).where(eq(agents.id, w.agentId));
  if (who?.role !== "ceo") return null;
  const { open } = await settledCards(db, w.companyId, ids);
  return open === 0 ? SETTLED_CARD_DROP_WHY : null;
}

/**
 * What a starting card wake tells its run about cards that are already settled (BOS-3558), so the run is never asked for an
 * answer: one line per settled card, "Already settled (decision <id>) by <who>: <answer>", and the note with each paragraph
 * that asks about a settled card taken out. Other paragraphs (other work, or a card still open) stay as they were.
 */
export async function settledCardView(db: Db, w: { companyId: string; reason: string; note: string | null }): Promise<{ lines: string[]; note: string | null }> {
  const same = { lines: [], note: w.note };
  // BOS-4184: a joined fault wake that starts because one fault is still open must not carry the closed faults' paragraphs.
  if (FAULT_WAKE_REASONS.includes(w.reason)) {
    const paras = faultParagraphs(w.note);
    const named = [...new Set(paras.flatMap((p) => p.ids))];
    if (!named.length) return same;
    const { settled } = await settledCards(db, w.companyId, named);
    if (!settled.length) return same;
    const done = new Set(settled.map((c) => c.id));
    const kept = paras.filter((p) => !(p.ids.length && p.ids.every((id) => done.has(id))));
    if (kept.length === paras.length) return same;
    return {
      lines: settled.map((c) => `Already closed (fault ${c.id}): ${c.answer ?? "its cause is gone"}. Do not work on it; read it with the decisions tool only if you need to.`),
      note: kept.length ? kept.map((p) => p.text).join("\n\n") : null,
    };
  }
  if (!CARD_WAKE_REASONS.includes(w.reason)) return same;
  const ids = cardsNamedBy(w.note);
  if (!ids.length) return same;
  const { settled } = await settledCards(db, w.companyId, ids);
  if (!settled.length) return same;
  const done = new Set(settled.map((c) => c.id));
  // A paragraph is taken out only when every card it names is settled; one that names a card still open stays whole.
  const kept = (w.note ?? "").split(/\n\s*\n/).filter((p) => {
    const named = cardsNamedBy(p);
    return !(named.length && named.every((id) => done.has(id)));
  });
  return {
    lines: settled.map((c) => `Already settled (decision ${c.id}) by ${c.by}: ${c.answer ?? "closed without an answer"}. Do not answer it again; read it with the decisions tool only if you need to.`),
    note: kept.length ? kept.join("\n\n") : null,
  };
}

/**
 * Drops the queued or held card wakes that were only for this card, now that it is answered or withdrawn: the CEO's card
 * wakes, and (BOS-4124) the fixer's and the CEO's fault wakes. Returns how many it dropped. A wake with another card still
 * open, or with anything in its note that is not a card, is kept.
 */
export async function dropSettledCardWakes(db: Db, companyId: string, cardId: string, now: () => Date = () => new Date()): Promise<number> {
  const id = cardId.toLowerCase();
  const waiting = await db
    .select()
    .from(wakes)
    .where(
      and(
        eq(wakes.companyId, companyId),
        inArray(wakes.reason, [...CARD_WAKE_REASONS, ...FAULT_WAKE_REASONS]),
        inArray(wakes.status, ["queued", "deferred"]),
        isNull(wakes.runId),
        or(like(wakes.note, `%(decision ${id})%`), like(wakes.note, `%(fault ${id})%`)),
      ),
    );
  let dropped = 0;
  for (const w of waiting) {
    const why = await settledCardWake(db, w);
    if (!why) continue;
    const gone = await db
      .update(wakes)
      .set({ status: "dropped", statusReason: why })
      .where(and(eq(wakes.id, w.id), inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId)))
      .returning({ id: wakes.id });
    if (!gone.length) continue;
    dropped++;
    await record(db, { companyId, agentId: w.agentId, ticketId: w.ticketId, kind: "wake_dropped", summary: droppedCardWakeSummary(w.reason, why), at: now() });
  }
  return dropped;
}
