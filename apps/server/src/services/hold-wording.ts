// BOS-4290: when the owner's sign-off or plan approval ends a hold named in a ticket, plan or card, wake the CEO once
// and list every place the old hold wording still appears (agent instructions, CEO notes, ticket descriptions and
// state notes, plans, wiki pages). Detection and matching are plain text: the hold's words and its date.
import { and, eq, isNull, ne } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agentNotes, agents, companies, tickets, wikiPages } from "../db/schema.js";
import { record } from "./activity.js";

export const STALE_HOLD_WAKE_REASON = "stale hold wording";
export const HOLD_WAKE_KIND = "hold_wording_wake";

type HoldDate = { day: number; month: number; year?: number; key: string; text: string };

export type Hold = {
  key: string;
  phrase: string;
  date: HoldDate | null;
  termPatterns: RegExp[];
  boundTokens: string[];
};

export type HoldPlace = {
  kind: "instructions" | "note" | "ticket" | "plan" | "wiki";
  id: string;
  label: string;
  snippet: string;
};

export type HoldMatches = { hold: Hold; places: HoldPlace[] };

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};
const MONTH_ALT = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const MONTH_PATTERN: Record<number, string> = {
  1: "jan(?:uary)?",
  2: "feb(?:ruary)?",
  3: "mar(?:ch)?",
  4: "apr(?:il)?",
  5: "may",
  6: "jun(?:e)?",
  7: "jul(?:y)?",
  8: "aug(?:ust)?",
  9: "sep(?:t(?:ember)?)?",
  10: "oct(?:ober)?",
  11: "nov(?:ember)?",
  12: "dec(?:ember)?",
};
const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "before",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "may",
  "might",
  "must",
  "no",
  "not",
  "of",
  "on",
  "once",
  "or",
  "our",
  "please",
  "should",
  "so",
  "that",
  "the",
  "their",
  "then",
  "there",
  "these",
  "this",
  "those",
  "till",
  "to",
  "until",
  "was",
  "we",
  "were",
  "when",
  "while",
  "will",
  "with",
  "would",
  "you",
  "your",
]);
const HOLD_TERMS: Array<{ key: string; test: RegExp }> = [
  { key: "read-only", test: /\bread[\s-]?only\b/i },
  { key: "do-not-start", test: /\b(?:do not|don't|must not|should not|no)\s+(?:start|begin|work|change|edit|touch|deploy|merge|push)\b/i },
  { key: "frozen", test: /\b(?:freeze|frozen|freezing)\b/i },
  { key: "paused", test: /\b(?:paused?|pausing)\b/i },
  { key: "blocked", test: /\b(?:blocked|blocking)\b/i },
  { key: "hold", test: /\b(?:hold|holds|holding|held)\b/i },
  { key: "pending", test: /\b(?:pending|awaiting|await)\b/i },
  { key: "waiting", test: /\b(?:waiting|wait)\b/i },
];
const BOUND_WORD = /\b(?:until|till|pending|awaiting|before|after|once|when|while|waiting\s+(?:for|on))\b/i;
const NEGATED_BEFORE = /(?:\bnot|\bnever|\bno|\bwithout|\bdon'?t|\bdoesn'?t|\bdidn'?t|\bwon'?t|\bwouldn'?t|\bshouldn'?t|\bmustn'?t|\bcan'?t|\bcannot)\s+(?:[a-z]+\s+){0,2}$/i;
const ENDED_PROGRESSIVE_BEFORE = /\b(?:was|were|had been|has been|is no longer|are no longer|no longer)\s+(?:still\s+)?$/i;
// Only completed status/history lines ("→ has merged", "has now merged") count as ended. A present-perfect verb inside
// an active condition ("On hold until BOS-12 has merged") names what ends the hold, not an ended wait.
const ENDED_AFTER = /(?:→|->)\s*(?:has|have|had)\s+(?:now\s+)?(?:merged|ended|lifted|cleared|resolved|closed|finished|completed)\b|\b(?:has|have|had)\s+now\s+(?:merged|ended|lifted|cleared|resolved|closed|finished|completed)\b/i;
// Without a date, a hold must wait on something a person or ticket ends: its owner, sign-off, approval, a ticket
// reference or a named phase. Ordinary technical wording ("waiting for checks", "waiting via X when Y") does not.
const HOLD_ENDER_PATTERNS: RegExp[] = [
  /\b(?:owner|owners|ceo|manager|reviewer|signer|human|founder|director)\b/i,
  /\bsign[\s-]?off\b|\bsigns?\s+off\b/i,
  /\bapprov(?:al|e|es|ed|ing)\b/i,
  /\b[A-Z][A-Z0-9]*-\d+\b/,
  /\b(?:phase|stage|milestone)\b/i,
];

const pad = (n: number) => String(n).padStart(2, "0");
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const tokenize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => (t.length >= 2 || /^\d+$/.test(t)) && !STOP_WORDS.has(t));

const HEADING_PREFIX = /^\s*#{1,6}\s+/;
const LIST_PREFIX = /^\s*(?:[*•\-–—]\s+|\d+[.)]\s+)/;
const MONTH_ABBR_END = /\b(?:jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.$/i;

/** Split a passage into sentences, but keep a month abbreviation with the day that follows it ("Dec. 18"). */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  const re = /[.!?]\s+/g;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const before = text.slice(start, m.index + 1);
    const after = text.slice(m.index + m[0].length);
    if (MONTH_ABBR_END.test(before) && /^\d/.test(after)) continue;
    out.push(before);
    start = m.index + m[0].length;
  }
  out.push(text.slice(start));
  return out;
}

/** Split prose into passages: paragraphs, list items, headings, table rows and sentences. Wrapped lines stay joined. */
function splitSegments(text: string): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  const addBlock = (block: string) => {
    const one = flat(block);
    if (one.length < 4) return;
    for (const raw of splitSentences(one)) {
      const seg = flat(raw.replace(/^[\s>*•\-–—]+/, ""));
      if (seg.length >= 4) out.push(seg);
    }
  };
  const flush = () => {
    if (!buf.length) return;
    addBlock(buf.join(" "));
    buf = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (HEADING_PREFIX.test(line)) {
      flush();
      addBlock(line.replace(HEADING_PREFIX, ""));
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flush();
      addBlock(line);
      continue;
    }
    if (LIST_PREFIX.test(line)) {
      flush();
      buf.push(line.replace(LIST_PREFIX, ""));
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

function makeDate(day: number, month: number, year: number | undefined, text: string): HoldDate | null {
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  return { day, month, year, key: `${year ?? "*"}-${pad(month)}-${pad(day)}`, text: flat(text) };
}

export function parseHoldDate(text: string): HoldDate | null {
  let m = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(text);
  if (m) {
    const d = makeDate(Number(m[3]), Number(m[2]), Number(m[1]), m[0]);
    if (d) return d;
  }
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_ALT})\\b\\.?(?:\\s*[,-]?\\s*(\\d{4}))?`, "i").exec(text);
  if (m) {
    const d = makeDate(Number(m[1]), MONTHS[m[2]!.toLowerCase()] ?? 0, m[3] ? Number(m[3]) : undefined, m[0]);
    if (d) return d;
  }
  m = new RegExp(`\\b(${MONTH_ALT})\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*:\\d)(?:\\s*,?\\s*(\\d{4}))?`, "i").exec(text);
  if (m) {
    const d = makeDate(Number(m[2]), MONTHS[m[1]!.toLowerCase()] ?? 0, m[3] ? Number(m[3]) : undefined, m[0]);
    if (d) return d;
  }
  m = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(text);
  if (m) {
    let day = Number(m[1]);
    let month = Number(m[2]);
    if (month > 12 && day <= 12) [day, month] = [month, day];
    let year = m[3] ? Number(m[3]) : undefined;
    if (year !== undefined && year < 100) year += 2000;
    const d = makeDate(day, month, year, m[0]);
    if (d) return d;
  }
  return null;
}

function datePatterns(d: HoldDate): RegExp[] {
  const y = d.year ? String(d.year) : "\\d{4}";
  const ySuffix = d.year ? `(?:\\s*,?\\s*${d.year})?` : `(?:\\s*,?\\s*${y})?`;
  const month = MONTH_PATTERN[d.month]!;
  return [
    new RegExp(`\\b${y}-0?${d.month}-0?${d.day}\\b`, "i"),
    new RegExp(`\\b0?${d.day}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${month}\\b\\.?${ySuffix}`, "i"),
    new RegExp(`\\b${month}\\b\\.?\\s+0?${d.day}(?:st|nd|rd|th)?\\b(?!\\s*:\\d)${ySuffix}`, "i"),
    new RegExp(`\\b0?${d.day}/0?${d.month}(?:/${y})?\\b`, "i"),
    new RegExp(`\\b0?${d.month}/0?${d.day}(?:/${y})?\\b`, "i"),
  ];
}

function termMatches(term: { test: RegExp }, segment: string): Array<{ index: number; end: number }> {
  const re = new RegExp(term.test.source, `${term.test.flags.replace(/g/g, "")}g`);
  const out: Array<{ index: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment))) {
    out.push({ index: m.index, end: m.index + m[0].length });
    if (!m[0].length) re.lastIndex++;
  }
  return out;
}

/** Hold wording a text names: a hold phrase with a date and a bound ("until …", "pending …"). */
export function findHolds(text: string): Hold[] {
  const out = new Map<string, Hold>(); // not state: local to this call and returned
  for (const segment of splitSegments(text)) {
    const date = parseHoldDate(segment);
    const candidates: Array<{ term: (typeof HOLD_TERMS)[number]; index: number; end: number }> = [];
    for (const term of HOLD_TERMS) {
      for (const m of termMatches(term, segment)) candidates.push({ term, ...m });
    }
    for (const candidate of candidates) {
      const term = candidate.term;
      const prefix = segment.slice(0, candidate.index);
      if (NEGATED_BEFORE.test(prefix)) continue;
      if (ENDED_AFTER.test(segment)) continue;
      if ((term.key === "waiting" || term.key === "pending") && ENDED_PROGRESSIVE_BEFORE.test(prefix)) continue;
      // The bound word must follow the hold word closely (it may overlap it, as in "pending the owner's sign-off").
      const boundRe = new RegExp(BOUND_WORD.source, "gi");
      let bound: RegExpExecArray | null = null;
      let bm: RegExpExecArray | null;
      while ((bm = boundRe.exec(segment))) {
        const overlaps = bm.index >= candidate.index && bm.index <= candidate.end && bm.index + bm[0].length >= candidate.end;
        const after = bm.index >= candidate.end;
        // A dated hold may also open with its bound ("Until 18 Dec, the server is read-only").
        const beforeDateBound = !!date && bm.index < candidate.index && /^(?:until|till|pending|awaiting)$/i.test(bm[0].trim());
        if (!overlaps && !after && !beforeDateBound) continue;
        const gap = after || overlaps ? segment.slice(candidate.end, bm.index) : segment.slice(bm.index + bm[0].length, candidate.index);
        const gapWords = gap.trim() ? gap.trim().split(/\s+/).length : 0;
        if (gapWords <= (beforeDateBound ? 8 : 4)) {
          bound = bm;
          break;
        }
        if (bm.index >= candidate.end) break;
      }
      if (!bound) continue;
      const target = segment.slice(bound.index + bound[0].length);
      const boundText = !date ? target.slice(0, 160) : "";
      const boundTokens = boundText ? [...new Set(tokenize(boundText))] : [];
      if (!date) {
        if (boundTokens.length < 2) continue;
        // Without a date, an ordinary technical sentence ("waiting for checks", "waiting via X when Y") is not a
        // named hold: what directly follows the bound word must be something a person or ticket ends. A passing
        // citation later in the sentence (such as a ticket number in parentheses) does not count.
        const enderWindow = target.trim().split(/\s+/).slice(0, 6).join(" ");
        if (!HOLD_ENDER_PATTERNS.some((re) => re.test(enderWindow))) continue;
      }
      const phrase = segment.length > 220 ? `${segment.slice(0, 217)}...` : segment;
      const key = `${term.key}|${date ? date.key : boundTokens.slice(0, 8).join(" ")}`;
      if (!out.has(key)) out.set(key, { key, phrase, date, termPatterns: [term.test], boundTokens });
      break;
    }
  }
  return [...out.values()];
}

/** The first passage of text that carries the hold, or null. Term and date/bound words must share one passage. */
function matchingSegment(text: string, hold: Hold): string | null {
  for (const raw of splitSegments(text)) {
    const seg = raw.toLowerCase();
    if (!hold.termPatterns.some((re) => re.test(seg))) continue;
    if (hold.date) {
      if (datePatterns(hold.date).some((re) => re.test(seg))) return raw;
      continue;
    }
    if (!hold.boundTokens.length) continue;
    const tokens = new Set(tokenize(seg));
    const hits = hold.boundTokens.filter((t) => tokens.has(t)).length;
    if (hits >= Math.max(2, Math.ceil(hold.boundTokens.length * 0.8))) return raw;
  }
  return null;
}

export function matchesHold(text: string, hold: Hold): boolean {
  return matchingSegment(text, hold) !== null;
}

function excerpt(one: string, hold: Hold): string {
  if (one.length <= 180) return one;
  let at = -1;
  for (const re of hold.termPatterns) {
    const m = new RegExp(re.source, "i").exec(one);
    if (m && (at < 0 || m.index < at)) at = m.index;
  }
  if (at < 0) at = 0;
  const start = Math.max(0, at - 60);
  const end = Math.min(one.length, at + 120);
  return `${start > 0 ? "…" : ""}${one.slice(start, end)}${end < one.length ? "…" : ""}`;
}

/** Every place in a company that still carries the hold wording. */
export async function findHoldPlaces(db: Db, companyId: string, holds: Hold[]): Promise<HoldMatches[]> {
  if (!holds.length) return holds.map((hold) => ({ hold, places: [] }));
  const [co, agentRows, noteRows, ticketRows, wikiRows] = await Promise.all([
    db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId)),
    db.select({ id: agents.id, name: agents.name, role: agents.role, retiredAt: agents.retiredAt, instructions: agents.instructions }).from(agents).where(eq(agents.companyId, companyId)),
    db.select({ id: agentNotes.id, agentId: agentNotes.agentId, title: agentNotes.title, text: agentNotes.text, why: agentNotes.why }).from(agentNotes).where(eq(agentNotes.companyId, companyId)),
    db.select({ id: tickets.id, number: tickets.number, title: tickets.title, body: tickets.body, stateNote: tickets.stateNote, plan: tickets.plan, ceoPlan: tickets.ceoPlan }).from(tickets).where(and(eq(tickets.companyId, companyId), ne(tickets.systemState, "done"))),
    db.select({ slug: wikiPages.slug, title: wikiPages.title, body: wikiPages.body }).from(wikiPages).where(and(eq(wikiPages.companyId, companyId), isNull(wikiPages.deletedAt))),
  ]);
  const prefix = co[0]?.prefix ?? null;
  const agentById = new Map(agentRows.map((a) => [a.id, a]));
  type Source = { kind: HoldPlace["kind"]; id: string; label: string; text: string };
  const sources: Source[] = [];
  for (const a of agentRows) if (!a.retiredAt && a.instructions?.trim()) sources.push({ kind: "instructions", id: a.id, label: `Agent instructions — ${a.name}`, text: a.instructions });
  for (const n of noteRows) {
    const who = agentById.get(n.agentId);
    const label = `${who?.role === "ceo" ? "CEO note" : `${who?.name ?? "Agent"} note`} — "${n.title}"`;
    sources.push({ kind: "note", id: n.id, label, text: [n.title, n.text, n.why].filter(Boolean).join("\n") });
  }
  for (const t of ticketRows) {
    const ref = ticketRef(prefix, t.number) ?? t.id.slice(0, 8);
    if (t.body?.trim()) sources.push({ kind: "ticket", id: `${t.id}:body`, label: `Ticket ${ref} description — "${t.title}"`, text: t.body });
    if (t.stateNote?.trim()) sources.push({ kind: "ticket", id: `${t.id}:note`, label: `Ticket ${ref} state note — "${t.title}"`, text: t.stateNote });
    if (t.plan?.trim()) sources.push({ kind: "plan", id: `${t.id}:plan`, label: `Plan on ${ref} — "${t.title}"`, text: t.plan });
    if (t.ceoPlan?.trim()) sources.push({ kind: "plan", id: `${t.id}:ceo`, label: `CEO plan on ${ref} — "${t.title}"`, text: t.ceoPlan });
  }
  for (const p of wikiRows) if (p.body?.trim() || p.title?.trim()) sources.push({ kind: "wiki", id: p.slug, label: `Wiki page — "${p.title}" (${p.slug})`, text: `${p.title}\n${p.body}` });

  return holds.map((hold) => {
    const seen = new Set<string>();
    const places: HoldPlace[] = [];
    for (const s of sources) {
      if (seen.has(`${s.kind}:${s.id}`)) continue;
      const seg = matchingSegment(s.text, hold);
      if (!seg) continue;
      seen.add(`${s.kind}:${s.id}`);
      places.push({ kind: s.kind, id: s.id, label: s.label, snippet: excerpt(seg, hold) });
    }
    return { hold, places };
  });
}

const KIND_HEADING: Record<HoldPlace["kind"], string> = {
  instructions: "Agent instructions",
  note: "CEO notes",
  ticket: "Tickets (descriptions and state notes)",
  plan: "Plans",
  wiki: "Wiki pages",
};
const KIND_ORDER: HoldPlace["kind"][] = ["instructions", "note", "ticket", "plan", "wiki"];

const WAKE_NOTE_MAX = 8000;

function wakeNote(who: string, found: HoldMatches[]): string {
  const total = found.reduce((n, f) => n + f.places.length, 0);
  const lines = [
    `${who} may have ended a hold, but the old hold wording still appears in ${total} place${total === 1 ? "" : "s"}. Check whether the hold is over, then clear or update them so agents stop treating owner-approved work as on hold.`,
    "",
  ];
  const entries: Array<{ text: string; places: number }> = [];
  for (const f of found) {
    entries.push({ text: `Hold: "${f.hold.phrase}"${f.hold.date ? ` (date: ${f.hold.date.text})` : ""}`, places: 0 });
    for (const kind of KIND_ORDER) {
      const places = f.places.filter((p) => p.kind === kind);
      if (!places.length) continue;
      entries.push({ text: `${KIND_HEADING[kind]}:`, places: 0 });
      for (const p of places) entries.push({ text: `- ${p.label}: "${p.snippet}"`, places: 1 });
    }
    entries.push({ text: "", places: 0 });
  }
  const footer = "This note is sent once for this hold wording.";
  const reserve = 400; // room for the footer and the "and N more places" line
  let used = lines.join("\n").length;
  let cut = false;
  let omitted = 0;
  for (const e of entries) {
    if (cut || used + 1 + e.text.length > WAKE_NOTE_MAX - reserve) {
      cut = true;
      omitted += e.places;
      continue;
    }
    lines.push(e.text);
    used += 1 + e.text.length;
  }
  if (omitted > 0) {
    lines.push(`and ${omitted} more place${omitted === 1 ? "" : "s"} not listed here: search agent instructions, CEO notes, open ticket descriptions and state notes, plans and wiki pages for the hold's words to find them.`);
  }
  lines.push(footer);
  return lines.join("\n").slice(0, WAKE_NOTE_MAX);
}

export type StaleHoldAction = "sign-off" | "plan approval" | "approval";

export type StaleHoldInput = {
  companyId: string;
  trigger: { action: StaleHoldAction; ticketId?: string | null; cardTitle?: string | null };
  texts: Array<string | null | undefined>;
  wake?: (w: { agentId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;
  now?: Date;
};

async function triggerText(db: Db, input: StaleHoldInput): Promise<{ who: string; ticketId: string | null }> {
  const noun = input.trigger.action === "sign-off" ? "sign-off" : input.trigger.action === "plan approval" ? "approval of the plan" : "approval";
  if (input.trigger.ticketId) {
    const [row] = await db
      .select({ title: tickets.title, number: tickets.number, prefix: companies.ticketPrefix })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(eq(tickets.id, input.trigger.ticketId));
    if (row) return { who: `The owner's ${noun} on ${ticketRef(row.prefix, row.number) ?? row.title} "${row.title}"`, ticketId: input.trigger.ticketId };
  }
  const title = input.trigger.cardTitle?.split("\n")[0]?.trim();
  return { who: `The owner's ${noun}${title ? ` of "${title.slice(0, 120)}"` : ""}`, ticketId: input.trigger.ticketId ?? null };
}

/**
 * Checks the source text for a named hold and, if any stale copy remains elsewhere in the company, wakes the CEO once
 * with the list of places. Holds already reported for this company are not reported again.
 */
export async function notifyStaleHoldWording(db: Db, input: StaleHoldInput): Promise<{ woke: boolean; holds: HoldMatches[] }> {
  const holds = findHolds(input.texts.filter((t): t is string => typeof t === "string" && !!t.trim()).join("\n"));
  if (!holds.length || !input.wake) return { woke: false, holds: [] };
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, input.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  if (!ceo) return { woke: false, holds: [] };
  const prior = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.companyId, input.companyId), eq(activity.kind, HOLD_WAKE_KIND)));
  const done = new Set(prior.map((r) => (r.detail as { key?: unknown } | null)?.key).filter((k): k is string => typeof k === "string"));
  const now = input.now ?? new Date();
  // The once-only key names the source ticket/card and the hold's own words; a dated hold with no year in its text uses
  // the current year so the same wording next year is reported again.
  const sourceKey = input.trigger.ticketId ?? flat(input.trigger.cardTitle ?? "").slice(0, 120);
  const holdKey = (h: Hold) => {
    const dateKey = h.date ? (h.date.year ? h.date.key : `${now.getUTCFullYear()}-${pad(h.date.month)}-${pad(h.date.day)}`) : h.boundTokens.slice(0, 8).join(" ");
    const term = h.key.split("|")[0] ?? h.key;
    return `${sourceKey}|${term}|${dateKey}|${flat(h.phrase).toLowerCase().slice(0, 160)}`;
  };
  const fresh = holds.filter((h) => !done.has(holdKey(h)));
  if (!fresh.length) return { woke: false, holds: [] };
  const sourceTicketId = input.trigger.action === "sign-off" || input.trigger.action === "approval" ? input.trigger.ticketId ?? null : null;
  const found = (await findHoldPlaces(db, input.companyId, fresh))
    .map((f) => {
      if (!sourceTicketId) return f;
      const outside = f.places.filter((p) => !p.id.startsWith(`${sourceTicketId}:`));
      return outside.length ? f : { hold: f.hold, places: [] };
    })
    .filter((f) => f.places.length > 0);
  if (!found.length) return { woke: false, holds: [] };
  const { who, ticketId } = await triggerText(db, input);
  const note = wakeNote(who, found);
  await input.wake({ agentId: ceo.id, reason: STALE_HOLD_WAKE_REASON, note, priority: 2 });
  for (const f of found) {
    await record(db, {
      companyId: input.companyId,
      ticketId,
      kind: HOLD_WAKE_KIND,
      summary: `Told the CEO that ${f.places.length} place${f.places.length === 1 ? "" : "s"} still carry the old hold wording "${f.hold.phrase}"; ${who.charAt(0).toLowerCase()}${who.slice(1)}.`,
      detail: { key: holdKey(f.hold), phrase: f.hold.phrase, date: f.hold.date?.text ?? null, places: f.places.length },
      at: now,
    });
  }
  return { woke: true, holds: found };
}
