// BOS-4289: when a nudge hits the hourly cap or a wake is dropped by the wake-chain guard,
// its text is never lost silently:
//  1. It is recorded in `activity` (kind UNDELIVERED_MESSAGE_KIND) with the sender, recipient,
//     ticket, drop reason and full text so it appears in the recipient's next wake prompt and in
//     `whats_new` / brief "Changes".
//  2. No new wake is queued for it, so it cannot defeat the chain guard or create a loop.
//  3. A blocked ticket waiting on an undelivered message raises a stuck-work fault card once,
//     auto-clearing when the ticket leaves Blocked or the recipient runs cleanly.
import { and, asc, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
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
  repeatCount?: number;
};

/** One fault card per blocked ticket and recipient per unread stretch (briefSeenAt). */
export const undeliveredQuestionKey = (ticketId: string, toAgentId: string, briefSeenAt: Date | null) =>
  `blocked-undelivered-question:${ticketId}:${toAgentId}:${briefSeenAt ? briefSeenAt.toISOString() : "never"}`;

const snippet = (s: string, max = 180) => {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

/**
 * Records a dropped nudge or chain-cut wake in `activity` so the recipient reads it on their next
 * run (in the prompt and in `whats_new` / brief "Changes") without queuing another wake.
 *
 * Repeat drops from the same sender to the same recipient on the same ticket within the recipient's
 * current unread stretch (since `briefSeenAt`, or last 24h when null) are coalesced in place so a
 * retrying agent cannot bloat `activity` or crowd out the 10-message prompt window.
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

  const [recipient] = await db
    .select({ briefSeenAt: agents.briefSeenAt })
    .from(agents)
    .where(eq(agents.id, input.toAgentId))
    .limit(1);
  const unreadFrom = recipient?.briefSeenAt ?? new Date(input.at.getTime() - 24 * 3_600_000);

  const [existing] = await db
    .select({ id: activity.id, detail: activity.detail })
    .from(activity)
    .where(
      and(
        eq(activity.companyId, input.companyId),
        eq(activity.kind, UNDELIVERED_MESSAGE_KIND),
        input.fromAgentId ? eq(activity.agentId, input.fromAgentId) : isNull(activity.agentId),
        input.ticketId ? eq(activity.ticketId, input.ticketId) : isNull(activity.ticketId),
        sql`${activity.detail}->>'toAgentId' = ${input.toAgentId}`,
        gt(activity.at, unreadFrom),
      ),
    )
    .orderBy(desc(activity.at))
    .limit(1);

  if (existing) {
    const prev = (existing.detail ?? {}) as Partial<UndeliveredDetail>;
    const repeatCount = (prev.repeatCount ?? 1) + 1;
    const summary = `${what} (${input.dropReason}, ×${repeatCount})${text ? `: ${snippet(text)}` : ""}`;
    const detail: UndeliveredDetail = {
      toAgentId: input.toAgentId,
      toName: input.toName,
      fromAgentId: input.fromAgentId,
      fromName: input.fromName,
      dropKind: input.dropKind,
      dropReason: input.dropReason,
      reason: input.reason,
      text: text || prev.text || "",
      repeatCount,
      ...(input.wakeId ? { wakeId: input.wakeId } : prev.wakeId ? { wakeId: prev.wakeId } : {}),
    };
    await db
      .update(activity)
      .set({ summary, detail, at: input.at })
      .where(eq(activity.id, existing.id));
    return;
  }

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
    repeatCount: 1,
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
    const attempts = d.repeatCount && d.repeatCount > 1 ? `, ${d.repeatCount} attempts` : "";
    const body = (d.text || r.summary).trim();
    lines.push(
      `- From ${sender}${about} (${why}${attempts}):`,
      untrusted(`agent ${sender}`, body),
    );
  }
  return lines;
}

/**
 * Sweep detector (BOS-4289): raises at most one stuck-work fault card per blocked ticket and
 * recipient per unread stretch (`briefSeenAt` is still null or older than the undelivered message).
 * Grouping by `(ticketId, toAgentId)` prevents repeated cap refusals or chain-guard drops from
 * turning into a storm of fault cards and CEO wakes. Auto-clears when the ticket leaves Blocked
 * or the recipient runs cleanly.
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
        eq(activity.companyId, companies.id),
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

  // Group all unread undelivered rows by (ticketId, toAgentId) so each stuck wait produces at most one card.
  type Group = {
    companyId: string;
    ticketId: string;
    number: number | null;
    title: string;
    prefix: string | null;
    recipient: (typeof recipients)[number];
    rows: typeof rows;
  };
  const groups: Record<string, Group> = {};
  for (const r of rows) {
    const d = (r.detail ?? {}) as Partial<UndeliveredDetail>;
    const toId = d.toAgentId;
    if (!toId) continue;
    const recipient = recipientById.get(toId);
    if (!recipient || recipient.retiredAt) continue;
    // Once the recipient has started a run after this message was recorded, they received it in their brief/prompt.
    if (recipient.briefSeenAt && recipient.briefSeenAt.getTime() >= r.activityAt.getTime()) continue;

    const groupKey = `${r.ticketId}:${toId}`;
    const existing = groups[groupKey];
    if (existing) {
      existing.rows.push(r);
    } else {
      groups[groupKey] = {
        companyId: r.companyId,
        ticketId: r.ticketId,
        number: r.number,
        title: r.title,
        prefix: r.prefix,
        recipient,
        rows: [r],
      };
    }
  }

  let raised = 0;
  for (const g of Object.values(groups)) {
    const key = undeliveredQuestionKey(g.ticketId, g.recipient.id, g.recipient.briefSeenAt);
    const [seen] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.companyId, g.companyId), sql`${decisions.context}->'fault'->>'key' = ${key}`))
      .limit(1);
    if (seen) continue;

    const latest = g.rows[g.rows.length - 1]!;
    const latestDetail = (latest.detail ?? {}) as Partial<UndeliveredDetail>;
    const ref = ticketRef(g.prefix, g.number) ?? "A ticket";
    const reason = latestDetail.dropReason ?? "a guard limit";
    const text = snippet(latestDetail.text || latest.summary, 240);

    const senders: string[] = [];
    const aboutSet = new Set<string>();
    let totalAttempts = 0;
    for (const r of g.rows) {
      const d = (r.detail ?? {}) as Partial<UndeliveredDetail>;
      const sender = d.fromName ?? "An agent";
      if (!senders.includes(sender)) senders.push(sender);
      if (d.fromAgentId) aboutSet.add(d.fromAgentId);
      totalAttempts += d.repeatCount ?? 1;
    }

    const evidence =
      totalAttempts <= 1
        ? `${ref} "${g.title}" is Blocked while a message from ${senders[0] ?? "An agent"} to ${g.recipient.name} was not delivered (${reason}) and ${g.recipient.name} has not run since. Message: "${text}"`
        : `${ref} "${g.title}" is Blocked while ${totalAttempts} messages from ${senders.join(", ")} to ${g.recipient.name} were not delivered (latest: ${reason}) and ${g.recipient.name} has not run since. Latest message: "${text}"`;

    await fault({
      companyId: g.companyId,
      kind: "blocked-undelivered-question",
      key,
      ticketId: g.ticketId,
      evidence,
      why: "a blocked ticket is waiting on a question that never reached its recipient",
      about: [...aboutSet],
      clearWhen: [
        { kind: "ticketLeft", ticketId: g.ticketId, state: "blocked" },
        { kind: "agentRanOk", agentId: g.recipient.id },
      ],
    });
    raised++;
  }
  return raised;
}
