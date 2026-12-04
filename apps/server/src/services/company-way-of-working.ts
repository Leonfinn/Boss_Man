// The company's way of working in a package (BOS-3464): each agent's lasting notes (the agent_notes table, corrections the
// owner gave in chat) and the watchdog's limits. Both travel so a company moved to a new server keeps working the way the
// owner taught it. The package is untrusted: a note is held to the same limits as one the owner saves, and a watchdog
// limit must sit in its allowed range, so nothing here can be wider than the owner's own forms allow.
import { asc, inArray } from "drizzle-orm";
import { z } from "zod";
import { DEFAULT_WATCHDOG, findCredential, readWatchdogSettings, WatchdogSettings } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agentNotes } from "../db/schema.js";
import { checkReviewBy, NOTE_LIMITS } from "./agent-notes.js";

/** The notes file at the package's root. A package made before BOS-3464 has none. */
export const AGENT_NOTES_FILE = "agent-notes.json";
/** Tables beside the settings table that a package carries, by the file that holds each (the settings test reads this list). */
export const CARRIED_TABLES = { agent_notes: AGENT_NOTES_FILE } as const;
/** Most entries read from one file; the rest are counted as skipped, so a package can't make the import chew through a huge list. */
const MAX_ENTRIES = 2000;
const MAX_SKIPPED_LINES = 30;

const SOURCES = ["chat", "ticket", "owner", "request"] as const;

/** One note as the package holds it. The agent is named three ways, so a renamed or swapped folder can't attach it to the wrong agent. */
const NoteEntry = z.object({
  /** The agent's folder name in the package, like reportsTo. */
  agent: z.string().max(120),
  name: z.string().max(80),
  role: z.enum(["ceo", "manager", "worker"]),
  title: z.string().max(1000),
  text: z.string().max(10_000),
  why: z.string().max(10_000),
  source: z.enum(SOURCES).catch("owner"),
  reviewBy: z.string().max(10).nullable().optional().catch(null),
});
export type PackageNote = z.infer<typeof NoteEntry>;
export type ScreenedNote = { slug: string; title: string; text: string; why: string; source: (typeof SOURCES)[number]; reviewBy: string | null };
type PackageAgent = { slug: string; name: string; role: string };

const plain = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const short = (s: string) => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

/** What agent-notes.json holds: every live agent's notes, oldest first, by the agent's folder name, name and role. */
export async function exportAgentNotes(db: Db, team: Array<{ id: string; name: string; role: string }>, agentSlug: Map<string, string>): Promise<PackageNote[]> {
  if (!team.length) return [];
  const rows = await db.select().from(agentNotes).where(inArray(agentNotes.agentId, team.map((a) => a.id))).orderBy(asc(agentNotes.createdAt));
  const out: PackageNote[] = [];
  for (const a of team) {
    for (const n of rows.filter((r) => r.agentId === a.id))
      out.push({ agent: agentSlug.get(a.id)!, name: a.name, role: a.role as PackageNote["role"], title: n.title, text: n.text, why: n.why, source: SOURCES.includes(n.source as never) ? (n.source as PackageNote["source"]) : "owner", reviewBy: n.reviewBy ?? null });
  }
  return out;
}

/**
 * Which of the package's notes can be kept, and a plain line for each one that can't. Pure, so the preview and the apply
 * agree. A note goes only to the package agent with the same name and role (the one in its own folder when two share both);
 * with none, it is skipped, never given to another agent.
 */
export function screenNotes(raw: unknown, agents: PackageAgent[]): { keep: ScreenedNote[]; skipped: string[]; problem: string | null } {
  if (raw === undefined) return { keep: [], skipped: [], problem: null };
  if (!Array.isArray(raw)) return { keep: [], skipped: [], problem: `${AGENT_NOTES_FILE} isn't a list of notes, so no lasting notes came in.` };
  const keep: ScreenedNote[] = [];
  const skipped: string[] = [];
  const perAgent = new Map<string, ScreenedNote[]>(); // lost on restart, harmless because it lives only for this one import call.
  for (const [i, item] of raw.entries()) {
    if (i >= MAX_ENTRIES) {
      skipped.push(`${raw.length - MAX_ENTRIES} more lasting notes were skipped: a package can carry at most ${MAX_ENTRIES}.`);
      break;
    }
    const r = NoteEntry.safeParse(item);
    if (!r.success) {
      skipped.push(`Lasting note ${i + 1} was skipped: it couldn't be read.`);
      continue;
    }
    const n = r.data;
    const label = `Lasting note "${short(n.title)}" for ${short(n.name)}`;
    const same = agents.filter((a) => a.name === n.name && a.role === n.role);
    const owner = same.find((a) => a.slug === n.agent) ?? (same.length === 1 ? same[0] : undefined);
    if (!owner) {
      skipped.push(`${label} was skipped: the package has no ${n.role} called ${short(n.name)}.`);
      continue;
    }
    const title = n.title.trim();
    const text = n.text.trim();
    const why = n.why.trim();
    const tooLong = (["title", "text", "why"] as const).find((k) => n[k].trim().length > NOTE_LIMITS[k]);
    const empty = (["title", "text", "why"] as const).find((k) => !n[k].trim());
    if (empty || tooLong) {
      skipped.push(`${label} was skipped: ${empty ? `its ${empty} is empty` : `its ${tooLong} is over ${NOTE_LIMITS[tooLong!]} characters`}.`);
      continue;
    }
    // Notes are read into every chat and run, so a key in one would be spread through the agent's prompts.
    if (findCredential(`${title}\n${text}\n${why}`)) {
      skipped.push(`${label} was skipped: it looks like it holds a password or key.`);
      continue;
    }
    const mine = perAgent.get(owner.slug) ?? [];
    if (mine.length >= NOTE_LIMITS.count) {
      skipped.push(`${label} was skipped: ${short(n.name)} already has the most notes allowed (${NOTE_LIMITS.count}).`);
      continue;
    }
    if (mine.some((m) => plain(m.title) === plain(title))) {
      skipped.push(`${label} was skipped: ${short(n.name)} already has a note with that title.`);
      continue;
    }
    let reviewBy: string | null = n.reviewBy ?? null;
    try {
      checkReviewBy(reviewBy);
    } catch {
      reviewBy = null;
    }
    const note: ScreenedNote = { slug: owner.slug, title, text, why, source: n.source, reviewBy };
    mine.push(note);
    perAgent.set(owner.slug, mine);
    keep.push(note);
  }
  const shown = skipped.length > MAX_SKIPPED_LINES ? [...skipped.slice(0, MAX_SKIPPED_LINES), `...and ${skipped.length - MAX_SKIPPED_LINES} more notes were skipped.`] : skipped;
  return { keep, skipped: shown, problem: null };
}

/** Writes the kept notes for the new company's agents, inside the import's transaction. */
export async function applyNotes(tx: Db, companyId: string, keep: ScreenedNote[], agentIdOf: (slug: string) => string | undefined) {
  const rows = keep.flatMap((n) => {
    const agentId = agentIdOf(n.slug);
    return agentId ? [{ companyId, agentId, title: n.title, text: n.text, why: n.why, source: n.source, reviewBy: n.reviewBy }] : [];
  });
  if (rows.length) await tx.insert(agentNotes).values(rows);
  return rows.length;
}

/** The plain line the owner reads about the notes that came in. */
export function notesLine(keep: ScreenedNote[]): string | null {
  if (!keep.length) return null;
  const agents = new Set(keep.map((n) => n.slug)).size;
  return `${keep.length} lasting note${keep.length === 1 ? "" : "s"} came in for ${agents} agent${agents === 1 ? "" : "s"}. Agents are told them in every chat and run, so read them on the Agents page and remove any that don't fit.`;
}

/** The limits only: the switch, rehearsal mode and the progress contract are safeguards, which a package may tighten but not loosen. */
const LIMIT_KEYS = (Object.keys(WatchdogSettings.shape) as Array<keyof WatchdogSettings>).filter((k) => k !== "enabled" && k !== "recordOnly" && k !== "progressContract");

/** What company.json's watchdog part holds: the whole setting as the company has it. */
export const exportWatchdog = (stored: unknown): WatchdogSettings => readWatchdogSettings(stored);

/**
 * The watchdog setting a new company starts with, and a line for what came from the package. A limit outside its range
 * keeps the default; recordOnly (the watchdog does nothing but write down what it would do) and a switched-off progress
 * contract are not taken, the same way a switched-off watchdog isn't.
 */
export function screenWatchdog(raw: unknown): { settings: WatchdogSettings; lines: string[] } {
  const settings = { ...DEFAULT_WATCHDOG };
  const lines: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { settings, lines };
  const given = raw as Record<string, unknown>;
  const changed: string[] = [];
  const unreadable: string[] = [];
  for (const k of LIMIT_KEYS) {
    if (given[k] === undefined) continue;
    const r = WatchdogSettings.shape[k].safeParse(given[k]);
    if (!r.success) unreadable.push(k);
    else if (r.data !== DEFAULT_WATCHDOG[k]) {
      (settings as Record<string, unknown>)[k] = r.data;
      changed.push(k);
    }
  }
  if (changed.length) lines.push(`Scrum Master watchdog limits: ${changed.length} came in from the package (${changed.join(", ")}). Check them in Settings → Watchdog.`);
  if (unreadable.length) lines.push(`Scrum Master watchdog limits the package held in a shape Boss Man can't use (${unreadable.join(", ")}) kept their defaults.`);
  if (given.recordOnly === true) lines.push("Kept off: the Scrum Master watchdog's rehearsal mode, where it only writes down what it would do. The package had it on. To change it, use Settings → Watchdog.");
  if (given.progressContract === false) lines.push("Kept on: the progress contract, which asks quiet runs for a status. The package had it switched off. To change it, use Settings → Watchdog.");
  return { settings, lines };
}
