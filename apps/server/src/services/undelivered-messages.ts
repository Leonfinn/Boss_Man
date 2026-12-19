// BOS-4289: when a nudge hits the hourly cap or a wake is dropped by the wake-chain guard,
// its text is never lost silently:
//  1. It is recorded in `activity` (kind UNDELIVERED_MESSAGE_KIND) with the sender, recipient,
//     ticket, drop reason and full text so it appears in the recipient's next wake prompt and in
//     `whats_new` / brief "Changes".
//  2. No new wake is queued for it, so it cannot defeat the chain guard or create a loop.
//  3. A blocked ticket waiting on an undelivered message raises a stuck-work fault card once,
//     auto-clearing when the ticket leaves Blocked or the recipient runs cleanly.
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { ticketRef, untrusted } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import type { DetectedFault } from "./stuck-ledger-detectors.js";

export const UNDELIVERED_MESSAGE_KIND = "undelivered_message";

export type UndeliveredDropKind = "nudge_cap" | "chain_guard";

export type UndeliveredDetail = {
  toAgentId: string;
  toName: string;
  fromAgentId: string | null;
  fromName: string | null;
  dropKind: UndeliveredDropKind;
  dropReason: string;
  reason: string;
  text: string;
  wakeId?: string;
};

/** One fault card per blocked ticket and undelivered message row. */
export const undeliveredQuestionKey = (ticketId: string, activityId: string) =>
  `blocked-undelivered-question:${ticketId}:${activityId}`;

const snippet = (s: string, max = 180) => {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

/**
 * Records a dropped nudge or chain-cut wake in `activity` so the recipient reads it on their next
 * run (in the prompt and in `whats_new` / brief "Changes") without queuing another wake.
 */
export async function recordUndeliveredMessage(
  db: Db,
  input: {
    companyId: string;
    toAgentId: string;
    toName: string;
    fromAgentId: string | null;
    fromName: string | null;
    ticketId: string | null;
    dropKind: UndeliveredDropKind;
    dropReason: string;
    reason: string;
    text: string;
    wakeId?: string;
    at: Date;
  },
): Promise<void> {
  const text = input.text.trim().slice(0, 2000);
  const what = input.dropKind === "nudge_cap" ? `undelivered nudge to ${input.toName}` : `undelivered ${input.reason} wake to ${input.toName}`;
  const summary = `${what} (${input.dropReason})${text ? `: ${snippet(text)}` : ""}`;
  const detail: UndeliveredDetail = {
    toAgentId: input.toAgentId,
    toName: input.toName,
    fromAgentId: input.fromAgentId,
    fromName: input.fromName,
    dropKind: input.dropKind,
    dropReason: input.dropReason,
    reason: input.reason,
    text,
    ...(input.wakeId ? { wakeId: input.wakeId } : {}),
  };
  await record(db, {
    companyId: input.companyId,
    agentId: input.fromAgentId,
    ticketId: input.ticketId,
    kind: UNDELIVERED_MESSAGE_KIND,
    summary,
    detail,
    at: input.at,
  });
}

/**
 * Prompt lines for any undelivered messages addressed to `agentId` since their last brief cursor
 * (`since`), up to `now`. Rides on the agent's next natural wake without starting any extra wake.
 */
export async function undeliveredPromptLines(
  db: Db,
  input: { companyId: string; agentId: string; since: Date | null; now: Date },
): Promise<string[]> {
  const from = input.since ?? new Date(input.now.getTime() - 24 * 3_600_000);
  const rows = await db
    .select({
      at: activity.at,
      detail: activity.detail,
      summary: activity.summary,
      ticketId: activity.ticketId,
      ticketNumber: tickets.number,
      ticketTitle: tickets.title,
      prefix: companies.ticketPrefix,
    })
    .from(activity)
    .leftJoin(tickets, eq(tickets.id, activity.ticketId))
    .leftJoin(companies, eq(companies.id, activity.companyId))
    .where(
      and(
        eq(activity.companyId, input.companyId),
        eq(activity.kind, UNDELIVERED_MESSAGE_KIND),
        gt(activity.at, from),
        lte(activity.at, input.now),
        sql`${activity.detail}->>'toAgentId' = ${input.agentId}`,
      ),
    )
    .orderBy(asc(activity.at))
    .limit(10);
  if (!rows.length) return [];
  const lines = [
    "Messages that did not wake you earlier (held by the hourly nudge cap or wake-chain guard):",
  ];
  for (const r of rows) {
    const d = (r.detail ?? {}) as Partial<UndeliveredDetail>;
    const sender = d.fromName ?? "Boss Man";
    const ref = r.ticketNumber != null ? ticketRef(r.prefix ?? null, r.ticketNumber) : null;
    const about = r.ticketId
      ? ` about ${ref ? `${ref} ` : ""}"${r.ticketTitle ?? r.ticketId}" (${r.ticketId})`
      : "";
    const why = d.dropReason ?? "guard limit";
    const body = (d.text || r.summary).trim();
    lines.push(
      `- From ${sender}${about} (${why}):`,
      untrusted(`agent ${sender}`, body),
    );
  }
  return lines;
}

/**
 * Sweep detector (BOS-4289): raises one stuck-work fault card per blocked ticket whose wait
 * includes an undelivered message that the recipient has not yet read (their `briefSeenAt` is
 * still null or older than the undelivered message). Never raises twice for the same message,
 * and auto-clears when the ticket leaves Blocked or the recipient runs cleanly.
 */
export async function alertUndeliveredQuestions(
  db: Db,
  now: Date,
  fault: (f: DetectedFault) => Promise<unknown>,
): Promise<number> {
  const cutoff = new Date(now.getTime() - 7 * 24 * 3_600_000);
  const rows = await db
    .select({
      activityId: activity.id,
      activityAt: activity.at,
      detail: activity.detail,
      summary: activity.summary,
      ticketId: tickets.id,
      companyId: tickets.companyId,
      number: tickets.number,
      title: tickets.title,
      prefix: companies.ticketPrefix,
    })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(
      and(
        eq(activity.kind, UNDELIVERED_MESSAGE_KIND),
        eq(tickets.systemState, "blocked"),
        eq(companies.paused, false),
        gt(activity.at, cutoff),
        lte(activity.at, now),
      ),
    )
    .orderBy(asc(activity.at))
    .limit(200);
  if (!rows.length) return 0;

  const recipientIds = [
    ...new Set(
      rows
        .map((r) => (r.detail as Partial<UndeliveredDetail> | null)?.toAgentId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const recipients = recipientIds.length
    ? await db
        .select({ id: agents.id, name: agents.name, briefSeenAt: agents.briefSeenAt, retiredAt: agents.retiredAt })
        .from(agents)
        .where(inArray(agents.id, recipientIds))
    : [];
  const recipientById = new Map(recipients.map((a) => [a.id, a]));

  let raised = 0;
  for (const r of rows) {
    const d = (r.detail ?? {}) as Partial<UndeliveredDetail>;
    const toId = d.toAgentId;
    if (!toId) continue;
    const recipient = recipientById.get(toId);
    if (!recipient || recipient.retiredAt) continue;
    // Once the recipient has started a run after this message was recorded, they received it in their brief/prompt.
    if (recipient.briefSeenAt && recipient.briefSeenAt.getTime() >= r.activityAt.getTime()) continue;

    const key = undeliveredQuestionKey(r.ticketId, r.activityId);
    const [seen] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.companyId, r.companyId), sql`${decisions.context}->'fault'->>'key' = ${key}`))
      .limit(1);
    if (seen) continue;

    const ref = ticketRef(r.prefix, r.number) ?? "A ticket";
    const sender = d.fromName ?? "An agent";
    const reason = d.dropReason ?? "a guard limit";
    const text = snippet(d.text || r.summary, 240);
    await fault({
      companyId: r.companyId,
      kind: "blocked-undelivered-question",
      key,
      ticketId: r.ticketId,
      evidence: `${ref} "${r.title}" is Blocked while a message from ${sender} to ${recipient.name} was not delivered (${reason}) and ${recipient.name} has not run since. Message: "${text}"`,
      why: "a blocked ticket is waiting on a question that never reached its recipient",
      about: d.fromAgentId ? [d.fromAgentId] : [],
      clearWhen: [
        { kind: "ticketLeft", ticketId: r.ticketId, state: "blocked" },
        { kind: "agentRanOk", agentId: recipient.id },
      ],
    });
    raised++;
  }
  return raised;
}
