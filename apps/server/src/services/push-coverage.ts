// BOS-4266: before an ntfy push is sent (notify_owner page from any agent, or BOS-3866's automatic
// unasked-chat push), check whether its subject is already covered by an open owner card on the same
// ticket or by an active known-cause hold (the GitHub CI pause from BOS-4238/BOS-4254, or a shared
// gate-fault card). If covered, hold the phone push and log why (naming the covering card id) so the
// CEO can see it was held. Server-unusable pages and pushes for new owner-only cards are never held.
import { and, desc, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions, deploys, runs, ticketDependencies, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { resolveRefs } from "./card-refs.js";
import { activeCiPause, ciPauseCardKey } from "./ci-token-pause.js";
import { faultHasAnyKind } from "./fault-match.js";
import { BANNER_FAULT_KINDS } from "./line-faults.js";

/** Activity kind for a phone push held because an open owner card or known-cause hold already covers its subject. */
export const PUSH_HELD_KIND = "push_held";

/** Company-level stuck-work fault kinds that represent an active shared gate fault (same set as sweeps.ts BOS-4286). */
export const SHARED_GATE_FAULT_KINDS = [...BANNER_FAULT_KINDS, "merge-failures"] as const;

export type PushSource = "notify_owner" | "chat_push";
export type CoveringKind = "open_card" | "ci_pause" | "shared_gate_fault";

export type PushCoverageMatch = {
  coveringKind: CoveringKind;
  coveringCardId: string | null;
  coveringCardIds: string[];
  ticketIds: string[];
  reason: string;
};

const UUID_EXACT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET_LINK_RE = /#\/tickets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/**
 * Server-unusable emergencies that must never be held, even if the message names a ticket with an open owner card
 * or arrives while a GitHub CI pause or shared gate-fault card is active.
 */
const SERVER_UNUSABLE_RE = [
  /\b(?:server|boss\s*man|host|database|postgres(?:ql)?|db)\s+(?:is\s+)?(?:unusable|down|offline|unreachable|unresponsive|crashed|crashing|dead|locked\s+out|out\s+of\s+(?:disk|space|memory)|won['’]?t\s+start|cannot\s+start|can['’]?t\s+start)\b/i,
  /\b(?:server[- ]unusable|boss\s*man\s+unusable|out\s+of\s+memory|oom(?:-?kill(?:ed)?)?|disk(?:\s+is)?\s+(?:full|100%|nearly\s+full)|no\s+space\s+left\s+on\s+device|cannot\s+(?:reach|connect\s+to)\s+(?:the\s+)?(?:server|boss\s*man|database|postgres)|(?:all\s+)?runners?\s+(?:is|are)\s+offline|deploy\s+not\s+healthy)\b/i,
];

/** True when a push's text reports a server-unusable emergency, which is never held. */
export function isServerUnusableText(text: string): boolean {
  return SERVER_UNUSABLE_RE.some((re) => re.test(text));
}

/** Direct phrases whose subject is the GitHub CI pause, a refused second-account token, or a merge gate jam/fault. */
const CI_OR_GATE_DIRECT_RE = [
  /\bgithub\s+ci\s+(?:is\s+)?(?:paused|suspended|failing|failed|blocked|stuck|down|refused)\b/i,
  /\b(?:ci\s+pause|git_ci_token|second[- ]account(?:['’]s)?\s+token|shared\s+(?:gate|check)[- ]?fault|merge\s+gate\s+(?:is\s+)?(?:failing|failed|stuck|blocked|broken|down)|merge\s+(?:jam|line\s+(?:is\s+)?(?:stuck|stalled|blocked|jammed)|queue\s+(?:is\s+)?(?:stuck|stalled|blocked|jammed|paused|not\s+moving)))\b/i,
];

const MERGE_SUBJECT_RE = /\b(?:merges?|merging|merge\s+(?:queue|line|checks?|gate|copies|copy|commits?)|landings?|pull\s+requests?)\b/i;
const MERGE_PROBLEM_RE =
  /\b(?:stuck|stall(?:ed|ing)?|fail(?:s|ed|ing|ure)?|held|hold(?:ing)?|paused?|block(?:ed|ing)?|jam(?:med|ming)?|not\s+(?:moving|landing|merging|finishing)|can(?:'t|’t|not)\s+(?:merge|land|finish|push)|couldn['’]?t\s+(?:merge|land|finish|push)|unable\s+to\s+(?:merge|land|finish|push)|won['’]?t\s+(?:merge|land|finish)|refused|suspended|revoked|github\s+ci|github\s+actions|ci\s+(?:is\s+)?(?:paused|failing|blocked|suspended))\b/i;

/**
 * True when a push's subject is merges stuck, failing, held or paused (or the GitHub CI pause / shared gate fault).
 * Good news ("BOS-42 merged", "Merges are moving again") and unrelated subjects return false.
 */
export function isMergeOrCiSubject(text: string): boolean {
  if (CI_OR_GATE_DIRECT_RE.some((re) => re.test(text))) return true;
  return MERGE_SUBJECT_RE.test(text) && MERGE_PROBLEM_RE.test(text);
}

/** Extracts ticket UUIDs referenced by explicit ticketId, #/tickets/<uuid> links, or company ticket refs (e.g. BOS-42). */
export async function extractPushTicketIds(
  db: Db,
  companyId: string,
  input: { ticketId?: string | null; link?: string | null; text: string },
): Promise<string[]> {
  // not state: local to this one lookup.
  const rawUuids = new Set<string>();
  if (input.ticketId && UUID_EXACT.test(input.ticketId)) rawUuids.add(input.ticketId.toLowerCase());
  for (const src of [input.link ?? "", input.text]) {
    for (const m of src.matchAll(TICKET_LINK_RE)) rawUuids.add(m[1]!.toLowerCase());
  }
  const resolved = await resolveRefs(db, [{ id: "push", companyId, text: input.text }]);
  // not state: local to this one lookup.
  const found = new Set<string>();
  for (const ref of Object.values(resolved.get("push") ?? {})) found.add(ref.ticketId);
  const uuids = [...rawUuids].filter((id) => !found.has(id));
  if (uuids.length) {
    const valid = await db
      .select({ id: tickets.id })
      .from(tickets)
      .where(and(eq(tickets.companyId, companyId), inArray(tickets.id, uuids)));
    for (const r of valid) found.add(r.id);
  }
  return [...found];
}

/** Open owner-tier card currently sitting with the owner (not parked on an earlier alert-ladder rung). */
const openOwnerCardWhere = (companyId: string) =>
  and(
    eq(decisions.companyId, companyId),
    eq(decisions.status, "open"),
    eq(decisions.tier, "owner"),
    sql`coalesce(${decisions.context}->'ladder'->>'rung', 'owner') = 'owner'`,
  );

/**
 * Returns a map of ticketId -> covering open owner card id for every ticket in `ticketIds` that already has
 * an open owner-tier card (via context.ticketId, ticket_dependencies, permission/stalled_run runId, or deployId).
 */
export async function findOpenOwnerCardForTickets(db: Db, companyId: string, ticketIds: string[]): Promise<Map<string, string>> {
  // not state: local to this one lookup.
  const covered = new Map<string, string>();
  if (!ticketIds.length) return covered;

  const ownerOpen = openOwnerCardWhere(companyId);

  const direct = await db
    .select({ id: decisions.id, ticketId: sql<string>`${decisions.context}->>'ticketId'` })
    .from(decisions)
    .where(and(ownerOpen, inArray(sql`${decisions.context}->>'ticketId'`, ticketIds)))
    .orderBy(desc(decisions.createdAt));
  for (const r of direct) {
    if (r.ticketId && !covered.has(r.ticketId)) covered.set(r.ticketId, r.id);
  }

  const remaining = () => ticketIds.filter((id) => !covered.has(id));
  let left = remaining();
  if (!left.length) return covered;

  const linked = await db
    .select({ id: decisions.id, ticketId: ticketDependencies.blockedTicketId })
    .from(ticketDependencies)
    .innerJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
    .where(and(ownerOpen, inArray(ticketDependencies.blockedTicketId, left)))
    .orderBy(desc(decisions.createdAt));
  for (const r of linked) {
    if (!covered.has(r.ticketId)) covered.set(r.ticketId, r.id);
  }

  left = remaining();
  if (!left.length) return covered;

  const viaRun = await db
    .select({ id: decisions.id, ticketId: runs.ticketId })
    .from(decisions)
    .innerJoin(runs, sql`${runs.id}::text = ${decisions.context}->>'runId'`)
    .where(and(ownerOpen, sql`${decisions.context}->>'type' in ('permission', 'stalled_run')`, inArray(runs.ticketId, left)))
    .orderBy(desc(decisions.createdAt));
  for (const r of viaRun) {
    if (r.ticketId && !covered.has(r.ticketId)) covered.set(r.ticketId, r.id);
  }

  left = remaining();
  if (!left.length) return covered;

  const viaDeploy = await db
    .select({ id: decisions.id, ticketId: deploys.ticketId })
    .from(decisions)
    .innerJoin(deploys, sql`${deploys.id}::text = ${decisions.context}->>'deployId'`)
    .where(and(ownerOpen, sql`${decisions.context}->>'type' = 'deploy'`, inArray(deploys.ticketId, left)))
    .orderBy(desc(decisions.createdAt));
  for (const r of viaDeploy) {
    if (r.ticketId && !covered.has(r.ticketId)) covered.set(r.ticketId, r.id);
  }

  return covered;
}

/** Finds an active known-cause merge hold for this company: the GitHub CI pause (BOS-4238/BOS-4254) or an open shared gate-fault card. */
export async function findKnownCauseHold(
  db: Db,
  companyId: string,
  now: Date = new Date(),
): Promise<{ kind: "ci_pause" | "shared_gate_fault"; cardId: string | null; label: string } | null> {
  const pause = await activeCiPause(db, companyId, now);
  if (pause) {
    const [pauseCard] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(
        and(
          eq(decisions.companyId, companyId),
          eq(decisions.status, "open"),
          or(
            eq(decisions.dedupeKey, ciPauseCardKey(companyId, pause.episodeAt)),
            like(decisions.dedupeKey, `owner-todo:ci-token-paused:${companyId}%`),
          ),
        ),
      )
      .orderBy(desc(decisions.createdAt))
      .limit(1);
    return { kind: "ci_pause", cardId: pauseCard?.id ?? null, label: "GitHub CI pause" };
  }

  const [faultCard] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "open"),
        isNull(decisions.raisedByAgentId),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        faultHasAnyKind(decisions.context, SHARED_GATE_FAULT_KINDS),
      ),
    )
    .orderBy(sql`case when ${decisions.tier} = 'owner' then 0 else 1 end`, desc(decisions.createdAt))
    .limit(1);
  if (faultCard) return { kind: "shared_gate_fault", cardId: faultCard.id, label: "shared gate-fault card" };

  return null;
}

/**
 * Checks whether an outgoing ntfy push's subject is already covered by an open owner card on the same ticket
 * or by an active known-cause hold (GitHub CI pause or shared gate-fault card).
 * Returns the covering match when the push should be held, or null when it should be sent.
 */
export async function checkPushCoverage(
  db: Db,
  input: { companyId: string; text: string; ticketId?: string | null; link?: string | null; now?: Date },
): Promise<PushCoverageMatch | null> {
  if (isServerUnusableText(input.text)) return null;

  const now = input.now ?? new Date();
  const ticketIds = await extractPushTicketIds(db, input.companyId, input);

  if (ticketIds.length) {
    const coveredBy = await findOpenOwnerCardForTickets(db, input.companyId, ticketIds);
    // Hold only when every ticket named by this push is already covered by an open owner card.
    if (ticketIds.every((id) => coveredBy.has(id))) {
      const coveringCardIds = [...new Set(ticketIds.map((id) => coveredBy.get(id)!))];
      const coveringCardId = coveringCardIds[0]!;
      const reason = coveringCardIds.length === 1 ? `covered by card ${coveringCardId}` : `covered by cards ${coveringCardIds.join(", ")}`;
      return { coveringKind: "open_card", coveringCardId, coveringCardIds, ticketIds, reason };
    }
  }

  if (isMergeOrCiSubject(input.text)) {
    const hold = await findKnownCauseHold(db, input.companyId, now);
    if (hold) {
      const reason = hold.cardId ? `covered by card ${hold.cardId} (${hold.label})` : `covered by active ${hold.label}`;
      return {
        coveringKind: hold.kind,
        coveringCardId: hold.cardId,
        coveringCardIds: hold.cardId ? [hold.cardId] : [],
        ticketIds,
        reason,
      };
    }
  }

  return null;
}

/**
 * Logs a held ntfy push to the company's activity table so the CEO sees it in their brief / whats_new
 * and can inspect the full log via merge_line_records (what: "held_pushes"). Never throws.
 */
export async function recordHeldPush(
  db: Db,
  input: {
    companyId: string;
    source: PushSource;
    match: PushCoverageMatch;
    title: string;
    agentId?: string | null;
    notificationId?: string | null;
    chatMessageId?: string | null;
    now?: Date;
  },
): Promise<void> {
  try {
    const cleanTitle = input.title.replace(/\s+/g, " ").trim().slice(0, 120);
    const sourceLabel = input.source === "chat_push" ? "owner chat" : "notify_owner";
    await record(db, {
      companyId: input.companyId,
      // Boss Man held the push, so leave agentId null (otherwise brief.ts's notMe filter would hide it from the CEO).
      agentId: null,
      ticketId: input.match.ticketIds[0] ?? null,
      kind: PUSH_HELD_KIND,
      // Lead with the reason (including the full covering card id) so brief.ts's 100-char line cap never cuts it off.
      summary: `Held ntfy push (${sourceLabel}), ${input.match.reason}: "${cleanTitle}"`,
      detail: {
        source: input.source,
        reason: input.match.reason,
        coveringKind: input.match.coveringKind,
        coveringCardId: input.match.coveringCardId,
        coveringCardIds: input.match.coveringCardIds,
        title: cleanTitle,
        ticketIds: input.match.ticketIds,
        agentId: input.agentId ?? null,
        ...(input.notificationId ? { notificationId: input.notificationId } : {}),
        ...(input.chatMessageId ? { chatMessageId: input.chatMessageId } : {}),
      },
      at: input.now ?? new Date(),
    });
  } catch {
    // Logging a held push must never break notification saving or chat sweeps.
  }
}
