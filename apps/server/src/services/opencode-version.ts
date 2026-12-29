// BOS-3540: the company runner's OpenCode version over time, so a run can be judged by the version that actually
// served it rather than by what the runner reports now (Rex and Dougal). OpenCode 1.x records only a run's last model
// call's tokens over ACP, so an OpenCode run served by 1.x reads low; 2.x counts every call. Judging by the current
// runner would drop the note the instant a 2.x runner replaced a 1.x one, while up to a week of 1.x runs on the card
// still read low, and a rollback would falsely flag 2.x runs.
//
// The history is a `settings` row per runner: an append-only list of version transitions, newest last, bounded at
// MAX_TRANSITIONS. No migration: `settings` is a key/value jsonb table. A run is paired with the transition in force when
// it started; a run that predates the history is "not known" (0), so an old run is never guessed complete.
// A deleted runner's row stays (at most MAX_TRANSITIONS steps, about 1 KB); nothing in the server deletes runners today.
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";

/** One step of a runner's OpenCode version history: a whole major version from `at` on. */
export type OpencodeTransition = { major: number; at: string };

/** One step of a runner's OpenCode store-count history: whether it counts a run's tokens from OpenCode's own store from `at` on (BOS-4508). */
export type OpencodeStoreTransition = { store: boolean; at: string };

/** How many transitions a runner's history keeps (about 1 KB a runner); older steps are dropped. */
export const MAX_TRANSITIONS = 20;

const key = (runnerId: string) => `opencode-version-log:${runnerId}`;
const storeKey = (runnerId: string) => `opencode-store-log:${runnerId}`;

const VALID_TRANSITION = (v: unknown): v is OpencodeTransition =>
  !!v && typeof v === "object" && Number.isInteger((v as OpencodeTransition).major) && (v as OpencodeTransition).major >= 1 && typeof (v as OpencodeTransition).at === "string" && !Number.isNaN(Date.parse((v as OpencodeTransition).at));

/**
 * The major version in a harness version string ("2.4.4", "v2", "1.19.3"): its leading digits, or 0 when it names none.
 * 0 means "not known", never a real major, so a probe hiccup that omits `opencode` cannot pose as a version.
 */
export function opencodeMajor(version: string | null | undefined): number {
  const m = /^v?(\d{1,6})/.exec(version ?? "");
  return m ? Number(m[1]) : 0;
}

/** A runner's OpenCode version history, oldest first; an empty list when none is stored yet. */
export async function opencodeTransitions(db: Db, runnerId: string): Promise<OpencodeTransition[]> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key(runnerId)));
  const list = row?.value as unknown;
  return Array.isArray(list) ? list.filter(VALID_TRANSITION) : [];
}

/**
 * A runner reported `major` for its OpenCode at `at`. Writes a transition only when it differs from the one in force;
 * skips a `major` of 0 (not known), so a transient probe hiccup cannot poison a runner's history.
 */
export async function recordOpencodeMajor(db: Db, runnerId: string, major: number, at = new Date()): Promise<void> {
  if (major < 1) return;
  const list = await opencodeTransitions(db, runnerId);
  const last = list[list.length - 1];
  if (last?.major === major) return;
  const next = [...list, { major, at: at.toISOString() }].slice(-MAX_TRANSITIONS);
  // Upsert: the row may not exist yet.
  await db.insert(settings).values({ key: key(runnerId), value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
}

/**
 * The major version in force for a runner at `at`, from its history. A run before the first recorded step (or with an
 * empty history) is "not known" (0), so it reads low: a step after `at` (a runner first heard from on 2.x) never makes
 * an earlier run complete.
 */
export function majorAt(history: readonly OpencodeTransition[], at: Date): number {
  if (!history.length) return 0;
  const t = at.getTime();
  let current: OpencodeTransition = history[0]!;
  if (t < Date.parse(current.at)) return 0; // before the first known version: not known
  for (const step of history) {
    if (Date.parse(step.at) <= t) current = step;
    else break;
  }
  return current.major;
}

const VALID_STORE_TRANSITION = (v: unknown): v is OpencodeStoreTransition =>
  !!v && typeof v === "object" && typeof (v as OpencodeStoreTransition).store === "boolean" && typeof (v as OpencodeStoreTransition).at === "string" && !Number.isNaN(Date.parse((v as OpencodeStoreTransition).at));

/** A runner's OpenCode store-count history, oldest first; an empty list when none is stored yet. */
export async function opencodeStoreTransitions(db: Db, runnerId: string): Promise<OpencodeStoreTransition[]> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, storeKey(runnerId)));
  const list = row?.value as unknown;
  return Array.isArray(list) ? list.filter(VALID_STORE_TRANSITION) : [];
}

/**
 * BOS-4508: a runner reported at `at` whether it counts OpenCode runs from OpenCode's own store (the
 * `opencode-store-usage` feature in its hello). Writes a transition only when it changes; a runner that never
 * announced it is not counting from the store, so a rollback to an older runner stops the credit for later runs.
 */
export async function recordOpencodeStore(db: Db, runnerId: string, store: boolean, at = new Date()): Promise<void> {
  const list = await opencodeStoreTransitions(db, runnerId);
  const last = list[list.length - 1];
  if (last?.store === store) return;
  // Before the first transition a runner is not counting from the store (the old behaviour): no row needed for false.
  if (!list.length && !store) return;
  const next = [...list, { store, at: at.toISOString() }].slice(-MAX_TRANSITIONS);
  await db.insert(settings).values({ key: storeKey(runnerId), value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
}

/** Whether a runner at `at` counted OpenCode runs from its own store. Before the first recorded step (or empty): false, the old last-call-only count. */
export function storeCountedAt(history: readonly OpencodeStoreTransition[], at: Date): boolean {
  if (!history.length) return false;
  const t = at.getTime();
  let current: OpencodeStoreTransition = history[0]!;
  if (t < Date.parse(current.at)) return false;
  for (const step of history) {
    if (Date.parse(step.at) <= t) current = step;
    else break;
  }
  return current.store;
}
