// BOS-4235 (cock-ups review R3, 10 Dec 11:36): the owner pressed "Done" on a go-live setup card, the setting had not taken
// effect, and nothing noticed, because nothing read the answer back. A setup step that names a fact Boss Man can read
// (`[reread runner memory cap removed] Delete the line ...`, see setup-readback-facts.ts) is read again about 15 minutes after
// "Done"; if the reading still shows the old state, the card comes back with what was read. When it stops coming back, or
// the fact can't be read at all, the CEO gets a card instead, so it is never dropped quietly.
//
// The state lives on the answered card's own `context` (no new table, no in-memory list), so a restart loses nothing.
import { reopenedSetupQuestion, shortWhyTitle } from "@boss-man/shared";
import { and, eq, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { safeLoop } from "../background.js";
import type { Db } from "../db/client.js";
import { agents, decisions, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { mergeContext } from "./decision-context.js";
import { HAND_BACK_MINUTES, HAND_BACK_NO_TICKET, HAND_BACK_TICKETED, NO_RECOMMENDATION, OWNER_HAND_BACK, TODO_DONE, TODO_PARTLY, type DecisionContext } from "./decisions.js";
import { allMergeOrder, liveServerRecord, serverHas } from "./go-live-wait.js";
import { setupWhyLines } from "./owner-setup-check.js";
import { READBACK_FACTS, type ReadbackSources } from "./setup-readback-facts.js";

/** How long after "Done" the fact is read: long enough for a restart or a rebuild the step asked for to have finished. */
export const READBACK_AFTER_MS = 15 * 60_000;
/** A fact that could not be read (the launcher is off or too old) is tried again every pass for this long, then given up on. */
export const READBACK_GIVE_UP_MS = 3 * 3_600_000;
/** An answered card is only looked at for a day: older ones were either read or given up on. */
const WINDOW_MS = 24 * 3_600_000;
/** A card that came back this many times stops coming back; the CEO gets one instead. */
export const READBACK_MAX_REOPENS = 3;
const EVERY_MS = 60_000;

type SetupCtx = Extract<DecisionContext, { type: "owner_setup" }>;
type Wake = (w: { agentId: string; ticketId: string | null; reason: string; priority?: number; note: string }) => Promise<unknown>;

export function setupReadbackService(db: Db, deps: { sources: ReadbackSources; now?: () => Date; isLeader?: () => boolean; log?: (m: string) => void; wake?: Wake }) {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});

  /** True when every merge the card is about has been rolled back or switched away from: nothing left to set up. */
  async function rolledBack(companyId: string, ticketIds: string[]) {
    const merges = (await db.select({ commit: tickets.mergeCommit }).from(tickets).where(inArray(tickets.id, ticketIds))).flatMap((t) => (t.commit ? [t.commit] : []));
    if (!merges.length) return false;
    const order = await allMergeOrder(db, companyId);
    const rec = await liveServerRecord(db, companyId);
    return merges.every((m) => serverHas(rec.live, m, order, rec.contains).state === "no");
  }

  /** The read-back gave up: stamps the answered card and gives the CEO a card and a wake, both or neither. */
  async function toCeo(card: typeof decisions.$inferSelect, ctx: SetupCtx, title: string, result: "gave up" | "unreadable", readings: string[], why: string, at: Date) {
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, card.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    const said = `The owner pressed "Done" on the setup for "${title}", but ${why}: ${readings.join("; ")}.`;
    const todo = "Check it, then make a follow-up ticket, or reply to the owner on the ticket saying why none is needed.";
    const since = at.toISOString();
    const raised = await db.transaction(async (tx) => {
      await tx.update(decisions).set({ context: mergeContext({ readback: { at: since, result, reading: readings } }) }).where(eq(decisions.id, card.id));
      if (!ceo) return null;
      const [row] = await tx
        .insert(decisions)
        .values({
          companyId: card.companyId,
          kind: "question",
          question: `${said}\n${todo} Then answer this card. If neither happens within ${HAND_BACK_MINUTES / 60} hours it reaches the owner as an alert.`,
          options: [HAND_BACK_TICKETED, HAND_BACK_NO_TICKET],
          recommendedOption: HAND_BACK_TICKETED,
          recommendedWhy: `the read-back after the owner pressed Done didn't confirm the setup for "${shortWhyTitle(title, 45)}"; a follow-up ticket keeps it tracked`,
          tier: "ceo",
          dedupeKey: `owner-setup-reread-ceo:${card.id}`,
          context: { type: "question", ticketId: ctx.ticketId, triedFirst: "Boss Man read the machine back after the owner pressed Done.", ladder: { rung: "ceo", since, minutes: HAND_BACK_MINUTES, ticketId: ctx.ticketId, about: [] as string[], hops: [{ to: "ceo", at: since, why: "a setup step that didn't take is the CEO's to follow up" }] } } as DecisionContext,
        })
        .onConflictDoNothing()
        .returning({ id: decisions.id });
      return row ?? null;
    });
    await record(db, { companyId: card.companyId, ticketId: ctx.ticketId, kind: "decision_raised", summary: `${said}${raised ? " The CEO was asked to follow it up." : ""}`, at });
    if (raised && ceo) await deps.wake?.({ agentId: ceo.id, ticketId: null, reason: OWNER_HAND_BACK, priority: 3, note: `${said} ${todo} Then answer card ${raised.id} (decisions tool).` });
  }

  /** One pass over the setup cards the owner answered "Done" 15 minutes or more ago and that name a fact to read. */
  async function pass(): Promise<{ read: number; reopened: number; unreadable: number }> {
    const at = now();
    const due = await db
      .select()
      .from(decisions)
      .where(and(
        eq(decisions.status, "answered"),
        eq(decisions.answer, TODO_DONE),
        isNotNull(decisions.answeredAt),
        lte(decisions.answeredAt, new Date(at.getTime() - READBACK_AFTER_MS)),
        gte(decisions.answeredAt, new Date(at.getTime() - WINDOW_MS)),
        sql`${decisions.context}->>'type' = 'owner_setup'`,
        sql`${decisions.context}->'readbacks' is not null`,
        sql`${decisions.context}->'readback' is null`,
      ));
    const out = { read: 0, reopened: 0, unreadable: 0 };
    for (const card of due) {
      const ctx = card.context as SetupCtx;
      const wanted = (ctx.readbacks ?? []).filter((r) => Object.hasOwn(READBACK_FACTS, r.fact));
      if (!wanted.length) continue;
      const stamp = at.toISOString();
      if (await rolledBack(card.companyId, ctx.tickets?.map((x) => x.ticketId) ?? [ctx.ticketId])) {
        await db.update(decisions).set({ context: mergeContext({ readback: { at: stamp, result: "rolled back", reading: [] } }) }).where(eq(decisions.id, card.id));
        continue;
      }
      const readings = await Promise.all(wanted.map(async (r) => ({ ...r, ...(await READBACK_FACTS[r.fact]!.read(deps.sources).catch((e: Error) => ({ took: null as boolean | null, reading: `reading it failed: ${e.message}` }))) })));
      const failed = readings.filter((r) => r.took === false);
      const title = ctx.tickets?.length ? ctx.tickets.map((x) => x.title).join('", "') : "Setup";
      if (failed.length) {
        out.read++;
        const reopens = ctx.reopens ?? 0;
        if (reopens >= READBACK_MAX_REOPENS) {
          await toCeo(card, ctx, title, "gave up", failed.map((r) => r.reading), `after the card came back ${reopens} times Boss Man still reads the old state`, at);
          continue;
        }
        const next = await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(decisions)
            .values({
              companyId: card.companyId,
              kind: "question",
              question: reopenedSetupQuestion({ title, readings: failed, why: setupWhyLines(ctx.tickets ?? [{ title }]), steps: ctx.steps }),
              options: [TODO_DONE, TODO_PARTLY],
              recommendedOption: NO_RECOMMENDATION,
              tier: "owner",
              dedupeKey: `owner-setup-reread:${card.id}`,
              context: { type: "owner_setup", ticketId: ctx.ticketId, tickets: ctx.tickets, steps: ctx.steps, commit: ctx.commit, readbacks: ctx.readbacks, reopenedFrom: card.id, reopens: reopens + 1 } satisfies SetupCtx,
            })
            .onConflictDoNothing()
            .returning({ id: decisions.id });
          await tx.update(decisions).set({ context: mergeContext({ readback: { at: stamp, result: "not taken", reading: failed.map((r) => r.reading), ...(row ? { reopenedAs: row.id } : {}) } }) }).where(eq(decisions.id, card.id));
          // Tickets that pointed at the answered card now point at the one that is open, so a switch-back withdraws the right one.
          if (row) await tx.update(tickets).set({ ownerSetupDecisionId: row.id }).where(eq(tickets.ownerSetupDecisionId, card.id));
          return row ?? null;
        });
        if (next) {
          await record(db, { companyId: card.companyId, ticketId: ctx.ticketId, kind: "decision_raised", summary: `The owner pressed Done on the setup for "${title}", but Boss Man then read: ${failed.map((r) => r.reading).join("; ")}. The card is open again.`, at });
          out.reopened++;
        }
        continue;
      }
      if (readings.some((r) => r.took === true)) {
        out.read++;
        await db.update(decisions).set({ context: mergeContext({ readback: { at: stamp, result: "took", reading: readings.filter((r) => r.took).map((r) => r.reading) } }) }).where(eq(decisions.id, card.id));
        continue;
      }
      // Nothing could be read this time: try again next pass, until the give-up time.
      out.unreadable++;
      if (at.getTime() - (card.answeredAt as Date).getTime() >= READBACK_GIVE_UP_MS) {
        await toCeo(card, ctx, title, "unreadable", readings.map((r) => r.reading), "Boss Man could not read back the setup", at);
      }
    }
    if (out.reopened) log(`setup read-back: reopened ${out.reopened} card(s)`);
    return out;
  }

  /** Runs `pass` every minute on the leader (BOS-4031: through safeLoop, so a failed pass is logged, backed off and never crashes the process). */
  function start(): () => void {
    const loop = safeLoop({
      name: "setup read-back",
      everyMs: EVERY_MS,
      run: async () => {
        if (deps.isLeader && !deps.isLeader()) return;
        await pass();
      },
      onError: (err, name, wait) => log(`${name} pass failed: ${(err as Error)?.message ?? String(err)} (next try in ${Math.round(wait / 1000)} s)`),
    });
    return () => loop.stop();
  }

  return { pass, start };
}
