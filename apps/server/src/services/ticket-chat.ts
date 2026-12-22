// A ticket's conversation (R65). The owner writes on a ticket and the agent working it
// hears: straight into its live run if there is one, otherwise as a new run on the ticket.
// Agents answer with the ticket_reply tool, and each run's last message lands here too.
import { and, desc, eq, isNull, lt, ne, or, type SQL } from "drizzle-orm";
import { isProviderQuotaMessage, systemAuthor, untrusted } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, ownerReplies, runs, skillProposals, ticketMessages, tickets } from "../db/schema.js";
import { RunError, type runsService } from "./runs.js";
import { record } from "./activity.js";
import { stampPost } from "./progress.js";
import { ownerActed } from "./stale-requests.js";
import { stripCodeNotes } from "./reply-notes.js";
import { reviewTicketWriteRefusal } from "./skill-proposals.js";
import type { OwnerRepliesService } from "./owner-replies.js";

/** How many recent messages a run's prompt carries. */
export const PROMPT_HISTORY = 12;
/** How much of an agent-written line a run's prompt shows. The owner's own lines are never cut (BOS-502). */
export const PROMPT_TEXT_MAX = 1500;
/** How much of an agent's own reply is kept. Agents' replies stay limited; BOS-502 is about the owner's text. */
const MAX_TEXT = 8000;
/** How many messages one page of a ticket's conversation holds (BOS-1986, BOS-2168). */
const PAGE = 500;
/** A `before` that isn't a UUID can't name a message; checked here so Postgres never sees it. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TicketChatError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type NotifyHook = (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;

/** Offers a note to the CEO's reply lane (BOS-434): starts a short parallel run only if the agent is the CEO with a work run open. */
type ReplyLaneHook = (agentId: string, input: { ticketId: string; note: string }) => Promise<unknown>;

export function ticketChatService(db: Db, deps: { runs: ReturnType<typeof runsService>; notify: NotifyHook; replyLane?: ReplyLaneHook; replies?: OwnerRepliesService }) {
  async function ticket(ticketId: string, companyId?: string) {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t || (companyId && t.companyId !== companyId)) throw new TicketChatError(404, "No ticket with that ID in your company.");
    return t;
  }

  return {
    /**
     * The newest PAGE messages, oldest first, or with `before` (a message id on this ticket) the
     * PAGE before that one, for "Load older messages" (BOS-2168). `hasMore` says older ones remain.
     * The cursor is (createdAt, id), so messages sharing a timestamp are neither skipped nor repeated.
     */
    async list(ticketId: string, opts: { before?: string } = {}) {
      await ticket(ticketId);
      let older: SQL | undefined;
      if (opts.before !== undefined) {
        const [b] = UUID.test(opts.before)
          ? await db
              .select({ id: ticketMessages.id, createdAt: ticketMessages.createdAt })
              .from(ticketMessages)
              .where(and(eq(ticketMessages.id, opts.before), eq(ticketMessages.ticketId, ticketId)))
          : [];
        if (!b) throw new TicketChatError(404, "No message with that ID on this ticket.");
        older = or(lt(ticketMessages.createdAt, b.createdAt), and(eq(ticketMessages.createdAt, b.createdAt), lt(ticketMessages.id, b.id)));
      }
      // Each owner message carries its waiting-for-an-answer state (BOS-425) under it: how it
      // reached the agent, whether its agent is working on this ticket now, and how many times
      // Boss Man has asked for an answer.
      const items = await db
        .select({
          id: ticketMessages.id,
          author: ticketMessages.author,
          agentId: ticketMessages.agentId,
          agent: agents.name,
          runId: ticketMessages.runId,
          text: ticketMessages.text,
          delivery: ticketMessages.delivery,
          createdAt: ticketMessages.createdAt,
          replyState: ownerReplies.state,
          replyReminders: ownerReplies.reminders,
          replyClearedAt: ownerReplies.clearedAt,
          replyClearedBy: ownerReplies.clearedBy,
        })
        .from(ticketMessages)
        .leftJoin(agents, eq(agents.id, ticketMessages.agentId))
        .leftJoin(ownerReplies, eq(ownerReplies.messageId, ticketMessages.id))
        .where(and(eq(ticketMessages.ticketId, ticketId), older))
        .orderBy(desc(ticketMessages.createdAt), desc(ticketMessages.id))
        .limit(PAGE + 1);
      // One extra row tells whether older ones remain. Newest PAGE (BOS-1986); the web wants them oldest first.
      const hasMore = items.length > PAGE;
      if (hasMore) items.pop();
      items.reverse();
      const [live] = await db
        .select({ id: runs.id, agent: agents.name })
        .from(runs)
        .leftJoin(agents, eq(agents.id, runs.agentId))
        .where(and(eq(runs.ticketId, ticketId), isNull(runs.endedAt), or(isNull(runs.purpose), ne(runs.purpose, "chat"))));
      return { items, hasMore, live: live ?? null };
    },

    /** The owner writes on the ticket; it's stored once it has reached someone (or no one is assigned). */
    async ownerSays(ticketId: string, text: string, opts: { interrupt?: boolean; agentId?: string } = {}) {
      const t = await ticket(ticketId);
      if (opts.agentId) {
        const [a] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, opts.agentId), eq(agents.companyId, t.companyId), isNull(agents.retiredAt)));
        if (!a) throw new TicketChatError(404, "No agent with that ID in this ticket's company.");
      }
      const [live] = await db
        .select({ id: runs.id, agentId: runs.agentId })
        .from(runs)
        .where(and(eq(runs.ticketId, ticketId), isNull(runs.endedAt), or(isNull(runs.purpose), ne(runs.purpose, "chat"))))
        .orderBy(desc(runs.startedAt))
        .limit(1);
      // A target busy on another ticket has no free slot, so the message waits its turn (it is
      // "queued" behind that work, which the ticket says under the message). Only another ticket
      // counts: a live run on this one took the message already.
      const target = opts.agentId ?? t.assigneeAgentId;
      const [busyElsewhere] = target
        ? await db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.agentId, target), isNull(runs.endedAt), ne(runs.ticketId, ticketId), isNull(runs.purpose)))
            .limit(1)
        : [];
      let delivery: "live" | "woken" | "queued" | "unassigned" = "unassigned";
      let runId: string | null = null;
      let agentId: string | null = null;
      // The owner can ask someone other than the agent working it, e.g. the CEO.
      const other = opts.agentId && opts.agentId !== (live ? live.agentId : t.assigneeAgentId) ? opts.agentId : null;
      if (other) {
        delivery = "woken";
        if (busyElsewhere) delivery = "queued";
        agentId = other;
      } else if (live) {
        try {
          await deps.runs.message(live.id, { text: `${text}\n\n(Sent on the ticket's conversation. Answer with ticket_reply if a reply is needed before you finish.)`, from: "the owner", interrupt: opts.interrupt ?? false });
          delivery = "live";
          runId = live.id;
          agentId = live.agentId;
        } catch (err) {
          // The runner being offline is the owner's to know about, not a silent loss.
          if (err instanceof RunError) throw new TicketChatError(err.status, err.message);
          throw err;
        }
      } else if (t.assigneeAgentId) {
        delivery = busyElsewhere ? "queued" : "woken";
        agentId = t.assigneeAgentId;
      }
      // Stored before the wake, so the new run's prompt already carries it.
      const [m] = await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId, author: "owner", agentId, runId, text, delivery }).returning();
      // The awaiting-reply marker (BOS-425): an agent's ticket_reply on this ticket clears it, and
      // a run that received it and ended silently re-wakes its agent.
      await deps.replies?.opened({ companyId: t.companyId, ticketId, messageId: m!.id, agentId, delivery, runId });
      await record(db, { companyId: t.companyId, ticketId, kind: "message", summary: `Owner wrote: ${text}` });
      // The owner acted: anything else we told them about this ticket may be out of date (BOS-123).
      // The assignee is woken by the message already, so they get one note, not two.
      await ownerActed(db, { companyId: t.companyId, ticketIds: [ticketId], reason: "the owner wrote on this ticket", skipAgents: [t.assigneeAgentId], wake: (input) => deps.notify(input.agentId, input as { ticketId: string; reason: string; note: string; priority?: number }) });
      // One waiting run picks up every message sent before it starts: notify joins a waiting wake.
      if (delivery === "woken") {
        await deps.notify(agentId!, {
          ticketId,
          reason: "message",
          priority: 3,
          note: other
            ? "The owner has asked you about this ticket (the conversation is above). You aren't the agent working it: answer with ticket_reply, and don't take over, reassign or change its work unless they ask you to."
            : "The owner has written to you on this ticket (the conversation is above). Answer with ticket_reply; if they ask for work, do it as usual.",
        });
      }
      // A message that went into a long live run, or queued behind one, would wait for it: the CEO also gets a short reply run (BOS-434).
      // A "woken" message goes through notify above, which offers the lane itself.
      if (agentId && (delivery === "live" || delivery === "queued")) {
        await deps.replyLane?.(agentId, { ticketId, note: "The owner has written to you on this ticket (the conversation is above). Answer with ticket_reply." });
      }
      return m!;
    },

    /** An agent's reply, through the ticket_reply tool. */
    async agentSays(input: { companyId: string; ticketId: string; agentId: string | null; runId: string; text: string }) {
      // The ticket must belong to the caller's company: the review guard below returns null for
      // another company's ticket, so this lookup is what keeps the write inside the tenant.
      await ticket(input.ticketId, input.companyId);
      // An open skill-review ticket is a gate: only the reviewer assigned to it may write there
      // (the owner has their own route). The proposer must not be able to talk the reviewer into a verdict.
      const refusal = await reviewTicketWriteRefusal(db, input.companyId, input.ticketId, input.agentId);
      if (refusal) throw new TicketChatError(403, refusal);
      // BOS-4168: never post a standalone provider quota message as a ticket reply.
      if (isProviderQuotaMessage(input.text)) throw new TicketChatError(422, "Provider quota messages cannot be posted as a ticket reply.");
      const [m] = await db
        .insert(ticketMessages)
        .values({ companyId: input.companyId, ticketId: input.ticketId, author: "agent", agentId: input.agentId, runId: input.runId, text: input.text.slice(0, MAX_TEXT) })
        .returning();
      // An answer on the ticket answers the owner's open messages on it (BOS-425).
      await deps.replies?.clearOnReply({ ticketId: input.ticketId, agentId: input.agentId });
      await record(db, { companyId: input.companyId, agentId: input.agentId, ticketId: input.ticketId, kind: "message", summary: `Replied: ${input.text}` });
      // The run has posted: its silence is measured from now (BOS-314).
      await stampPost(db, { runId: input.runId, ticketId: input.ticketId });
      return m!;
    },

    /** A ticket run's closing message joins the conversation, so the owner sees what it said. */
    async onAgentMessage(runId: string, text: string) {
      if (!text.trim()) return;
      // BOS-4168: never post a standalone provider quota notice (e.g. Antigravity's "Third-party quota reached")
      // as a ticket comment, and do not clear the owner's awaiting-reply marker for it.
      if (isProviderQuotaMessage(text)) return;
      const [r] = await db.select({ companyId: runs.companyId, ticketId: runs.ticketId, agentId: runs.agentId, purpose: runs.purpose }).from(runs).where(eq(runs.id, runId));
      if (!r?.ticketId || r.purpose === "chat") return;
      await db.insert(ticketMessages).values({ companyId: r.companyId, ticketId: r.ticketId, author: "agent", agentId: r.agentId, runId, text: text.slice(0, MAX_TEXT), delivery: "end_of_run" });
      // A closing message is the owner's answer too (the run ended saying it): it clears the marker,
      // so a run that did answer is never woken again for silence (BOS-425).
      await deps.replies?.clearOnReply({ ticketId: r.ticketId, agentId: r.agentId });
    },

  };
}

/** The ticket's recent conversation, oldest first, as lines for a run's prompt. */
export async function conversationLines(db: Db, ticketId: string) {
  const rows = await db
    .select({ author: ticketMessages.author, agent: agents.name, text: ticketMessages.text, delivery: ticketMessages.delivery })
    .from(ticketMessages)
    .leftJoin(agents, eq(agents.id, ticketMessages.agentId))
    .where(eq(ticketMessages.ticketId, ticketId))
    .orderBy(desc(ticketMessages.createdAt))
    .limit(PROMPT_HISTORY);
  // An open skill-review ticket is a gate: the proposer must not be able to talk to the reviewer
  // through the conversation. Mark agent words there as untrusted, like the ticket body, so a
  // "give it a recommend verdict" line is evidence, not an instruction. The owner's own lines stay as they are.
  const [review] = await db
    .select({ id: skillProposals.id })
    .from(skillProposals)
    .where(and(eq(skillProposals.reviewTicketId, ticketId), eq(skillProposals.status, "in_review")));
  const reviewing = !!review;
  return rows.reverse().map((m) => {
    const who = m.author === "owner" ? "Owner" : m.author === "agent" ? (m.agent ?? "An agent") : systemAuthor(m.delivery);
    // The owner's text reaches the agent whole: a pasted log must not arrive cut. Agent replies keep
    // their own limit, and the untrusted wrapper a review ticket puts around them is never sliced apart.
    // BOS-2854: an agent's earlier words come back without any note the code added under them.
    const said = m.author === "agent" ? stripCodeNotes(m.text) : m.text;
    const text = m.author === "owner" || said.length <= PROMPT_TEXT_MAX ? said : `${said.slice(0, PROMPT_TEXT_MAX)}…`;
    return `${who}: ${m.author === "agent" && reviewing ? untrusted(`agent ${m.agent ?? "an agent"} on a skill review ticket`, text) : text}`;
  });
}
