/**
 * BOS-4538: shared types, formatters and SQL predicates for fault cards that may hold
 * grouped undelivered-wake members (`context.undeliveredWakes.members`).
 *
 * Every by-key and by-kind reader of fault cards checks both top-level `context.fault`
 * and `context.undeliveredWakes.members` so a fault folded into an agent's grouped
 * undelivered-wakes card is never lost, duplicated, or hidden from banners and guards.
 */
import { sql, type AnyColumn } from "drizzle-orm";
import type { ClearWhen } from "./alert-clearing.js";

/** One stuck-work fault folded into a grouped undelivered-wakes card (BOS-4538). */
export type UndeliveredMember = {
  cardId: string;
  key: string;
  kind: string;
  ticketId: string | null;
  label: string;
  /** Short fallback label (e.g. ticket ref) used if the grouped question hits its length cap. */
  shortLabel?: string;
  why: string;
  question: string;
  clearWhen: ClearWhen[];
  ownerLevel?: boolean;
  expectationId?: string;
  createdAt?: string;
};

/** Stored in `decisions.context.undeliveredWakes` on undelivered-wake fault cards (BOS-4538). */
export type UndeliveredGroup = {
  agentId: string;
  agentName: string;
  /** True once 2+ undelivered wakes have been grouped onto this card (stays true as individual members clear). */
  grouped?: boolean;
  members: UndeliveredMember[];
};

/** Maximum length for a grouped undelivered-wakes card question so large bursts stay bounded. */
export const MAX_GROUPED_QUESTION_CHARS = 2400;

function trimText(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/**
 * How many wakes the members stand for (one wake per original card) and, where a wake carried several tickets that one
 * blocker released (BOS-4495), how many it covers: that card's tickets are separate members with the same card id.
 */
function wakeCount(members: UndeliveredMember[]): { n: number; noun: string; covering: string } {
  const n = new Set(members.map((m) => m.cardId)).size;
  const what = members.every((m) => m.ticketId) ? "tickets" : "items";
  return { n, noun: n === 1 ? "wake" : "wakes", covering: members.length > n ? ` covering ${members.length} ${what}` : "" };
}

/** "5 wakes", or "1 wake covering 3 tickets". */
export function undeliveredCount(members: UndeliveredMember[]): string {
  const { n, noun, covering } = wakeCount(members);
  return `${n} ${noun}${covering}`;
}

/** Formats the grouped alert question from its live members, naming every ticket within a length cap. */
export function groupedUndeliveredQuestion(g: UndeliveredGroup): string {
  const { n, noun, covering } = wakeCount(g.members);
  const reasons = [...new Set(g.members.map((x) => x.why))];
  const sameReason = reasons.length === 1;
  const header = `${n} undelivered ${noun} for ${g.agentName}${covering}${sameReason ? ` (${reasons[0]})` : ""}: `;

  const format = (useShort: boolean) => {
    const items = g.members.map((x) => {
      const label = useShort ? (x.shortLabel ?? trimText(x.label, 32)) : x.label;
      return sameReason ? label : `${label} (${x.why})`;
    });
    return `${header}${items.join(sameReason ? ", " : "; ")}.`;
  };

  const full = format(false);
  if (full.length <= MAX_GROUPED_QUESTION_CHARS) return full;

  const compact = format(true);
  if (compact.length <= MAX_GROUPED_QUESTION_CHARS) return compact;

  // Still over the cap (e.g. dozens of tickets): include as many compact labels as fit and count the rest.
  const sep = sameReason ? ", " : "; ";
  const items = g.members.map((x) => {
    const label = x.shortLabel ?? trimText(x.label, 28);
    return sameReason ? label : `${label} (${x.why})`;
  });
  const kept: string[] = [];
  let len = header.length;
  for (let i = 0; i < items.length; i++) {
    const remaining = items.length - i;
    const suffix = `, and ${remaining} more.`;
    const next = (kept.length ? sep.length : 0) + items[i]!.length;
    if (len + next + suffix.length > MAX_GROUPED_QUESTION_CHARS) {
      return `${header}${kept.join(sep)}${kept.length ? ", " : ""}and ${remaining} more.`;
    }
    kept.push(items[i]!);
    len += next;
  }
  return `${header}${kept.join(sep)}.`;
}

/** True when `context` holds `key` as its own fault key OR as a member of a grouped undelivered-wakes card. */
export const faultHasKey = (context: AnyColumn, key: string) =>
  sql`(${context}->'fault'->>'key' = ${key} or (jsonb_typeof(${context}->'undeliveredWakes'->'members') = 'array' and exists (select 1 from jsonb_array_elements(${context}->'undeliveredWakes'->'members') as m where m->>'key' = ${key})))`;

/** True when `context` holds a fault of `kind` and `key`, directly or as a grouped undelivered-wakes member. */
export const faultHasKindAndKey = (context: AnyColumn, kind: string, key: string) =>
  sql`((${context}->'fault'->>'kind' = ${kind} and ${context}->'fault'->>'key' = ${key}) or (jsonb_typeof(${context}->'undeliveredWakes'->'members') = 'array' and exists (select 1 from jsonb_array_elements(${context}->'undeliveredWakes'->'members') as m where m->>'kind' = ${kind} and m->>'key' = ${key})))`;

/** True when `context` holds a fault of `kind`, directly or as a grouped undelivered-wakes member. */
export const faultHasKind = (context: AnyColumn, kind: string) =>
  sql`(${context}->'fault'->>'kind' = ${kind} or (jsonb_typeof(${context}->'undeliveredWakes'->'members') = 'array' and exists (select 1 from jsonb_array_elements(${context}->'undeliveredWakes'->'members') as m where m->>'kind' = ${kind})))`;

/** True when `context` holds a fault whose kind is in `kinds`, directly or as a grouped undelivered-wakes member. */
export const faultHasAnyKind = (context: AnyColumn, kinds: readonly string[]) => {
  const list = sql.join(kinds.map((k) => sql`${k}`), sql`, `);
  return sql`(${context}->'fault'->>'kind' in (${list}) or (jsonb_typeof(${context}->'undeliveredWakes'->'members') = 'array' and exists (select 1 from jsonb_array_elements(${context}->'undeliveredWakes'->'members') as m where m->>'kind' in (${list}))))`;
};

/** True when `context` holds a fault of `kind` with key equal to `base` or starting with `${base} > `, directly or grouped. */
export const faultHasKindAndKeyPrefix = (context: AnyColumn, kind: string, base: string) => {
  const prefix = `${base} > %`;
  return sql`((${context}->'fault'->>'kind' = ${kind} and (${context}->'fault'->>'key' = ${base} or ${context}->'fault'->>'key' like ${prefix})) or (jsonb_typeof(${context}->'undeliveredWakes'->'members') = 'array' and exists (select 1 from jsonb_array_elements(${context}->'undeliveredWakes'->'members') as m where m->>'kind' = ${kind} and (m->>'key' = ${base} or m->>'key' like ${prefix}))))`;
};

/** Extracts the matching fault key for `kind` (and optional predicate) from a card's context, checking top-level fault and grouped members. */
export function matchingFaultKey(context: unknown, kind: string, matchKey?: (key: string) => boolean): string | null {
  const ctx = context as { fault?: { kind?: string; key?: string }; undeliveredWakes?: UndeliveredGroup } | null;
  if (ctx?.fault?.kind === kind && typeof ctx.fault.key === "string" && (!matchKey || matchKey(ctx.fault.key))) return ctx.fault.key;
  for (const m of ctx?.undeliveredWakes?.members ?? []) {
    if (m.kind === kind && typeof m.key === "string" && (!matchKey || matchKey(m.key))) return m.key;
  }
  return null;
}

/** Extracts the first fault kind in `kinds` from a card's context, checking top-level fault and grouped members. */
export function matchingFaultKind(context: unknown, kinds: readonly string[]): string | null {
  const ctx = context as { fault?: { kind?: string }; undeliveredWakes?: UndeliveredGroup } | null;
  if (typeof ctx?.fault?.kind === "string" && kinds.includes(ctx.fault.kind)) return ctx.fault.kind;
  for (const m of ctx?.undeliveredWakes?.members ?? []) {
    if (typeof m.kind === "string" && kinds.includes(m.kind)) return m.kind;
  }
  return null;
}
