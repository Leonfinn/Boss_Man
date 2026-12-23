// BOS-4238: GitHub refused the second account's token (GIT_CI_TOKEN) as suspended, blocked or revoked (BOS-4230: GitHub
// suspended the account on 11 Dec 2026). Before this, every re-run or cancel the server then made fell back to GIT_TOKEN, the
// owner's own token, which owns the repo and could be locked the same way. Now such a refusal pauses the second account's token
// for CI_TOKEN_PAUSE_MS, makes no call with either token meanwhile, and raises one card to the owner. The pause is a row in
// `settings` (kept across restarts and the blue/green swap), never memory. ci-publish.ts reads it through CiPauseGate.
import { and, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, settings } from "../db/schema.js";
import { record } from "./activity.js";
import type { ActionsRefusal, CiPauseGate, CiPauseState } from "./ci-publish.js";
import { clearOwnerTodo, raiseOwnerTodo } from "./decisions.js";
import { saidOf, storableText } from "./git-hosts.js";
import { clearPauseDates } from "./review-holds.js";
import { SCREEN_DIFFERENT_OPTION } from "./steps.js";

/** How long the second account's token stays unused after GitHub refused it; then one call asks again. A new grant ends it sooner. */
export const CI_TOKEN_PAUSE_MS = 6 * 60 * 60_000;

const rowKey = (companyId: string) => `ci_token_pause:${companyId}`;
/** One card per refusal episode: the episode starts at the first refusal and ends when a new token is granted. */
export const ciPauseCardKey = (companyId: string, episodeAt: string) => `owner-todo:ci-token-paused:${companyId}:${episodeAt}`;

type PauseRow = { episodeAt: string; until: string; said: string; status?: number; at: string };

async function readRow(db: Db, companyId: string): Promise<PauseRow | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, rowKey(companyId)));
  const v = row?.value as Partial<PauseRow> | undefined;
  return v && typeof v.episodeAt === "string" && typeof v.until === "string" && typeof v.said === "string" ? (v as PauseRow) : null;
}

/** The pause that is on now (its end not yet passed), or null. */
export async function activeCiPause(db: Db, companyId: string, now: Date = new Date()): Promise<(CiPauseState & { episodeAt: string }) | null> {
  const row = await readRow(db, companyId);
  if (!row) return null;
  const until = new Date(row.until);
  if (!(until.getTime() > now.getTime())) return null;
  return { said: row.said, until, episodeAt: row.episodeAt, ...(row.status !== undefined ? { status: row.status } : {}) };
}

const CI_ACCOUNT_DOC = "https://support.github.com/";
const PAT_DOC = "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens";

const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * The owner's one card for a refusal episode, raised once (the key holds the episode's start, and a card keeps its key after
 * it is answered), in plain words: what GitHub said, what stops, what the owner can do. Returns false when it was already
 * raised or can't be. Never throws: a card problem must not stop a merge or the main-CI watcher.
 */
export async function raiseCiPauseCard(db: Db, companyId: string, pause: { said: string; until: Date; episodeAt: string }): Promise<boolean> {
  try {
    const row = await raiseOwnerTodo(db, {
      companyId,
      key: ciPauseCardKey(companyId, pause.episodeAt),
      ofDecisionId: "system",
      question: `GitHub refused the second account's token for Boss Man (it said: "${pause.said}"). Boss Man has stopped using that token for re-running and cancelling GitHub checks, and it will not use your own token in its place, so your account is not put at the same risk. GitHub CI is paused: merges that wait for GitHub's checks are held, and Boss Man's own checks still run. Boss Man asks GitHub about the second account again after about ${utc(pause.until)}, or as soon as you give it a new second-account token. You only need to act to get the merges moving sooner. To merge without waiting for GitHub CI at all, turn off "Wait for GitHub CI" in Settings → Server and runner → Limits and checks: merges then go on Boss Man's own check alone. To stop waiting for GitHub for one project only, press Edit settings next to it on the Projects page, set "GitHub CI" to "Before a release only" or "Off" and press Save: that project's held merges then start again by themselves.`,
      steps: [
        `On GitHub, sign in as the second account and open its profile page. You should see the account's name and, if GitHub has suspended it, a notice saying so. Answer "${SCREEN_DIFFERENT_OPTION}" instead of going on when the page shows neither. If the account is suspended, contact GitHub Support to ask why and to appeal. (not seen: ${CI_ACCOUNT_DOC}, 2026-12-12)`,
        `To use a different second account instead: on GitHub, add it as a collaborator on the repo with write access and, signed in as it, create a classic token with the scopes repo and workflow. (not seen: ${PAT_DOC}, 2026-12-12)`,
        "In Boss Man open Settings → Secrets and scroll to All stored secrets. Open the secret granted under the Variable name `GIT_CI_TOKEN`, paste the new token into Rotate: new value and press Rotate. This card closes itself once the token is changed, and the pause ends with it. A company can hold only one GIT_CI_TOKEN, so rotate it rather than making a new one.",
      ],
      check: 'Check it worked: the next merge that waits for GitHub CI no longer says "GitHub CI is paused" and shows GitHub\'s run.',
      rollback: "Nothing to undo: if you do nothing, Boss Man asks GitHub about the second account again by itself after the time above, and pauses again if GitHub still refuses it.",
    });
    return !!row;
  } catch {
    return false;
  }
}

/**
 * GitHub refused the second account's token as suspended, blocked or revoked: no more calls with it (nor with the owner's) for
 * CI_TOKEN_PAUSE_MS. A refusal after the pause ran out starts another one in the same episode, so the owner's card is the same one.
 */
export async function pauseCiToken(db: Db, companyId: string, refusal: ActionsRefusal, now: Date = new Date()): Promise<void> {
  const said = saidOf(refusal.said);
  const until = new Date(now.getTime() + CI_TOKEN_PAUSE_MS);
  const fresh: PauseRow = { episodeAt: now.toISOString(), until: until.toISOString(), said, ...(refusal.status !== undefined ? { status: refusal.status } : {}), at: now.toISOString() };
  // The first writer's row stands (insert if absent, then read what is there): two refusals at the same moment (the gate's cancel and
  // the main-CI watcher) share one episode, so one card, and the grant that closes it closes the only one.
  await db.insert(settings).values({ key: rowKey(companyId), value: fresh }).onConflictDoNothing();
  const episodeAt = (await readRow(db, companyId))?.episodeAt ?? fresh.episodeAt;
  const value: PauseRow = { ...fresh, episodeAt };
  await db.insert(settings).values({ key: rowKey(companyId), value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  await raiseCiPauseCard(db, companyId, { said, until, episodeAt });
}

const CLEARED_NOTE = {
  granted: "A new second-account token (GIT_CI_TOKEN) was granted: Boss Man uses it again and GitHub CI is no longer paused. Marked done.",
  recovered: "GitHub accepted the second account's token again, so GitHub CI is no longer paused. Marked done.",
  removed: "The second-account token (GIT_CI_TOKEN) was removed, so Boss Man no longer uses it and GitHub CI is no longer paused. Marked done.",
};

/**
 * The episode is over (a new GIT_CI_TOKEN was granted or the grant removed, or the second account's token worked again after a
 * pause): drops the pause, closes its card and ends the date of the merge holds (releaseReadyHolds then starts those merges).
 * Never throws; with no pause row it only reads once.
 */
export async function clearCiPause(db: Db, companyId: string, why: "granted" | "recovered" | "removed" = "granted"): Promise<void> {
  try {
    const row = await readRow(db, companyId);
    if (!row) return;
    await db.delete(settings).where(eq(settings.key, rowKey(companyId)));
    await clearOwnerTodo(db, ciPauseCardKey(companyId, row.episodeAt), CLEARED_NOTE[why]);
    // The date on every open hold of Boss Man's own goes (not only those worded as the pause's: a hold for another wait can carry it);
    // a hold with nothing else left is then released by the next releaseReadyHolds, one that still waits keeps that wait.
    await clearPauseDates(db, companyId);
  } catch {
    // The pause ends by itself at its own time.
  }
}

/** BOS-4265: the activity row kept when the owner's token was used after a refusal Boss Man did not read as a suspension. */
export const CI_TOKEN_FALLBACK_KIND = "ci_token_fallback";
/** One row per distinct wording in this window, so a refusal that repeats on every poll writes no flood. */
export const CI_TOKEN_FALLBACK_DEDUPE_MS = 6 * 60 * 60_000;

/** What happened, so a network fault or a GitHub 5xx is never recorded as a refusal. Status 0: the call got no answer. */
function fallbackWords(status: number | undefined, said: string): { wording: string; happened: string } {
  if (status !== undefined && status > 0) {
    const wording = `HTTP ${status}: ${said || "no words"}`;
    if (status >= 400 && status < 500) return { wording, happened: "GitHub refused the second account's token" };
    return { wording, happened: "GitHub did not refuse the second account's token, but the call failed" };
  }
  if (said) return { wording: `No answer from GitHub: ${said}`, happened: "The call with the second account's token got no answer" };
  return { wording: "GitHub's words were not kept", happened: "The call with the second account's token did not succeed" };
}

// BOS-4598: a cancel that got no answer names the commit (cancelRuns), which would make every commit a new wording.
const sameOnAnyCommit = (wording: string) => wording.replace(/(couldn't read the runs on )[0-9a-f]+/i, "$1a commit");

/**
 * BOS-4265: the call with the second account's token failed, Boss Man did not read it as stopped (BOS-4238: actionsRefusalKind)
 * and is about to use GIT_TOKEN. Writes GitHub's status and words (redacted, cut to 200 characters: saidOf) to the activity log,
 * once per distinct wording per 6 hours, so GitHub's real wording for a suspension is on record the first time it is not matched.
 * The summary starts with them (the CEO's brief cuts a line at 100 characters); `detail` holds all of it, and the CEO reads it
 * with merge_line_records, what "token_fallbacks". Never throws: a recording problem must not stop a merge.
 */
export async function recordCiTokenFallback(db: Db, companyId: string, refusal: ActionsRefusal | null, what: string, now: Date = new Date()): Promise<boolean> {
  try {
    const status = refusal?.status;
    const said = refusal ? saidOf(refusal.said) : "";
    const { wording, happened } = fallbackWords(status, said);
    const notStopped = status !== undefined && status >= 400 && status < 500 ? " It did not read this as a suspension." : "";
    const key = sameOnAnyCommit(wording);
    return await db.transaction(async (tx) => {
      // The look and the write take turns per company, or two identical failures at the same moment each find no row.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ci-token-fallback:${companyId}`}))`);
      const [seen] = await tx
        .select({ id: activity.id })
        .from(activity)
        .where(and(eq(activity.companyId, companyId), eq(activity.kind, CI_TOKEN_FALLBACK_KIND), gte(activity.at, new Date(now.getTime() - CI_TOKEN_FALLBACK_DEDUPE_MS)), sql`${activity.detail}->>'wording' = ${key}`))
        .limit(1);
      if (seen) return false;
      await record(tx as unknown as Db, {
        companyId,
        kind: CI_TOKEN_FALLBACK_KIND,
        summary: `${storableText(wording.slice(0, 110))}. ${happened}, so Boss Man tried GIT_TOKEN to ${what}.${notStopped} Check githubstatus.com for an incident at this time.`,
        detail: { status: status ?? null, said, wording: key, what },
        at: now,
      });
      return true;
    });
  } catch {
    return false;
  }
}

/** The pause as ci-publish.ts reads and writes it for one company (CiTarget.pause). */
export function ciPauseGate(db: Db, companyId: string): CiPauseGate {
  return {
    active: () => activeCiPause(db, companyId),
    mark: (refusal) => pauseCiToken(db, companyId, refusal),
    recovered: () => clearCiPause(db, companyId, "recovered"),
    fellBack: async (refusal, what) => void (await recordCiTokenFallback(db, companyId, refusal, what)),
  };
}
