// BOS-3703: the CEO's batch of colleagues' notes.
//
// Colleagues' nudges and state-change wakes (wake-classes.ts CEO_WAKE_TREATMENT "batched") used to start one CEO run each:
// 1,530 runs in the week to 5 Dec, many within two minutes of the one before. They now wait in ONE open wake of reason
// "ceo batch" for the CEO. Its items live in wakes.batch_items (durable, so a restart loses nothing) and its note is
// re-rendered from them after each append, grouped by ticket. The window is fixed from the first item (scheduler.ts), so a
// colleague waits at most one window. This file holds the pure parts: the setting, the item shape and the rendering.
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";

export const CEO_BATCH_REASON = "ceo batch";
/** The settings row (Settings → Limits and checks, "Agents at once"): `{ minutes }`, 0 switches batching off. */
export const CEO_BATCH_SETTING = "ceo_batch";
export const DEFAULT_CEO_BATCH_MINUTES = 5;
export const MAX_CEO_BATCH_MINUTES = 30;
/** Why the open batch is waiting, shown wherever a wake's status reason is. */
export const CEO_BATCH_WAIT_WHY = "gathering colleagues' notes for the CEO";
export const CEO_BATCH_BUSY_WHY = "the CEO has a run going; the batch starts when it ends";

/** One note in the batch. Plain data: it is stored as JSON on the wake. */
export type BatchItem = { reason: string; ticketId: string | null; ticketRef: string | null; ticketTitle: string | null; fromAgent: string | null; note: string; at: string };

/** The real window from the database: the owner's saved number, else the default. Never throws on a bad stored value. */
export async function computeBatchMinutes(db: Db): Promise<number> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, CEO_BATCH_SETTING));
  const m = (row?.value as { minutes?: unknown } | undefined)?.minutes;
  return typeof m === "number" && Number.isFinite(m) && m >= 0 && m <= MAX_CEO_BATCH_MINUTES ? Math.floor(m) : DEFAULT_CEO_BATCH_MINUTES;
}

/** The window in minutes: the owner's saved number, else the default; 0 means off. */
export async function ceoBatchMinutes(db: Db): Promise<number> {
  // Test seam (BOS-4018): the test setup turns the batch window off by default. A globalThis hook, not a vi.mock, so it
  // also holds when the check lane shares a process between test files (vitest's `isolate: false`), where a setup file's
  // vi.mock is not re-applied to later files. A hook that wants the real default calls computeBatchMinutes, never this
  // function, so it cannot recurse back into itself.
  const hook = (globalThis as { __bossmanCeoBatchMinutes?: (db: Db) => Promise<number> }).__bossmanCeoBatchMinutes;
  if (hook) return hook(db);
  return computeBatchMinutes(db);
}

const MAX_ITEM_CHARS = 2000;
/** A block keeps at least this much of its body however long the note is, so its opening and closing tags are never cut off. */
const MIN_BLOCK_CHARS = 200;
const hhmm = (iso: string) => (/T(\d\d:\d\d)/.exec(iso)?.[1] ?? iso);
const UNTRUSTED_BLOCK = /(<untrusted\b[^>]*>\n)([\s\S]*?)(\n<\/untrusted>)/g;

/**
 * One note as it sits under its line in the batch. Text outside an `<untrusted>` block is indented, so a note with blank
 * lines stays one item and cannot pose as the heading of another ticket's group. An `<untrusted>` block (another company's
 * or the web's words, R51; `untrusted()` already stripped any tag inside it) stays whole and at the start of its lines: its
 * opening and closing tags are never indented or cut, and a body over the budget is cut inside the tags. Only a line in a
 * block's body that looks like a group heading or an item line is indented.
 */
export function renderNote(note: string): string {
  let left = MAX_ITEM_CHARS;
  // Every line starts 4 spaces in, except the rest of a line a block's closing tag ends and a line a block's tag opens.
  const outside = (text: string, startsLine: boolean) => {
    const cut = text.slice(0, Math.max(left, 0));
    left -= cut.length;
    if (!cut) return "";
    return (startsLine ? "    " : "") + cut.replace(/\n(?!$)/g, "\n    ");
  };
  const parts: string[] = [];
  let at = 0;
  for (const m of note.matchAll(UNTRUSTED_BLOCK)) {
    parts.push(outside(note.slice(at, m.index), at === 0 || note[at - 1] === "\n"));
    const room = Math.max(left, MIN_BLOCK_CHARS);
    const body = m[2]!.length > room ? `${m[2]!.slice(0, room)}\n[cut: the rest of this block is on the ticket]` : m[2]!;
    left -= Math.min(m[2]!.length, room);
    parts.push(`${m[1]}${body.replace(/^(?=#{1,6} |- \d\d:\d\d )/gm, "    ")}${m[3]}`);
    at = m.index + m[0].length;
  }
  parts.push(outside(note.slice(at), at === 0 || note[at - 1] === "\n"));
  return parts.join("");
}

/**
 * The batch as the CEO reads it: a header line, then one block per ticket (first-mentioned first, items in the order they
 * arrived), then the notes with no ticket. Each note is indented under its line so a note with blank lines stays one item.
 */
export function renderBatch(items: BatchItem[], windowMinutes: number): string {
  const groups = new Map<string, BatchItem[]>(); // not state: local to one call
  for (const it of items) {
    const key = it.ticketId ?? "";
    groups.set(key, [...(groups.get(key) ?? []), it]);
  }
  const order = [...groups.keys()].sort((a, b) => (a === "" ? 1 : 0) - (b === "" ? 1 : 0));
  const blocks = order.map((key) => {
    const list = groups.get(key)!;
    const first = list[0]!;
    const head = key === "" ? "No ticket" : `${first.ticketRef ?? "A ticket"}${first.ticketTitle ? ` "${first.ticketTitle}"` : ""}`;
    const lines = list.map((it) => `- ${hhmm(it.at)} ${it.reason}${it.fromAgent ? ` (${it.fromAgent})` : ""}:\n${renderNote(it.note)}`);
    return [`### ${head}`, ...lines].join("\n");
  });
  const n = items.length;
  return [`${n} ${n === 1 ? "note was" : "notes were"} gathered for you over the last ${windowMinutes} minutes, grouped by ticket. Go through each one and answer or act on it; reply on its ticket.`, ...blocks].join("\n\n");
}

/** How many notes a batch holds; 0 for any other wake. */
export const batchSizeOf = (items: unknown): number => (Array.isArray(items) ? items.length : 0);
