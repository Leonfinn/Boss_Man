// BOS-3538: the owner's card for a request from another company, when "Requests from other companies" is set to
// "Straight to me". It stands in for the CEO's wake, so it has to be enough on its own: it says what the other company
// wrote, and its buttons take the step, because the Engagements page only shows engagements and has no buttons.
//
// One open card per engagement and side. A newer step replaces what the card says (the thread keeps every step); a step
// this company takes itself closes it. "Let the CEO handle it", or the owner's own words, wakes the CEO with the
// very note it would have been woken with.
import { and, eq, sql } from "drizzle-orm";
import { linkWords } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, notifications, type engagements } from "../db/schema.js";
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

/** One thing the card says: a step, or a message or later date beside it (`aside`), and what the CEO would be told of it. */
type CardStep = { said: string; ceoNote: string; aside: boolean };

/** Where an engagement stands, as the owner reads it. */
export const STATUS_WORDS: Readonly<Partial<Record<Engagement["status"], string>>> = {
  requested: "asked for, not answered yet",
  countered: "changes proposed, not answered yet",
  accepted: "accepted, not started yet",
  in_progress: "in progress",
  delivered: "delivered, not signed off yet",
};

export type EngagementStepContext = {
  type: "engagement_step";
  /** What the card is about and for which side: one open card each. */
  stepDownKey: string;
  /** Null on the list of idle engagements. */
  engagementId: string | null;
  /** What the CEO would have been told; the CEO gets it when the owner passes the card on. */
  ceoNote: string;
  /** Everything on the card, oldest first, kept so news that arrives before the owner answers pushes nothing off it. */
  steps?: CardStep[];
  /** On the idle list: what it names, so a later look adds to a card the owner hasn't answered yet. */
  idle?: IdleEngagement[];
  ownerOnly: "owner_choice";
  ownerOnlyWhy: string;
};

// A card shows plain text, so no Markdown here.
export const NO_AGENT_CHECKED = "No agent checked this first. Requests from other companies are set to “Straight to me”.";

const REST = "(the rest is on the Engagements page)";
/** The most characters of earlier steps and messages a card repeats. */
const STILL_MAX = 6000;

/**
 * The other company's words, every line marked with "> " so none can pass for a line of Boss Man's. Cut so the card stays
 * readable: the whole text must be on the engagement's page (its terms or its thread), and anything the owner agrees to
 * by pressing a button, above all money, needs a line of its own outside this.
 */
export function theyWrote(text: string, max = 600): string {
  const t = text.trim();
  const quoted = (t.length > max ? `${t.slice(0, max).trimEnd()}…` : t)
    .split(/\r\n|[\n\r\v\f\x85\p{Zl}\p{Zp}]/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
  return t.length > max ? `${quoted}\n${REST}` : quoted;
}

/** An engagement's title in quotation marks, on one line: the other company may have written it. */
export const titled = (title: string) => `“${title.replace(/\s+/g, " ").trim()}”`;

/** What the owner can press, from where the engagement stands now, and the line that says what pressing it does. */
function choices(status: Engagement["status"], side: Side, act: boolean): { options: string[]; recommended: string; ask: string; recommendedWhy: string } {
  if (status === "requested" && side === "provider")
    return { options: [STEP_APPROVE, STEP_REJECT, STEP_CEO], recommended: STEP_CEO, ask: "Approve to start the work on these terms, or reject it. To ask for different terms, press “Write my own answer” instead: the CEO passes it on, and nothing starts yet.", recommendedWhy: "no agent has checked these terms yet; the CEO can review them and reply or negotiate" };
  if (status === "countered" && side === "requester")
    return { options: [STEP_ACCEPT_CHANGES, STEP_WITHDRAW, STEP_CEO], recommended: STEP_CEO, ask: "Accept their changes, or withdraw the request. To answer them instead, press “Write my own answer” and the CEO passes it on.", recommendedWhy: "no agent has checked their changes yet; the CEO can review them and reply" };
  if (status === "delivered" && side === "requester")
    return { options: [STEP_SIGN_OFF, STEP_CEO], recommended: STEP_CEO, ask: "Sign it off if it is what you asked for. If something is missing, press “Write my own answer”, say what, and the CEO asks them for it.", recommendedWhy: "no agent has checked the delivered work yet; the CEO can check it before signing off" };
  if (act) return { options: [STEP_GOT_IT, STEP_CEO], recommended: STEP_CEO, ask: "Press “Got it” if you don't want anything done. Otherwise let the CEO handle it, or press “Write my own answer” to say what you want.", recommendedWhy: "this update leaves a next step to take, and the CEO can handle it for you" };
  return { options: [STEP_GOT_IT, STEP_CEO], recommended: STEP_GOT_IT, ask: "Nothing is needed from you.", recommendedWhy: "the company accepted the work or set it aside; Got it closes this card" };
}

export function engagementCards(db: Db, deps: { release: (ticketId: string) => Promise<unknown>; now: () => Date }) {
  const openWith = (companyId: string, key: string) =>
    db
      .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question, context: decisions.context })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'engagement_step'`, sql`${decisions.context}->>'stepDownKey' = ${key}`));

  async function put(companyId: string, key: string, question: string, about: Pick<EngagementStepContext, "engagementId" | "ceoNote" | "steps" | "idle">, c: { options: string[]; recommended: string; recommendedWhy: string }): Promise<boolean> {
    const context: EngagementStepContext = { type: "engagement_step", stepDownKey: key, ...about, ownerOnly: "owner_choice", ownerOnlyWhy: "you chose to get requests from other companies yourself" };
    const card = { question, options: c.options, recommendedOption: c.recommended, recommendedWhy: c.recommendedWhy, context };
    const [open] = await openWith(companyId, key);
    if (open) {
      const [changed] = await db
        .update(decisions)
        .set(card)
        .where(and(eq(decisions.id, open.id), eq(decisions.status, "open")))
        .returning({ id: decisions.id });
      if (changed) {
        // The card's one notification says what the card says now, and is unread again. It isn't pushed a second time.
        await db.update(notifications).set({ body: linkWords(question), readAt: null, remindedAt: deps.now() }).where(eq(notifications.decisionId, changed.id));
        return true;
      }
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
     * or a later date, which changes nothing about what the open card asks. The newest is on top; the step the buttons
     * answer and every message the owner hasn't answered stay below it. Only a newer step replaces an older one.
     */
    async raise(companyId: string, e: Engagement, step: { said: string; act: boolean; aside?: boolean; ceoNote: string }): Promise<boolean> {
      const side: Side = companyId === e.requesterCompanyId ? "requester" : "provider";
      const key = keyOf(e.id, side);
      const [open] = await openWith(companyId, key);
      const before = ((open?.context as EngagementStepContext | undefined)?.steps ?? []).filter((x) => step.aside || x.aside);
      // The step first, then messages from the newest back, so what a very long card cuts is the oldest message.
      const still = [...before.filter((x) => !x.aside), ...before.filter((x) => x.aside).reverse()].map((x) => x.said).join("\n\n");
      const shown = still.length > STILL_MAX ? `${still.slice(0, STILL_MAX).trimEnd()}…\n${REST}` : still;
      // With an earlier step or message on the card, "nothing is needed" would not be true of it.
      const c = choices(e.status, side, step.act || before.length > 0);
      const question = [step.said, ...(still ? [`Still on this card:\n\n${shown}`] : []), c.ask, NO_AGENT_CHECKED].join("\n\n");
      const steps = [...before, { said: step.said, ceoNote: step.ceoNote, aside: !!step.aside }];
      return put(companyId, key, question, { engagementId: e.id, ceoNote: steps.map((x) => x.ceoNote).join("\n\n"), steps }, c);
    },

    /** One card per company listing the engagements nothing has happened on for days. */
    async raiseIdle(companyId: string, found: IdleEngagement[], ceoNote: (ceoLines: string[]) => string): Promise<boolean> {
      const key = `idle:${companyId}`;
      const [open] = await openWith(companyId, key);
      const earlier = ((open?.context as EngagementStepContext | undefined)?.idle ?? []).filter((x) => !found.some((f) => f.id === x.id));
      const idle = [...earlier, ...found];
      const head = idle.length === 1 ? "Nothing has happened for 3 days or more on this work with another company:" : `Nothing has happened for 3 days or more on these ${idle.length} pieces of work with other companies:`;
      const ask = "Press “Got it” to leave things as they are, or let the CEO take the next step or chase the other company. You won't be told about the same one again for 7 days unless something changes on it.";
      return put(companyId, key, [head, idle.map((x) => x.line).join("\n"), ask, NO_AGENT_CHECKED].join("\n\n"), { engagementId: null, ceoNote: ceoNote(idle.map((x) => x.ceoLine)), idle }, { options: [STEP_GOT_IT, STEP_CEO], recommended: STEP_CEO, recommendedWhy: idle.length === 1 ? "this work has been waiting for at least 3 days, so the CEO can take a next step or ask the other company" : `these pieces of work have been waiting for at least 3 days, so the CEO can take a next step or ask the other companies` });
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
