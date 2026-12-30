// BOS-4289: when a nudge hits the hourly cap or a wake is dropped by the wake-chain guard,
// its text is never lost silently:
//  1. It is recorded in `activity` (kind UNDELIVERED_MESSAGE_KIND) with the sender, recipient,
//     ticket, drop reason and full text so it appears in the recipient's next wake prompt and in
//     `whats_new` / brief "Changes".
//  2. No new wake is queued for it, so it cannot defeat the chain guard or create a loop.
//  3. A blocked ticket waiting on an undelivered message raises a stuck-work fault card once,
//     auto-clearing when the ticket leaves Blocked or the recipient runs cleanly.
import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import { ticketRef, untrusted } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import type { DetectedFault } from "./stuck-ledger-detectors.js";

export const UNDELIVERED_MESSAGE_KIND = "undelivered_message";

/** `passed_on` (BOS-3538) is not a drop: the owner chose that a message with no ticket waits for the agent's next run. */
export type UndeliveredDropKind = "nudge_cap" | "chain_guard" | "passed_on";

/** Distinct texts kept per sender/recipient/ticket unread stretch; anything beyond is counted and reported. */
export const MAX_UNDELIVERED_DISTINCT = 10;

/** The most of one message kept here. */
export const MAX_UNDELIVERED_CHARS = 2000;

export type UndeliveredEntry = {
  text: string;
  dropKind: UndeliveredDropKind;
  dropReason: string;
  reason: string;
  wakeId?: string;
  repeatCount: number;
};

export type UndeliveredDetail = {
  toAgentId: string;
  toName: string;
  fromAgentId: string | null;
  fromName: string | null;
  /** Set when the sender belongs to another company: no agent id or name crosses the company boundary. */
  fromCompanyName?: string | null;
  dropKind: UndeliveredDropKind;
  dropReason: string;
  reason: string;
  text: string;
  wakeId?: string;
  repeatCount?: number;
  entries?: UndeliveredEntry[];
  omittedCount?: number;
  /** BOS-3538: when the first message here was passed on; it wakes the agent if it is still unread after PASSED_ON_MAX_MS. */
  passedOnSince?: string;
  /** BOS-3538: when the agent was last woken for messages that had waited that long. */
  wokenAt?: string;
};

/** How long a passed-on message may wait unread before Boss Man wakes the agent for it (BOS-3538). */
export const PASSED_ON_MAX_MS = 24 * 3_600_000;

const normalizeText = (s: string) => s.replace(/\s+/g, " ").trim();

const entriesOf = (d: Partial<UndeliveredDetail>): UndeliveredEntry[] => {
  if (Array.isArray(d.entries) && d.entries.length) return d.entries;
  if (!d.text && !d.dropKind) return [];
  return [
    {
      text: d.text ?? "",
      dropKind: (d.dropKind ?? "nudge_cap") as UndeliveredDropKind,
      dropReason: d.dropReason ?? "guard limit",
      reason: d.reason ?? "nudge",
      ...(d.wakeId ? { wakeId: d.wakeId } : {}),
      repeatCount: d.repeatCount ?? 1,
    },
  ];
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
 * Drops from the same sender to the same recipient on the same ticket within the recipient's current
 * unread stretch (since `briefSeenAt`, or all history when the recipient has never run) are grouped in one row. Identical
 * normalised texts fold into one entry with a repeat count; distinct texts are kept in a bounded
 * list (MAX_UNDELIVERED_DISTINCT), with any beyond it counted as left out. Returns false when the
 * message was not kept because the bound was reached, so the sender can be told. A `passed_on` message
 * that finds the list full, or is too long to keep whole, is not counted as left out: its caller wakes the agent with it.
 */
export async function recordUndeliveredMessage(
  db: Db,
  input: {
    companyId: string;
    toAgentId: string;
    toName: string;
    fromAgentId: string | null;
    fromName: string | null;
    fromCompanyName?: string | null;
    ticketId: string | null;
    dropKind: UndeliveredDropKind;
    dropReason: string;
    reason: string;
    text: string;
    wakeId?: string;
    at: Date;
  },
): Promise<boolean> {
  const passedOn = input.dropKind === "passed_on";
  const whole = input.text.trim();
  // A passed-on message has no other copy, so one too long to keep whole is not kept at all: the caller wakes the agent.
  if (passedOn && whole.length > MAX_UNDELIVERED_CHARS) return false;
  const text = whole.slice(0, MAX_UNDELIVERED_CHARS);
  const normText = normalizeText(text);
  const fromCompanyName = input.fromCompanyName ?? null;
  const what = passedOn
    ? `message for ${input.toName}, kept for their next run`
    : input.dropKind === "nudge_cap"
      ? `undelivered nudge${fromCompanyName ? ` from ${fromCompanyName}` : ""} to ${input.toName}`
      : `undelivered ${input.reason} wake${fromCompanyName ? ` from ${fromCompanyName}` : ""} to ${input.toName}`;

  // Serialise concurrent drops for this recipient: lock the recipient's agent row in the same
  // transaction as the read and write, so a second drop waits and sees the first one's entries.
  return db.transaction(async (tx) => {
    const [recipient] = await tx
      .select({ briefSeenAt: agents.briefSeenAt })
      .from(agents)
      .where(eq(agents.id, input.toAgentId))
      .limit(1)
      .for("update");
    const unreadFrom = recipient?.briefSeenAt ?? null;

    const [existing] = await tx
      .select({ id: activity.id, detail: activity.detail })
      .from(activity)
      .where(
        and(
          eq(activity.companyId, input.companyId),
          eq(activity.kind, UNDELIVERED_MESSAGE_KIND),
          input.fromAgentId
            ? eq(activity.agentId, input.fromAgentId)
            : and(isNull(activity.agentId), sql`${activity.detail}->>'fromCompanyName' is not distinct from ${fromCompanyName}`),
          input.ticketId ? eq(activity.ticketId, input.ticketId) : isNull(activity.ticketId),
          sql`${activity.detail}->>'toAgentId' = ${input.toAgentId}`,
          unreadFrom ? gt(activity.at, unreadFrom) : undefined,
        ),
      )
      .orderBy(desc(activity.at))
      .limit(1);

    const base = {
      toAgentId: input.toAgentId,
      toName: input.toName,
      fromAgentId: input.fromAgentId,
      fromName: input.fromName,
      ...(fromCompanyName ? { fromCompanyName } : {}),
    };

    if (existing) {
      const prev = (existing.detail ?? {}) as Partial<UndeliveredDetail>;
      const entries = entriesOf(prev).map((e) => ({ ...e }));
      let omittedCount = prev.omittedCount ?? 0;
      let kept = true;
      const same = entries.find((e) => normalizeText(e.text) === normText);
      if (same) {
        same.repeatCount += 1;
        same.dropKind = input.dropKind;
        same.dropReason = input.dropReason;
        same.reason = input.reason;
        if (input.wakeId) same.wakeId = input.wakeId;
      } else if (entries.length < MAX_UNDELIVERED_DISTINCT) {
        entries.push({
          text,
          dropKind: input.dropKind,
          dropReason: input.dropReason,
          reason: input.reason,
          ...(input.wakeId ? { wakeId: input.wakeId } : {}),
          repeatCount: 1,
        });
      } else if (passedOn) {
        return false;
      } else {
        omittedCount += 1;
        kept = false;
      }
      const passedOnSince = prev.passedOnSince ?? (passedOn ? input.at.toISOString() : undefined);
      const repeatCount = entries.reduce((n, e) => n + e.repeatCount, 0) || 1;
      const latestEntry = same ?? entries[entries.length - 1];
      const detail: UndeliveredDetail = {
        ...base,
        dropKind: kept ? input.dropKind : (prev.dropKind ?? latestEntry?.dropKind ?? input.dropKind),
        dropReason: kept ? input.dropReason : (prev.dropReason ?? latestEntry?.dropReason ?? input.dropReason),
        reason: kept ? input.reason : (prev.reason ?? latestEntry?.reason ?? input.reason),
        text: kept ? text : (prev.text ?? latestEntry?.text ?? ""),
        repeatCount,
        entries,
        ...(omittedCount ? { omittedCount } : {}),
        ...(passedOnSince ? { passedOnSince } : {}),
        ...(prev.wokenAt ? { wokenAt: prev.wokenAt } : {}),
        ...(kept
          ? input.wakeId
            ? { wakeId: input.wakeId }
            : prev.wakeId
              ? { wakeId: prev.wakeId }
              : {}
          : prev.wakeId
            ? { wakeId: prev.wakeId }
            : {}),
      };
      const summary = summaryOf(what, detail);
      await tx.update(activity).set({ summary, detail, at: input.at }).where(eq(activity.id, existing.id));
      return kept;
    }

    const entries: UndeliveredEntry[] = [
      {
        text,
        dropKind: input.dropKind,
        dropReason: input.dropReason,
        reason: input.reason,
        ...(input.wakeId ? { wakeId: input.wakeId } : {}),
        repeatCount: 1,
      },
    ];
    const detail: UndeliveredDetail = {
      ...base,
      dropKind: input.dropKind,
      dropReason: input.dropReason,
      reason: input.reason,
      text,
      repeatCount: 1,
      entries,
      ...(passedOn ? { passedOnSince: input.at.toISOString() } : {}),
      ...(input.wakeId ? { wakeId: input.wakeId } : {}),
    };
    await record(tx as unknown as Db, {
      companyId: input.companyId,
      agentId: input.fromAgentId,
      ticketId: input.ticketId,
      kind: UNDELIVERED_MESSAGE_KIND,
      summary: summaryOf(what, detail),
      detail,
      at: input.at,
    });
    return true;
  });
}

function summaryOf(what: string, detail: UndeliveredDetail): string {
  const entries = entriesOf(detail);
  const total = detail.repeatCount ?? (entries.reduce((n, e) => n + e.repeatCount, 0) || 1);
  const body =
    entries.length > 1
      ? entries
          .map((e) => (e.text ? `${snippet(e.text, 70)}${e.repeatCount > 1 ? ` (×${e.repeatCount})` : ""}` : ""))
          .filter(Boolean)
          .join(" | ")
      : snippet(entries[0]?.text || detail.text || "");
  const leftOut = detail.omittedCount ? ` (+${detail.omittedCount} left out at the ${MAX_UNDELIVERED_DISTINCT}-message limit per conversation)` : "";
  return `${what} (${detail.dropReason}${total > 1 ? `, ×${total}` : ""})${body ? `: ${body}` : ""}${leftOut}`;
}

/**
 * Prompt lines for any undelivered messages addressed to `agentId` since their last brief cursor
 * (`since`), up to `now`. Rides on the agent's next natural wake without starting any extra wake.
 */
export async function undeliveredPromptLines(
  db: Db,
  input: { companyId: string; agentId: string; since: Date | null; now: Date },
): Promise<string[]> {
  const where = and(
    eq(activity.companyId, input.companyId),
    eq(activity.kind, UNDELIVERED_MESSAGE_KIND),
    input.since ? gt(activity.at, input.since) : undefined,
    lte(activity.at, input.now),
    sql`${activity.detail}->>'toAgentId' = ${input.agentId}`,
  );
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
    .where(where)
    .orderBy(asc(activity.at));
  if (!rows.length) return [];
  const anyPassedOn = rows.some((r) => entriesOf((r.detail ?? {}) as Partial<UndeliveredDetail>).some((e) => e.dropKind === "passed_on"));
  const lines = [
    anyPassedOn
      ? "Messages that did not wake you earlier (kept for this run because they name no ticket, or held by the hourly nudge cap or wake-chain guard):"
      : "Messages that did not wake you earlier (held by the hourly nudge cap or wake-chain guard):",
  ];
  let omittedInRows = 0;
  for (const r of rows) {
    const d = (r.detail ?? {}) as Partial<UndeliveredDetail>;
    const sender = d.fromName ?? d.fromCompanyName ?? "Boss Man";
    const companySender = !d.fromName && d.fromCompanyName;
    const senderLabel = companySender ? `company ${d.fromCompanyName}` : `agent ${sender}`;
    const senderDisplay = companySender ? `company ${d.fromCompanyName}` : sender;
    const ref = r.ticketNumber != null ? ticketRef(r.prefix ?? null, r.ticketNumber) : null;
    const about = r.ticketId
      ? ` about ${ref ? `${ref} ` : ""}"${r.ticketTitle ?? r.ticketId}" (${r.ticketId})`
      : "";
    const entries = entriesOf(d);
    for (const entry of entries) {
      const why = entry.dropReason ?? "guard limit";
      const attempts = entry.repeatCount > 1 ? `, ${entry.repeatCount} attempts` : "";
      const body = (entry.text || r.summary).trim();
      lines.push(`- From ${senderDisplay}${about} (${why}${attempts}):`, untrusted(senderLabel, body));
    }
    if (d.omittedCount) omittedInRows += d.omittedCount;
  }
  if (omittedInRows > 0) {
    lines.push(`- ${omittedInRows} more undelivered messages were not kept because the ${MAX_UNDELIVERED_DISTINCT}-message limit per conversation was reached.`);
  }
  return lines;
}

/**
 * BOS-3538: agents with a passed-on message still unread after PASSED_ON_MAX_MS are woken for it, once per agent however
 * many wait. A paused agent is left alone until it is resumed. When that wake didn't get through it is tried again in an hour.
 */
export async function wakeForPassedOnMessages(db: Db, now: Date, wake: (agentId: string, waiting: number) => Promise<{ outcome: string }>): Promise<number> {
  const cutoff = new Date(now.getTime() - PASSED_ON_MAX_MS).toISOString();
  const due = await db
    .select({ id: activity.id, agentId: agents.id, detail: activity.detail })
    .from(activity)
    .innerJoin(agents, and(sql`${agents.id}::text = ${activity.detail}->>'toAgentId'`, eq(agents.companyId, activity.companyId)))
    .innerJoin(companies, eq(companies.id, activity.companyId))
    .where(
      and(
        eq(activity.kind, UNDELIVERED_MESSAGE_KIND),
        // Both are ISO times in UTC, so text order is time order.
        sql`coalesce(${activity.detail}->>'wokenAt', ${activity.detail}->>'passedOnSince') <= ${cutoff}`,
        eq(companies.paused, false),
        eq(agents.paused, false),
        isNull(agents.retiredAt),
        or(isNull(agents.briefSeenAt), lt(agents.briefSeenAt, activity.at)),
      ),
    );
  const byAgent: Record<string, typeof due> = {};
  for (const r of due) (byAgent[r.agentId] ??= []).push(r);
  for (const [agentId, rows] of Object.entries(byAgent)) {
    const waiting = rows.reduce((n, r) => n + entriesOf((r.detail ?? {}) as Partial<UndeliveredDetail>).length, 0);
    const { outcome } = await wake(agentId, waiting);
    const wokenAt = new Date(outcome === "dropped" ? now.getTime() - PASSED_ON_MAX_MS + 3_600_000 : now.getTime()).toISOString();
    for (const r of rows) await db.update(activity).set({ detail: sql`${activity.detail} || ${JSON.stringify({ wokenAt })}::jsonb` }).where(eq(activity.id, r.id));
  }
  return Object.keys(byAgent).length;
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
      recipientId: agents.id,
      recipientName: agents.name,
      recipientBriefSeenAt: agents.briefSeenAt,
    })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .innerJoin(
      agents,
      and(sql`${agents.id}::text = ${activity.detail}->>'toAgentId'`, eq(agents.companyId, activity.companyId)),
    )
    .where(
      and(
        eq(activity.companyId, companies.id),
        eq(activity.kind, UNDELIVERED_MESSAGE_KIND),
        eq(tickets.systemState, "blocked"),
        eq(companies.paused, false),
        gt(activity.at, cutoff),
        lte(activity.at, now),
        isNull(agents.retiredAt),
        // Once the recipient has started a run after this message was recorded, they received it in their brief/prompt.
        or(isNull(agents.briefSeenAt), lt(agents.briefSeenAt, activity.at)),
      ),
    )
    .orderBy(desc(activity.at))
    .limit(200);
  if (!rows.length) return 0;

  // Group all unread undelivered rows by (ticketId, toAgentId) so each stuck wait produces at most one card.
  type Group = {
    companyId: string;
    ticketId: string;
    number: number | null;
    title: string;
    prefix: string | null;
    recipient: { id: string; name: string; briefSeenAt: Date | null };
    rows: typeof rows;
  };
  const groups: Record<string, Group> = {};
  for (const r of rows) {
    const d = (r.detail ?? {}) as Partial<UndeliveredDetail>;
    if (!d.toAgentId) continue;

    const groupKey = `${r.ticketId}:${r.recipientId}`;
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
        recipient: { id: r.recipientId, name: r.recipientName, briefSeenAt: r.recipientBriefSeenAt },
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

    // Rows are newest first.
    const latest = g.rows[0]!;
    const latestDetail = (latest.detail ?? {}) as Partial<UndeliveredDetail>;
    const ref = ticketRef(g.prefix, g.number) ?? "A ticket";
    const reason = latestDetail.dropReason ?? "a guard limit";
    const text = snippet(latestDetail.text || latest.summary, 240);

    const senders: string[] = [];
    const aboutSet = new Set<string>();
    let totalAttempts = 0;
    for (const r of g.rows) {
      const d = (r.detail ?? {}) as Partial<UndeliveredDetail>;
      const sender = d.fromName ?? (d.fromCompanyName ? `company ${d.fromCompanyName}` : "An agent");
      if (!senders.includes(sender)) senders.push(sender);
      if (d.fromAgentId) aboutSet.add(d.fromAgentId);
      totalAttempts += d.repeatCount ?? (entriesOf(d).reduce((n, e) => n + e.repeatCount, 0) || 1);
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
