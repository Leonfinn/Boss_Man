// BOS-4235 (cock-ups review R3, 10 Dec 11:36): the owner pressed "Done" on a go-live setup card, the setting had not taken
// effect, and nothing noticed, because nothing read the answer back. A setup step that names a fact Boss Man can read
// (`[reread runner memory cap removed] Delete the line ...`, see setup-readback-facts.ts) is read again about 15 minutes after
// "Done"; if the reading still shows the old state, the card comes back with what was read.
//
// The state lives on the answered card's own `context` (no new table, no in-memory list), so a restart loses nothing.
import { and, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { safeLoop } from "../background.js";
import type { Db } from "../db/client.js";
import { decisions, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { mergeContext } from "./decision-context.js";
import { TODO_DONE, TODO_PARTLY, type DecisionContext } from "./decisions.js";
import { READBACK_FACTS, type ReadbackSources } from "./setup-readback-facts.js";

/** How long after "Done" the fact is read: long enough for a restart or a rebuild the step asked for to have finished. */
export const READBACK_AFTER_MS = 15 * 60_000;
/** A fact that could not be read (the launcher is off or too old) is tried again every pass for this long, then given up on. */
export const READBACK_GIVE_UP_MS = 3 * 3_600_000;
/** An answered card is only looked at for a day: older ones were either read or given up on. */
const WINDOW_MS = 24 * 3_600_000;
/** A card that came back this many times stops coming back; the ticket's activity says so instead. */
export const READBACK_MAX_REOPENS = 3;
const EVERY_MS = 60_000;

type SetupCtx = Extract<DecisionContext, { type: "owner_setup" }>;

/** The question of the card that comes back: what was pressed, what was read, and the steps again. */
export function reopenedQuestion(title: string, readings: { step: number; reading: string }[], steps: readonly string[]): string {
  const read = readings.map((r) => `- Step ${r.step}: ${r.reading}.`).join("\n");
  return `"${title}": you pressed "Done" about 15 minutes ago, but Boss Man read the machine back and the change has not taken effect.\n\nWhat Boss Man read:\n${read}\n\nThe steps again:\n\n${steps.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n\nWhen the steps are done, press "Done" again: Boss Man reads it back once more.`;
}

export function setupReadbackService(db: Db, deps: { sources: ReadbackSources; now?: () => Date; isLeader?: () => boolean; log?: (m: string) => void }) {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});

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
      const readings = await Promise.all(wanted.map(async (r) => ({ ...r, ...(await READBACK_FACTS[r.fact]!.read(deps.sources).catch((e: Error) => ({ took: null as boolean | null, reading: `reading it failed: ${e.message}` }))) })));
      const failed = readings.filter((r) => r.took === false);
      const stamp = at.toISOString();
      const title = ctx.tickets?.length ? ctx.tickets.map((x) => x.title).join('", "') : "Setup";
      if (failed.length) {
        out.read++;
        const reopens = ctx.reopens ?? 0;
        if (reopens >= READBACK_MAX_REOPENS) {
          await db.update(decisions).set({ context: mergeContext({ readback: { at: stamp, result: "gave up", reading: failed.map((r) => r.reading) } }) }).where(eq(decisions.id, card.id));
          await record(db, { companyId: card.companyId, ticketId: ctx.ticketId, kind: "decision_raised", summary: `The setup card for "${title}" came back ${reopens} times and Boss Man still reads the old state (${failed.map((r) => r.reading).join("; ")}), so it is not raised again.`, at });
          continue;
        }
        const [next] = await db
          .insert(decisions)
          .values({
            companyId: card.companyId,
            kind: "question",
            question: reopenedQuestion(title, failed, ctx.steps),
            options: [TODO_DONE, TODO_PARTLY],
            recommendedOption: TODO_DONE,
            tier: "owner",
            dedupeKey: `owner-setup-reread:${card.id}`,
            context: { type: "owner_setup", ticketId: ctx.ticketId, tickets: ctx.tickets, steps: ctx.steps, commit: ctx.commit, readbacks: ctx.readbacks, reopenedFrom: card.id, reopens: reopens + 1 } satisfies SetupCtx,
          })
          .onConflictDoNothing()
          .returning({ id: decisions.id });
        await db.update(decisions).set({ context: mergeContext({ readback: { at: stamp, result: "not taken", reading: failed.map((r) => r.reading), ...(next ? { reopenedAs: next.id } : {}) } }) }).where(eq(decisions.id, card.id));
        if (next) {
          // Tickets that pointed at the answered card now point at the one that is open, so a switch-back withdraws the right one.
          await db.update(tickets).set({ ownerSetupDecisionId: next.id }).where(eq(tickets.ownerSetupDecisionId, card.id));
          await record(db, { companyId: card.companyId, ticketId: ctx.ticketId, kind: "decision_raised", summary: `The owner pressed Done on the setup for "${title}", but 15 minutes later Boss Man read: ${failed.map((r) => r.reading).join("; ")}. The card is open again.`, at });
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
        await db.update(decisions).set({ context: mergeContext({ readback: { at: stamp, result: "unreadable", reading: readings.map((r) => r.reading) } }) }).where(eq(decisions.id, card.id));
        await record(db, { companyId: card.companyId, ticketId: ctx.ticketId, kind: "decision_answered", summary: `Boss Man could not read back the setup the owner marked Done (${readings.map((r) => r.reading).join("; ")}), so it was taken as applied.`, at });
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
