// BOS-4238: GitHub refused the second account's token (GIT_CI_TOKEN) as suspended, blocked or revoked (BOS-4230: GitHub
// suspended the account on 11 Dec 2026). Before this, every re-run or cancel the server then made fell back to GIT_TOKEN, the
// owner's own token, which owns the repo and could be locked the same way. Now such a refusal pauses the second account's token
// for CI_TOKEN_PAUSE_MS, makes no call with either token meanwhile, and raises one card to the owner. The pause is a row in
// `settings` (kept across restarts and the blue/green swap), never memory. ci-publish.ts reads it through CiPauseGate.
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { reviewHolds, settings, tickets } from "../db/schema.js";
import { CI_PAUSED, type ActionsRefusal, type CiPauseGate, type CiPauseState } from "./ci-publish.js";
import { clearOwnerTodo, raiseOwnerTodo } from "./decisions.js";
import { saidOf } from "./git-hosts.js";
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
      question: `GitHub refused the second account's token for Boss Man (it said: "${pause.said}"). Boss Man has stopped using that token for re-running and cancelling GitHub checks, and it will not use your own token in its place, so your account is not put at the same risk. GitHub CI is paused: merges that wait for GitHub's checks are held, and Boss Man's own checks still run. Boss Man asks GitHub about the second account again after about ${utc(pause.until)}, or as soon as you give it a new second-account token. You only need to act to get the merges moving sooner. To merge without waiting for GitHub CI at all, turn off "Wait for GitHub CI" in Settings → Server and runner → Limits and checks: merges then go on Boss Man's own check alone.`,
      steps: [
        `On GitHub, sign in as the second account and open its profile page. You should see the account's name and, if GitHub has suspended it, a notice saying so. Answer "${SCREEN_DIFFERENT_OPTION}" instead of going on when the page shows neither. If the account is suspended, contact GitHub Support to ask why and to appeal. (not seen: ${CI_ACCOUNT_DOC}, 2026-12-12)`,
        `To use a different second account instead: on GitHub, add it as a collaborator on the repo with write access and, signed in as it, create a classic token with the scopes repo and workflow. (not seen: ${PAT_DOC}, 2026-12-12)`,
        "In Boss Man open Settings → Secrets, press the Add button, set Name to `Merge gate token (second account)`, paste the new token into the value box and save. Then grant it to the company on the same screen. This card closes itself once the token is granted, and the pause ends with it.",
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
  const prior = await readRow(db, companyId);
  const said = saidOf(refusal.said);
  const until = new Date(now.getTime() + CI_TOKEN_PAUSE_MS);
  const value: PauseRow = { episodeAt: prior?.episodeAt ?? now.toISOString(), until: until.toISOString(), said, ...(refusal.status !== undefined ? { status: refusal.status } : {}), at: now.toISOString() };
  await db.insert(settings).values({ key: rowKey(companyId), value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  await raiseCiPauseCard(db, companyId, { said, until, episodeAt: value.episodeAt });
}

/**
 * The episode is over (a new GIT_CI_TOKEN was granted, or the second account's token worked again after a pause): drops the
 * pause, closes its card and brings forward the end of the merge holds it placed (releaseReadyHolds then starts those merges).
 * Never throws; with no pause row it only reads once.
 */
export async function clearCiPause(db: Db, companyId: string, why: "granted" | "recovered" = "granted"): Promise<void> {
  try {
    const row = await readRow(db, companyId);
    if (!row) return;
    await db.delete(settings).where(eq(settings.key, rowKey(companyId)));
    await clearOwnerTodo(db, ciPauseCardKey(companyId, row.episodeAt), why === "granted" ? "A new second-account token (GIT_CI_TOKEN) was granted: Boss Man uses it again and GitHub CI is no longer paused. Marked done." : "GitHub accepted the second account's token again, so GitHub CI is no longer paused. Marked done.");
    const mine = db.select({ id: tickets.id }).from(tickets).where(eq(tickets.companyId, companyId));
    await db
      .update(reviewHolds)
      .set({ releaseAt: new Date() })
      .where(and(eq(reviewHolds.status, "open"), isNull(reviewHolds.reviewerAgentId), isNull(reviewHolds.reviewRequestId), like(reviewHolds.reason, `${CI_PAUSED}%`), inArray(reviewHolds.ticketId, mine)));
  } catch {
    // The pause ends by itself at its own time.
  }
}

/** The pause as ci-publish.ts reads and writes it for one company (CiTarget.pause). */
export function ciPauseGate(db: Db, companyId: string): CiPauseGate {
  return {
    active: () => activeCiPause(db, companyId),
    mark: (refusal) => pauseCiToken(db, companyId, refusal),
    recovered: () => clearCiPause(db, companyId, "recovered"),
  };
}
