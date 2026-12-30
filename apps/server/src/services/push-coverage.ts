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

/** Activity kind for an agent notify_owner push that bypassed push coverage via stillNeeded (BOS-4266). */
export const PUSH_COVERAGE_BYPASSED_KIND = "push_coverage_bypassed";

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
 * Server-unusable and operational emergencies that must never be held, even if the message names a ticket with an open
 * owner card or arrives while a GitHub CI pause or shared gate-fault card is active.
 */
const SERVER_UNUSABLE_RE = [
  /\b(?:server|boss\s*man|host|database|postgres(?:ql)?|db|runners?)\s+(?:(?:is|are|was|were|has\s+been|have\s+been|went|is\s+still|are\s+still)\s+)?(?:unusable|down|offline|unreachable|unresponsive|not\s+responding|stopped\s+responding|crashed|crashing|dead|locked\s+out|out\s+of\s+(?:disk(?:\s+space)?|space|memory)|won['’]?t\s+start|will\s+not\s+start|cannot\s+start|can['’]?t\s+start|failed\s+to\s+start|failing\s+to\s+start|refus(?:es|ed|ing)\s+to\s+start|connection\s+refused)\b/i,
  /\b(?:server[- ]unusable|boss\s*man\s+unusable|out\s+of\s+(?:disk(?:\s+space)?|space|memory)|oom(?:-?kill(?:ed)?)?|disk(?:\s+space)?(?:\s+(?:is|at|reached|hit))?\s+(?:full|(?:9\d|100)%(?:\s+full)?|(?:nearly|almost)\s+full|exhausted)|no\s+space\s+left\s+on\s+device|(?:cannot|can['’]?t|unable\s+to|failed\s+to)\s+(?:reach|connect\s+to)\s+(?:the\s+)?(?:server|boss\s*man|database|postgres(?:ql)?|db)|connection\s+refused\s+(?:to|from|by)\s+(?:the\s+)?(?:server|boss\s*man|database|postgres(?:ql)?|db)|deploy\s+not\s+healthy|backups?\s+(?:have\s+|has\s+)?(?:failed|failing))\b/i,
];

/** True when a push's text reports a server-unusable or critical operational emergency, which is never held. */
export function isServerUnusableText(text: string): boolean {
  return SERVER_UNUSABLE_RE.some((re) => re.test(text));
}

/** First non-empty line of a message (for judging the headline subject without being tripped by body mentions). */
function headlineOf(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

/** Strips leading markdown/formatting and an optional "Boss Man:" or "Urgent:" prefix from the first non-empty line. Linear-time on any input. */
function stripLeadPrefix(text: string): string {
  const head = headlineOf(text).replace(/^[\s*_#>-]+/, "");
  const afterBoss = head.replace(/^boss man:/i, "").replace(/^[\s*_]+/, "");
  return afterBoss.replace(/^urgent\b[\s:*_-]*/i, "");
}

/**
 * True when the first non-empty line opens with "Security" (allowing leading markdown/formatting and an optional
 * "Boss Man:" or "Urgent:" prefix, matching chat-push.ts's OPENS_URGENT). Used to skip coverage holds. Linear-time on any input.
 */
export function opensWithSecurity(text: string): boolean {
  return /^security(?![a-z0-9])/i.test(stripLeadPrefix(text));
}

/**
 * True when the first non-empty line opens with a "Security:" / "Security —" / "Security!" alert prefix
 * (allowing bold/markdown and an optional "Boss Man:" prefix), as opposed to routine prose starting with
 * "Security" (e.g. "Security review of BOS-42 passed" or "Security-only tickets are paused"). Linear-time on any input.
 */
export function opensWithSecurityAlert(text: string): boolean {
  const stripped = stripLeadPrefix(text);
  if (!/^security/i.test(stripped)) return false;
  const afterWord = stripped.slice("security".length).replace(/^[*_]+/, "");
  const trimmed = afterWord.trimStart();
  if (/^[:!—–]/.test(trimmed)) return true;
  return trimmed.length < afterWord.length && /^--?(?:\s|$)/.test(trimmed);
}

const SECRET_NOUN =
  "(?:secrets?|api\\s+keys?|deploy\\s+keys?|ssh\\s+keys?|signing\\s+keys?|private\\s+keys?|encryption\\s+keys?|access\\s+keys?|keys?|tokens?|passwords?|credentials?|passphrases?|git_(?:ci_)?token|[A-Z][A-Z0-9_]{2,}_(?:TOKEN|KEY|SECRET|PASSWORD|PASS|CREDENTIAL))";

const PUBLIC_EXPOSURE_PLACE =
  "(?:(?:a|the|our)\\s+)?(?:public(?:\\s+(?:repo(?:sitory)?|log(?:s)?|branch|gist|page|site|website|issue|pr|pull\\s+request|commit|bucket|url|channel|feed))?|github|gist|pastebin|pull\\s+request|pr|commit|(?:(?:build|server|error|ci|runner)\\s+)?log(?:s)?|repo(?:sitory)?)";

/**
 * Security emergencies (leaked/exposed secrets, break-ins, unauthorised access) that must never be held, even when an
 * unrelated owner card is open on the same ticket or the GitHub CI pause is active.
 */
const SECURITY_EMERGENCY_RE = [
  new RegExp(
    `\\b${SECRET_NOUN}\\b[^.!?\\n]{0,80}\\b(?:leaked|exposed|compromised|published|stolen|exfiltrated|(?:pushed|committed|posted|uploaded|checked\\s+in(?:to)?)\\s+(?:to|in|on)\\s+${PUBLIC_EXPOSURE_PLACE}|(?:found|visible|shown|printed|logged|written|left|appearing|sitting|present)\\s+(?:in|on|to)\\s+${PUBLIC_EXPOSURE_PLACE}|(?:is|are|was|were)\\s+(?:(?:now|still|currently)\\s+)?(?:in|on)\\s+${PUBLIC_EXPOSURE_PLACE})\\b`,
    "i",
  ),
  new RegExp(
    `\\b(?:leaked|exposed|compromised|published|stolen|exfiltrated)\\s+(?:a\\s+|an\\s+|the\\s+|live\\s+|prod(?:uction)?\\s+|our\\s+)?${SECRET_NOUN}\\b`,
    "i",
  ),
  /\b(?:someone|somebody|anyone|anybody|an?\s+(?:attacker|intruder|outsider|stranger|third\s+party)|attackers?|intruders?|outsiders?)(?:\s+(?:outside|external|unknown|unauthori[sz]ed|unauthenticated|from\s+outside|on\s+the\s+internet))?\s+(?:(?:has|have|had|may\s+have|might\s+have|could\s+have)\s+)?(?:got(?:ten)?\s+in(?:to)?|broke\s+in(?:to)?|broken\s+in(?:to)?|gained\s+access|breached|(?:can|could|is\s+able\s+to|was\s+able\s+to)\s+(?:get\s+in(?:to)?|sign[- ]?in|log[- ]?in|access|read|reach|run\s+commands|execute)|(?:signed|logged)\s+in(?:to)?\s+(?:without|as\s+(?:root|admin|owner)))\b/i,
  /\b(?:secret[- ]scanning\s+(?:alert|found)|break[- ]?in|intrusion|hacked|pwned|ransomware|malware|backdoor|rootkit|data\s+breach|security\s+(?:breach|incident|vulnerability|hole|emergency)|unauthori[sz]ed\s+(?:access|login|sign[- ]?in|request|user)|auth(?:entication)?\s+bypass|bypass(?:es|ed|ing)?\s+(?:auth(?:entication)?|login|password|permissions?)|(?:sign|log)\s+in\s+without\s+(?:a\s+)?password|remote\s+code\s+execution|\brce\b|sql\s+injection|privilege\s+escalation|account\s+takeover)\b/i,
];

/** True when text matches a concrete security-emergency pattern (leaked secret, break-in, unauthorised access), without the broad "Security" opener. */
export function matchesSecurityEmergencyPattern(text: string): boolean {
  return SECURITY_EMERGENCY_RE.some((re) => re.test(text));
}

/** True when a push's text reports a security emergency (opens with "Security", leaked secret, or break-in), which is never held. */
export function isSecurityEmergencyText(text: string): boolean {
  return opensWithSecurity(text) || matchesSecurityEmergencyPattern(text);
}

/**
 * Directed headline patterns whose subject is merges stuck/failing/paused/held, the GitHub CI pause, or a shared gate
 * fault. Requires the merge/CI noun to be the actual subject or object of the problem predicate, so unrelated notices
 * mentioning a merge or token in passing (e.g. "Staging deploy failed after a merge", "Failed backup noticed while
 * checking the merge queue", "Your Anthropic account is suspended ... 12 merges went in before that") return false.
 */
const MERGE_OR_CI_HEADLINE_RE = [
  /\bgithub\s+(?:ci|actions)\s+(?:is\s+|was\s+|remains?\s+|still\s+)?(?:paused|suspended|failing|failed|blocked|stuck|down|refused|broken)\b/i,
  /\b(?:github\s+)?ci\s+(?:is\s+|was\s+|remains?\s+|still\s+)?(?:paused|suspended|failing|failed|blocked|stuck|down|broken)\b/i,
  /\b(?:github\s+)?ci\s+pause\b/i,
  /\b(?:second[- ]account(?:['’]s)?\s+token|git_ci_token)\s+(?:is\s+|was\s+|remains?\s+)?(?:refused|paused|suspended|blocked|failing|failed)\b/i,
  /\bshared\s+(?:gate|check)[- ]?fault\b/i,
  /\bmerge\s+(?:jam|fail(?:ure|ures))\b/i,
  /\b(?:merges?|merging|merge\s+(?:queue|line|checks?|gate|copies|copy|commits?)|landings?)\s+(?:(?:is|are|was|were|be|been|have\s+been|has\s+been|remain(?:s|ing)?|stay(?:s|ing)?|still|all|keep(?:s)?|currently|now)\s+){0,4}(?:stuck|stall(?:ed|ing)?|fail(?:s|ed|ing|ure)?|held|paused?|block(?:ed|ing)?|jam(?:med|ming)?|broken|down|halted|stopped|not\s+(?:moving|landing|merging|finishing|running|passing)|can(?:'t|’t|not)\s+(?:merge|land|finish|push|run|pass)|couldn['’]?t\s+(?:merge|land|finish|push)|unable\s+to\s+(?:merge|land|finish|push)|won['’]?t\s+(?:merge|land|finish|move|pass)|will\s+not\s+(?:merge|land|finish|move))\b/i,
  /\b(?:can(?:'t|’t|not)|couldn['’]?t|unable\s+to|won['’]?t|will\s+not|fail(?:s|ed|ing)?\s+to|not\s+able\s+to)\s+(?:merge|land)\b/i,
  /\b(?:stuck|stall(?:ed|ing)?|fail(?:ed|ing)|held|paused|blocked|jammed|broken)\s+(?:merges?|merge\s+(?:queue|line|checks?|gate)|landings?)\b/i,
  /\b(?:blocking|holding\s+up|stalling|stopping|pausing|halting)\s+(?:all\s+|the\s+)?(?:merges?|merge\s+(?:queue|line|gate)|landings?)\b/i,
];

/**
 * True when a push's headline (title for notify_owner, first non-empty line for chat) is about merges stuck, failing,
 * held or paused (or the GitHub CI pause / shared gate fault). Good news ("BOS-42 merged", "Merges are moving again")
 * and unrelated subjects return false.
 */
export function isMergeOrCiSubject(text: string): boolean {
  const headline = headlineOf(text);
  if (!headline) return false;
  return MERGE_OR_CI_HEADLINE_RE.some((re) => re.test(headline));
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
  const ownerOpen = openOwnerCardWhere(companyId);
  const pause = await activeCiPause(db, companyId, now);
  if (pause) {
    const [pauseCard] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(
        and(
          ownerOpen,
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
        ownerOpen,
        isNull(decisions.raisedByAgentId),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        faultHasAnyKind(decisions.context, SHARED_GATE_FAULT_KINDS),
      ),
    )
    .orderBy(desc(decisions.createdAt))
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
  input: { companyId: string; text: string; subject?: string | null; ticketId?: string | null; link?: string | null; now?: Date },
): Promise<PushCoverageMatch | null> {
  const fullText = input.subject?.trim() && !input.text.startsWith(input.subject.trim()) ? `${input.subject.trim()}\n${input.text}` : input.text;
  if (isServerUnusableText(fullText) || isSecurityEmergencyText(fullText)) return null;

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

  const subjectLine = input.subject?.trim() || headlineOf(input.text);
  if (isMergeOrCiSubject(subjectLine)) {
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

/**
 * Logs when an agent uses notify_owner's stillNeeded to bypass push coverage checks (BOS-4266). Never throws.
 */
export async function recordPushCoverageBypass(
  db: Db,
  input: {
    companyId: string;
    title: string;
    stillNeeded: string;
    agentId: string;
    ticketId?: string | null;
    notificationId?: string | null;
    now?: Date;
  },
): Promise<void> {
  try {
    const cleanTitle = input.title.replace(/\s+/g, " ").trim().slice(0, 120);
    const cleanReason = input.stillNeeded.replace(/\s+/g, " ").trim().slice(0, 240);
    await record(db, {
      companyId: input.companyId,
      agentId: input.agentId,
      ticketId: input.ticketId ?? null,
      kind: PUSH_COVERAGE_BYPASSED_KIND,
      summary: `Sent ntfy push with stillNeeded (${cleanReason}): "${cleanTitle}"`,
      detail: {
        source: "notify_owner",
        stillNeeded: cleanReason,
        title: cleanTitle,
        ticketId: input.ticketId ?? null,
        agentId: input.agentId,
        ...(input.notificationId ? { notificationId: input.notificationId } : {}),
      },
      at: input.now ?? new Date(),
    });
  } catch {
    // Logging a bypass must never break notification delivery.
  }
}
