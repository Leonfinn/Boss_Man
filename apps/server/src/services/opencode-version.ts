// BOS-3540: the company runner's OpenCode version over time, so a run can be judged by the version that actually
// served it rather than by what the runner reports now (Rex and Dougal). OpenCode 1.x records only a run's last model
// call's tokens over ACP, so an OpenCode run served by 1.x reads low; 2.x counts every call. Judging by the current
// runner would drop the note the instant a 2.x runner replaced a 1.x one, while up to a week of 1.x runs on the card
// still read low, and a rollback would falsely flag 2.x runs.
//
// The history is a `settings` row per runner: an append-only list of version transitions, newest last, bounded at
// MAX_TRANSITIONS. No migration: `settings` is a key/value jsonb table. A run is paired with the transition in force when
// it started, capped at the end of what the history covers; when it predates the history the oldest known version is
// used, so an old run is never guessed complete.
import { eq, like } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { runners, settings } from "../db/schema.js";

/** One step of a runner's OpenCode version history: a whole major version from `at` on. */
export type OpencodeTransition = { major: number; at: string };

/** How many transitions a runner's history keeps (about 1 KB a runner); older steps are dropped. */
export const MAX_TRANSITIONS = 20;

const key = (runnerId: string) => `opencode-version-log:${runnerId}`;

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
 * The major version in force for a runner at `at`, from its history. The oldest known version covers anything before
 * the history begins. A history with no step at or before `at` reads its oldest step, but a step after `at` (a known
 * 2.x runner that has only just been rebuilt) does not make an earlier run complete: a run with no known 1.x/2.x before
 * it (an empty history) is "not known" (0), so it reads low.
 */
export function majorAt(history: readonly OpencodeTransition[], at: Date): number {
  if (!history.length) return 0;
  const t = at.getTime();
  let current: OpencodeTransition = history[0]!;
  if (t < Date.parse(current.at)) return current.major; // before the first known version: read the oldest
  for (const step of history) {
    if (Date.parse(step.at) <= t) current = step;
    else break;
  }
  return current.major;
}

/** Prunes the version history of runners that no longer exist, so a deleted company leaves nothing behind. */
export async function pruneOpencodeHistories(db: Db): Promise<number> {
  const rows = await db.select({ key: settings.key }).from(settings).where(like(settings.key, "opencode-version-log:%"));
  if (!rows.length) return 0;
  const live = new Set((await db.select({ id: runners.id }).from(runners)).map((r) => r.id));
  const stale = rows.map((r) => r.key).filter((k) => !live.has(k.slice("opencode-version-log:".length)));
  if (!stale.length) return 0;
  for (const k of stale) await db.delete(settings).where(eq(settings.key, k));
  return stale.length;
}
