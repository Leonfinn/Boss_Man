// BOS-3538: the owner's card for a request from another company, when "Requests from other companies" is set to
// "Straight to me". It stands in for the CEO's wake, so it has to be enough on its own: it says what the other company
// wrote, and its buttons take the step, because the Engagements page only shows engagements and has no buttons.
//
// One open card per engagement and side. A newer step replaces what the card says (the thread keeps every step); a step
// this company takes itself closes it. "Let the CEO handle it", or the owner's own words, wakes the CEO with the
// very note it would have been woken with.
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions, type engagements } from "../db/schema.js";
import { closeCardBySystem } from "./card-validity.js";

type Engagement = typeof engagements.$inferSelect;
type Side = "requester" | "provider";

export const STEP_APPROVE = "Approve";
export const STEP_REJECT = "Reject";
export const STEP_ACCEPT_CHANGES = "Accept their changes";
export const STEP_WITHDRAW = "Withdraw the request";
export const STEP_SIGN_OFF = "Sign off";
export const STEP_CEO = "Let the CEO handle it";
export const STEP_GOT_IT = "Got it";

/** One idle engagement: the owner's line and the CEO's. */
export type IdleEngagement = { id: string; line: string; ceoLine: string };

export type EngagementStepContext = {
  type: "engagement_step";
  /** What the card is about and for which side: one open card each. */
  stepDownKey: string;
  /** Null on the list of idle engagements. */
  engagementId: string | null;
  /** What the CEO would have been told; the CEO gets it when the owner passes the card on. */
  ceoNote: string;
  /** The step the buttons answer, kept so a message that arrives before the owner answers doesn't push it off the card. */
  stepSaid?: string;
  /** On the idle list: what it names, so a later look adds to a card the owner hasn't answered yet. */
  idle?: IdleEngagement[];
  ownerOnly: "owner_choice";
  ownerOnlyWhy: string;
};

export const NO_AGENT_CHECKED = "**No agent checked this first.** Requests from other companies are set to “Straight to me”.";

/** The other company's words, cut so the card stays readable; the whole text is in the engagement's thread. */
export function theyWrote(text: string, max = 600): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}… (the rest is on the Engagements page)` : t;
}

/** What the owner can press, from where the engagement stands now, and the line that says what pressing it does. */
function choices(status: Engagement["status"], side: Side, act: boolean): { options: string[]; recommended: string; ask: string } {
  if (status === "requested" && side === "provider")
    return { options: [STEP_APPROVE, STEP_REJECT, STEP_CEO], recommended: STEP_CEO, ask: "Approve to start the work, or reject it. To change the terms, write what you want here and the CEO passes it on." };
  if (status === "countered" && side === "requester")
    return { options: [STEP_ACCEPT_CHANGES, STEP_WITHDRAW, STEP_CEO], recommended: STEP_CEO, ask: "Accept their changes or withdraw the request. To answer them, write it here and the CEO passes it on." };
  if (status === "delivered" && side === "requester")
    return { options: [STEP_SIGN_OFF, STEP_CEO], recommended: STEP_CEO, ask: "Sign it off if it is what you asked for. To ask for changes, write what is missing here and the CEO passes it on." };
  if (act) return { options: [STEP_GOT_IT, STEP_CEO], recommended: STEP_CEO, ask: "Press “Got it” to leave it there. To have something done about it, let the CEO handle it, or write what you want here and the CEO passes it on." };
  return { options: [STEP_GOT_IT, STEP_CEO], recommended: STEP_GOT_IT, ask: "Nothing is needed from you." };
}

export function engagementCards(db: Db, deps: { release: (ticketId: string) => Promise<unknown>; now: () => Date }) {
  const openWith = (companyId: string, key: string) =>
    db
      .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question, context: decisions.context })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'engagement_step'`, sql`${decisions.context}->>'stepDownKey' = ${key}`));

  async function put(companyId: string, key: string, question: string, about: Pick<EngagementStepContext, "engagementId" | "ceoNote" | "stepSaid" | "idle">, c: { options: string[]; recommended: string }): Promise<boolean> {
    const context: EngagementStepContext = { type: "engagement_step", stepDownKey: key, ...about, ownerOnly: "owner_choice", ownerOnlyWhy: "you chose to get requests from other companies yourself" };
    const card = { question, options: c.options, recommendedOption: c.recommended, context };
    const [open] = await openWith(companyId, key);
    if (open) {
      const [changed] = await db
        .update(decisions)
        .set(card)
        .where(and(eq(decisions.id, open.id), eq(decisions.status, "open")))
        .returning({ id: decisions.id });
      if (changed) return true;
    }
    const [row] = await db
      .insert(decisions)
      .values({ companyId, kind: "question", ...card, tier: "owner", createdAt: deps.now() })
      .returning({ id: decisions.id });
    return !!row;
  }

  const keyOf = (engagementId: string, side: Side) => `${engagementId}:${side}`;

  return {
    /**
     * The card for one step on an engagement. `act`: the step leaves something for this company to do. `aside`: a message
     * or a later date, which changes nothing about what the open card asks, so that stays on it below the news.
     */
    async raise(companyId: string, e: Engagement, step: { said: string; act: boolean; aside?: boolean; ceoNote: string }): Promise<boolean> {
      const side: Side = companyId === e.requesterCompanyId ? "requester" : "provider";
      const key = keyOf(e.id, side);
      const c = choices(e.status, side, step.act);
      const [open] = await openWith(companyId, key);
      const before = step.aside ? (open?.context as EngagementStepContext | undefined)?.stepSaid : undefined;
      const question = [step.said, ...(before ? [`**Still on this card:**\n\n${before}`] : []), c.ask, NO_AGENT_CHECKED].join("\n\n");
      const stepSaid = step.aside ? before : step.said;
      return put(companyId, key, question, { engagementId: e.id, ceoNote: step.ceoNote, ...(stepSaid ? { stepSaid } : {}) }, c);
    },

    /** One card per company listing the engagements nothing has happened on for days. */
    async raiseIdle(companyId: string, found: IdleEngagement[], ceoNote: (ceoLines: string[]) => string): Promise<boolean> {
      const key = `idle:${companyId}`;
      const [open] = await openWith(companyId, key);
      const earlier = ((open?.context as EngagementStepContext | undefined)?.idle ?? []).filter((x) => !found.some((f) => f.id === x.id));
      const idle = [...earlier, ...found];
      const head = idle.length === 1 ? "Nothing has happened on this engagement for days:" : `Nothing has happened on these ${idle.length} engagements for days:`;
      const ask = "Press “Got it” to leave things as they are, or let the CEO chase the other company. You won't be told about the same one again for 7 days unless it moves.";
      return put(companyId, key, [head, idle.map((x) => x.line).join("\n"), ask, NO_AGENT_CHECKED].join("\n\n"), { engagementId: null, ceoNote: ceoNote(idle.map((x) => x.ceoLine)), idle }, { options: [STEP_GOT_IT, STEP_CEO], recommended: STEP_CEO });
    },

    /** The engagements this company's owner already has an open card about. */
    async onCards(companyId: string): Promise<string[]> {
      const rows = await db
        .select({ id: sql<string | null>`${decisions.context}->>'engagementId'` })
        .from(decisions)
        .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'engagement_step'`));
      return rows.flatMap((r) => (r.id ? [r.id] : []));
    },

    /** Closes this company's open card on an engagement: it took a step itself, or the CEO was told of a newer one. */
    async close(companyId: string, e: Engagement, why: string) {
      const side: Side = companyId === e.requesterCompanyId ? "requester" : "provider";
      for (const d of await openWith(companyId, keyOf(e.id, side))) await closeCardBySystem(db, d, why, { release: deps.release, now: deps.now });
    },
  };
}
