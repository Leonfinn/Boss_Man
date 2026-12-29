// BOS-4576: how long each stage of a server update that also updates the runners took: trial, runner build, drain, swap.
// The times are kept as events on the runner update's hold record (update_holds), so they outlive the hold and a restart.
// The trial and the build start before that record exists, so each is noted in a settings row and copied over when the
// drain opens the record. Best-effort like the rest of the record: a failed note never stalls an update.
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import type { HoldRecord } from "./update-hold-history.js";

/** The last server update's trial: when it went live and when its trial was over. */
export const TRIAL_KEY = "update_stages:trial";
/** When the host last said it was starting a runner build. */
export const BUILD_KEY = "update_stages:build";
/** A trial belongs to the first runner update after it, unless it ended longer ago than this: the owner may press hours later. */
export const TRIAL_LINK_MS = 24 * 60 * 60_000;
/** A build noted longer ago than this never reached a drain (its script was killed), so a later drain is not its end. */
export const BUILD_LINK_MS = 3 * 60 * 60_000;

/** The events' words: read back by updateStages, and shown as they are in Settings under the earlier waits. */
export const STAGE_TEXT = {
  trialFrom: "The server update went live and its trial began",
  trialTo: "The server update's trial ended",
  buildFrom: "The runner image build began",
  drainFrom: "Waiting for running work to finish, so the runners can be switched",
} as const;
const SWITCH = "Began switching the runner of ";
export const switchText = (slug: string) => `${SWITCH}${slug}`;

export type Moment = { at: string; text: string };
type Span = { from: string; to: string | null; minutes: number | null };
export type UpdateStages = { trial: Span | null; build: Span | null; drain: Span | null; swap: Span | null };

const put = (db: Db, key: string, value: object) => db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });

/** Notes a finished trial once: a later pass over the same trial keeps the first end. */
export async function noteTrial(db: Db, from: Date, to: Date): Promise<void> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, TRIAL_KEY));
  if ((row?.value as { from?: string } | undefined)?.from === from.toISOString()) return;
  await put(db, TRIAL_KEY, { from: from.toISOString(), to: to.toISOString() });
}
export const noteBuild = (db: Db, at: Date) => put(db, BUILD_KEY, { from: at.toISOString() });
export const forgetBuild = (db: Db) => db.delete(settings).where(eq(settings.key, BUILD_KEY));

/** What a runner update's record opens with when its drain begins at `at`: the drain, and the build and trial before it. */
export async function openingMoments(db: Db, at: Date): Promise<Moment[]> {
  const rows = await db.select().from(settings).where(inArray(settings.key, [TRIAL_KEY, BUILD_KEY]));
  const value = (key: string) => rows.find((r) => r.key === key)?.value as { from: string; to: string; used?: boolean } | undefined;
  const within = (iso: string, end: number, ms: number) => end - Date.parse(iso) >= 0 && end - Date.parse(iso) <= ms;
  const build = value(BUILD_KEY);
  const trial = value(TRIAL_KEY);
  const out: Moment[] = [];
  const built = !!build && within(build.from, at.getTime(), BUILD_LINK_MS);
  if (trial && !trial.used && within(trial.to, built ? Date.parse(build.from) : at.getTime(), TRIAL_LINK_MS)) {
    out.push({ at: trial.from, text: STAGE_TEXT.trialFrom }, { at: trial.to, text: STAGE_TEXT.trialTo });
    await put(db, TRIAL_KEY, { ...trial, used: true }); // kept, not deleted, so noteTrial doesn't note the same trial again
  }
  if (built) out.push({ at: build.from, text: STAGE_TEXT.buildFrom });
  out.push({ at: at.toISOString(), text: STAGE_TEXT.drainFrom });
  await forgetBuild(db); // used: the next drain has a build of its own, or none
  return out;
}

const span = (from: string | undefined, to: string | null | undefined): Span | null =>
  from ? { from, to: to ?? null, minutes: to ? Math.round((Date.parse(to) - Date.parse(from)) / 6_000) / 10 : null } : null;

/**
 * The four stages of one runner update, or null for a record that isn't one (or is from before these times were kept).
 * A stage that did not happen, has not begun or was not recorded is null; one still going has no end.
 * The drain runs until the LAST runner begins to be switched: with several companies the first is switched while another
 * still works, and that wait is the drain's, not the swap's.
 */
export function updateStages(r: Pick<HoldRecord, "events" | "endedAt">): UpdateStages | null {
  const at = (text: string) => r.events.find((e) => e.text === text)?.at;
  const drainFrom = at(STAGE_TEXT.drainFrom);
  if (!drainFrom) return null;
  const ended = r.endedAt?.toISOString() ?? null;
  // While the hold is on, another runner may still be waiting, so the drain's end is known only once the hold is over.
  const lastSwitch = ended ? r.events.filter((e) => e.text.startsWith(SWITCH)).map((e) => e.at).sort().at(-1) : undefined;
  return {
    trial: span(at(STAGE_TEXT.trialFrom), at(STAGE_TEXT.trialTo)),
    build: span(at(STAGE_TEXT.buildFrom), drainFrom),
    drain: span(drainFrom, lastSwitch ?? ended),
    swap: span(lastSwitch, ended),
  };
}

/** "trial 15 min, runner build 6.2 min, drain 21 min, swap 0.8 min": for a wake or a report. */
export function stagesLine(s: UpdateStages): string {
  const part = (name: string, x: Span | null) => (!x ? `${name} not recorded` : x.minutes === null ? `${name} still going` : `${name} ${x.minutes} min`);
  return [part("trial", s.trial), part("runner build", s.build), part("drain", s.drain), part("swap", s.swap)].join(", ");
}
