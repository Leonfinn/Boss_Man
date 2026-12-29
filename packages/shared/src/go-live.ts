// When an after-merge check can be made (BOS-1021): not at merge, but once the merged commit is live on the
// server and, for runner code, once the runners are on an image built from it.
import { criterionText, isAfterMerge, longWatchDays, readCriteria, readVerdicts } from "./acceptance.js";

/**
 * What "Build and update runners" builds from (BOS-1648): the Dockerfiles of the three images it builds (runner,
 * launcher, netguard) and every repository path their COPY lines take in. A path ending in "/" is a folder. Read from
 * the build, not chosen by hand: apps/server/test/runner-build-inputs.test.ts parses the Dockerfiles and fails when
 * this list and their COPY lines differ, so a new COPY can't be missed. Tests, docs and anything else in those
 * folders that no COPY takes in can't change an image, so they don't count.
 */
export const RUNNER_BUILD_INPUTS: readonly string[] = [
  "apps/runner/Dockerfile",
  "apps/runner/package.json",
  "apps/runner/src/",
  "apps/runner/claude-pack/",
  "apps/runner/managed-policy/claude-managed-settings.json",
  "apps/runner/managed-policy/codex-requirements.toml",
  "apps/launcher/Dockerfile",
  "apps/launcher/package.json",
  "apps/launcher/tsconfig.json",
  "apps/launcher/tsconfig.build.json",
  "apps/launcher/src/",
  "apps/netguard/Dockerfile",
  "apps/netguard/netguard.sh",
  "packages/shared/package.json",
  "packages/shared/src/",
  "packages/shared/src/secret-rules.mjs",
  "scripts/check-slot.sh",
  "scripts/scan-added-lines.mjs",
  "scripts/scan-allow.txt",
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
  "NOTICE",
];

/**
 * Files whose change needs the runners rebuilt: RUNNER_BUILD_INPUTS as one pattern. The same rule as RUNNER_PATHS in
 * scripts/host-deployer.sh and needs_runner in scripts/deploy.sh (tests keep the three equal).
 */
export const RUNNER_CODE_PATHS = new RegExp(`^(${RUNNER_BUILD_INPUTS.map((p) => (p.endsWith("/") ? p : `${p}$`).replace(/\./g, "\\.")).join("|")})`);

/**
 * True when any of the changed files is runner code that ships in the runner image. Tests and test config under
 * apps/runner (or packages/shared) are not: the image copies only src, so a rebuild carries nothing from them
 * (BOS-1693: BOS-1641, a merge-check fix that changed runner tests, held ~35 merges waiting for a rebuild that
 * would have changed nothing). Deliberately narrower than RUNNER_PATHS in the deploy scripts: those decide whether
 * to rebuild, where an extra rebuild is harmless; this decides whether to wait for one, where a needless wait hangs.
 */
export const touchesRunnerCode = (paths: readonly string[]): boolean => paths.some((p) => RUNNER_CODE_PATHS.test(p) && !NO_DEPLOY_PATHS.test(p));

/**
 * The runner-update path (BOS-1467): the script the "Build and update runners" press runs. Runners are built only from
 * the version the server runs, so a fix to it does nothing until the server runs it.
 */
export const RUNNER_UPDATE_PATHS = /^scripts\/update-runner\.sh$/;

/** True when any of the changed files is on the runner-update path. */
export const touchesRunnerUpdate = (paths: readonly string[]): boolean => paths.some((p) => RUNNER_UPDATE_PATHS.test(p));

/**
 * Files that never go live through a server deploy or a runner rebuild (BOS-1609): tests, docs and CI workflows. They
 * take effect the moment they are on main (the merge gate and CI read them from the tree they check). Deliberately
 * narrow: scripts, configs and anything else count as needing a deploy. Markdown counts only at the repository root
 * (README.md, CLAUDE.md, ...) and under docs/: a .md inside an app (apps/runner/claude-pack, skills) can ship in an image.
 * A package's vitest config only steers its tests (BOS-1693).
 */
export const NO_DEPLOY_PATHS = /(^|\/)(test|tests|__tests__)\/|\.test\.[a-z]+$|^docs\/|^[^/]+\.md$|^\.github\/|(^|\/)vitest\.(config|workspace)\.[cm]?[jt]s$/;

/** True when the file list is known, non-empty, and every file is a test, a doc or CI: the merge needs no deploy. */
export const deploysNothing = (paths: readonly string[]): boolean => paths.length > 0 && paths.every((p) => NO_DEPLOY_PATHS.test(p));

/**
 * Files the owner must approve before a change to them merges (BOS-1094, widened by BOS-1100). A diff that touches one is
 * held at high risk, so the owner's sign-off is needed whatever the card says.
 *
 * The merge gate itself (scripts/check-all.sh) and the pieces it runs from the branch's own tree to decide what it
 * checks and whether the run passed: the shell lint and shell tests, the thread budget that sizes a run, the
 * migration lint, the in-memory state check, and the two checks that can fail a run outright (memory ceiling and
 * skipped tests). A branch that edits one of these can weaken the gate that is about to merge it, so each needs the
 * owner's eyes. CLAUDE.md is here because it sets the rules the team works by (the full-check and test rules): a
 * change to it changes what "before you hand work in" means, so the owner approves it too.
 *
 * scripts/check-quick.sh is deliberately not here: it is the quick gate an agent runs before review, and the merge
 * gate always runs the full check (check-all.sh) whatever it says, so changing it cannot merge unreviewed code.
 */
export const OWNER_APPROVED_PATHS: readonly string[] = [
  "scripts/check-all.sh",
  "scripts/check-shell.sh",
  "scripts/test-shell.sh",
  "scripts/check-threads.mjs",
  "scripts/check-in-memory-state.mjs",
  "scripts/lint-migrations.mjs",
  "scripts/check-mem-guard.mjs",
  "scripts/check-no-skips.mjs",
  "CLAUDE.md",
];

/** The owner-approved files among the changed ones. */
export const ownerApprovedFiles = (paths: readonly string[]): string[] => paths.filter((p) => OWNER_APPROVED_PATHS.includes(p));

/**
 * What a merged ticket's after-merge checks still wait for: the server deploy, the runner rebuild, or both; or,
 * for a company Boss Man's server doesn't put live (BOS-1345), its CEO marking the ticket live ("own").
 */
export type GoLiveWait = "server" | "runner" | "both" | "own" | "later";

/** Plain words for the board: what "waiting for go-live" is waiting for. */
export const goLiveWaitWords = (w: GoLiveWait): string =>
  w === "own"
    ? "waiting for go-live: the CEO to mark it live (this company puts its own work live)"
    : w === "both"
      ? "waiting for go-live: the server update and the runner rebuild"
      : w === "runner"
        ? "waiting for go-live: the runner rebuild"
        : w === "later"
          ? "waiting for go-live: the later commits to be merged (the recorded merge is already live)"
          : "waiting for go-live: the server update";

/**
 * BOS-3681: the runner's answer to "does this ticket's branch have commits past its recorded merge that aren't merged?".
 * `head` is the branch tip; null when the runner can't tell (no branch, no runner, an error), never assumed false.
 */
export type LaterCommits = { later: boolean; head: string };

/**
 * BOS-3681: what the go-live line says when a ticket's recorded merge is live but its branch has commits past it that
 * aren't merged (a reopened ticket whose new work hasn't landed, BOS-3415). "yes" would be wrong: the merge is live,
 * the later commits are not. Names both shas, so the CEO can tell which part is live and which branch head is not.
 */
export const partlyLiveWords = (merged: string, head: string): string =>
  `partly live: ${merged.slice(0, 8)} is live; later commits (head ${head.slice(0, 8)}) are not merged`;

/** How long a ticket may wait before the watchdog looks at it again (nobody may have deployed). */
export const GO_LIVE_WAIT_MAX_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * BOS-1636: a merged ticket parked in Blocked only for its after-merge (live) check, whether it still waits for the
 * server update or runner rebuild (goLiveWait) or the merge is already live and an agent or the owner's card has the
 * check. It is not stuck, so the board shows it in its own lane and the "N blocked" counts leave it out. The one rule;
 * the server's SQL twin is liveCheckWaitSql (services/go-live-note.ts).
 */
/**
 * BOS-1907: the lane is "Merged, watching". It holds a ticket with a merge in Blocked, and also one still in In progress
 * (merged before this change; it never counts toward a limit either), and a split-out check ticket (checksCriterion) whose
 * parent is merged and not cancelled (`checksParentMerged`, set by the server from the parent link; BOS-2417: a parent
 * closed at go-live leaves its check in the lane).
 */
// DR-080 step B (BOS-3110): the lane is the stored "watching" state, read directly. The derived copies (isLiveCheckWait,
// inWatch, the SQL twin liveCheckWaitSql) are gone: Boss Man puts a ticket in Watching and takes it out.

/**
 * BOS-2934: which count of the "Merged, watching" lane a card is in. "go-live": merged, and it (or, for a check ticket,
 * its build) still waits for the server update or runner rebuild, so a held update reads as one. "watching": live, its
 * after-merge check running. Null for a card not in the lane, and for a check ticket whose build is itself still in the
 * lane (`countedWithParent`): the build's card counts that watch, so one watch is one entry.
 */
export type WatchGroup = "go-live" | "watching";
export const watchGroup = (t: { systemState: string; goLiveWaiting?: boolean | null; countedWithParent?: boolean | null }): WatchGroup | null =>
  t.systemState !== "watching" || t.countedWithParent ? null : t.goLiveWaiting ? "go-live" : "watching";

/** BOS-1907: days a merged ticket is watched when the agent gave no end date for an open-ended event. */
export const WATCH_DEFAULT_DAYS = 14;
/** BOS-2863: days an event check (a criterion that waits on a future event, eventWatchPhrase) is watched after go-live, then it closes itself. */
export const EVENT_WATCH_DAYS = 7;
/** BOS-2863: the result Boss Man writes on an event criterion whose event never came before the end date. Not a fail. */
export const EVENT_WATCH_NOT_OBSERVED = `not observed in ${EVENT_WATCH_DAYS} days; covered by the merged tests`;
/** BOS-2863: hours before the end date the assignee is woken once, so a real reading can still be reported. */
export const EVENT_WATCH_WARN_HOURS = 24;
/** BOS-2863: when an event check ends: the date an author gave, else EVENT_WATCH_DAYS after go-live (the merge when none was recorded). */
export function eventWatchEndsAt(t: { watchUntil?: Date | string | null; liveAt?: Date | string | null; mergedAt?: Date | string | null }): Date | null {
  if (t.watchUntil) return new Date(t.watchUntil);
  const from = t.liveAt ?? t.mergedAt;
  return from ? new Date(new Date(from).getTime() + EVENT_WATCH_DAYS * 24 * 60 * 60 * 1000) : null;
}
/**
 * DR-080 (BOS-3108): when a duration watch ("over 3 days live", "a week on") ends, so it no longer watches for ever: the
 * latest of the date the agent set, go-live + its length + a day, and go-live + WATCH_DEFAULT_DAYS. Null before go-live
 * (or the merge, when no go-live was recorded).
 */
export function durationWatchEndsAt(t: { watchUntil?: Date | string | null; liveAt?: Date | string | null; mergedAt?: Date | string | null }, days: number): Date | null {
  const from = t.liveAt ?? t.mergedAt;
  if (!from) return null;
  const at = new Date(from).getTime();
  const ends = Math.max(at + (days + 1) * 24 * 60 * 60 * 1000, at + WATCH_DEFAULT_DAYS * 24 * 60 * 60 * 1000, t.watchUntil ? new Date(t.watchUntil).getTime() : 0);
  return new Date(ends);
}
/** DR-080: the result Boss Man writes on a duration watch that ended with nothing reported. Not a fail. No . ; or , (one verdict). */
export const DURATION_WATCH_NOT_OBSERVED = "nothing reported by the end of the watch and covered by the merged tests";
/**
 * BOS-4269: "not observed" is a pass only for a criterion whose reading an agent can take from the runner or a live page.
 * A criterion that needs the OWNER to show a reading (the owner's paste of a readout, a screenshot they send, a figure
 * they measure and quote on the ticket) never counts as passed just because the watch ran out: it stays "not reported"
 * and its assignee or the CEO is woken to get the reading. So a watch end asks this first.
 *
 * Narrow on purpose: it names the owner's own reading (a paste, a screenshot, a figure they measured, words "quoted on
 * the ticket") or a measured quantity compared with a limit (a count, figure, growth or rate at or under a number, or
 * low/high/small enough), not every positive check. An operational event check ("the update card closes by itself",
 * "the note names the commit", "the footer shows the version number") an agent can see for itself, so it still ends as
 * not observed. Worded from the ticket's own repro on BOS-3415, where "the owner's paste of the readout is quoted on
 * the ticket" was written "3 pass: not observed in 7 days" over a card whose only answer timed out. BOS-4626 narrowed
 * the measured-quantity branch after bare "number", "count" and "stays under" caught ordinary operational checks.
 */
const OWNER_READING = /\b(?:owner(?:'s|s')?\s+(?:own\s+)?(?:paste|screenshot|screen\s?shot|photo|figures?|numbers?|counts?|readout|reading|measurements?)|paste[sd]?\b|screenshot|screen\s?shot|quoted on the ticket|(?:count|figure|number|reading|measurement|readout|growth|usage|size|total|average|rate)s?\b[^.;\n]{0,40}?\b(?:stays?|remains?|is|are|rises?|drops?|falls?|grows?|climbs?)\s+(?:(?:at|to|within|under|below|above|around|about)\s+)?(?:at\s+most\s+|at\s+least\s+|no\s+more\s+than\s+|no\s+less\s+than\s+)?(?:\d|low enough|high enough|small enough)|(?:stays?|remains?)\s+(?:at\s+most\s+|at\s+least\s+|no\s+more\s+than\s+|no\s+less\s+than\s+)?(?:under|below|above|within)\s+\d)\b/i;
export function needsOwnerReading(text: string): boolean {
  return OWNER_READING.test(text);
}

/**
 * BOS-4269: owner card answers that say the check did not work, so the criterion can never be written as a pass at watch
 * end even if the card has closed. A timeout ("took too long", "timed out"), "same result", "still wrong" and the like all
 * mean no reading was taken. Narrow on purpose: ordinary phrases like "no change", "still shows" or "not working" do not
 * fail a criterion, and event-check-end applies this only to the criteria the answered card itself covers.
 */
const FAIL_SHAPED_ANSWER = /\b(?:timed?\s*out|timeout|took too long|same (?:result|thing|error)|still (?:wrong|broken|failing|fails|the same)|not fixed|didn'?t work|doesn'?t work|remains broken)\b/i;
export function failShapedOwnerAnswer(text: string): boolean {
  return FAIL_SHAPED_ANSWER.test(text);
}
/**
 * BOS-3119: the Merged lane's two counts, from the lane's own cards and the Board's rule (watchGroup), so a reported count
 * matches the lane the owner reads. One watch is one entry: a check ticket whose build is itself in the lane counts with the
 * build. `passes` is the Board's filter (search, feature), so the figure follows what is shown; omitted, every card counts.
 */
export function mergedLaneCounts<T extends MergedLaneCard>(tickets: readonly T[], passes: (t: T) => boolean = () => true): { goLive: number; watching: number } {
  const counted = tickets.filter(passes);
  return { goLive: counted.filter((t) => watchGroup(t) === "go-live").length, watching: counted.filter((t) => watchGroup(t) === "watching").length };
}
export type MergedLaneCard = { systemState: string; mergeCommit?: string | null; checksParentMerged?: boolean | null; goLiveWaiting?: boolean | null; countedWithParent?: boolean | null };
/** BOS-2288: events Boss Man knows that can wake a ticket in "Merged, watching" (set_ticket_state watch_trigger). */
export const WATCH_TRIGGERS = ["gate_ci_failed", "github_main_failed", "host_script_live", "server_update", "runner_update"] as const;
export type WatchTrigger = (typeof WATCH_TRIGGERS)[number];

/**
 * BOS-3111 (DR-080 C): which event key (`eventKey` of a watch's words) is fired by which existing trigger. An update here
 * is a server update unless the words say runner. Keys with no entry ("release", "install", "beta release", "stuck
 * alert") have no firing point yet: they are listed as unmapped, never guessed.
 */
const EVENT_KEY_TRIGGER: Record<string, WatchTrigger> = {
  update: "server_update",
  "next update": "server_update",
  "runner update": "runner_update",
  "next runner update": "runner_update",
  "runner rebuild": "runner_update",
  "next runner rebuild": "runner_update",
};

/** The trigger that fires `key`: a trigger's own name, a known event key, or null (no source). */
export function triggerForEventKey(key: string): WatchTrigger | null {
  if ((WATCH_TRIGGERS as readonly string[]).includes(key)) return key as WatchTrigger;
  return EVENT_KEY_TRIGGER[key] ?? null;
}
/** BOS-2288: a watch that names no trigger is re-read once a day (schedule_check, this many times at most). */
export const WATCH_DAILY_CHECKS = 14;
/** BOS-1907: the furthest ahead an agent may set a watch's end date. */
export const WATCH_MAX_DAYS = 60;

/**
 * When a merged ticket's watch ends: the date the agent recorded, else WATCH_DEFAULT_DAYS after go-live (or after the merge
 * when no go-live was recorded; existing rows have neither a watch date nor a go-live time). Null for a ticket that never merged.
 */
export function watchEndsAt(t: { watchUntil?: Date | string | null; liveAt?: Date | string | null; mergedAt?: Date | string | null }): Date | null {
  if (t.watchUntil) return new Date(t.watchUntil);
  const from = t.liveAt ?? t.mergedAt;
  return from ? new Date(new Date(from).getTime() + WATCH_DEFAULT_DAYS * 24 * 60 * 60 * 1000) : null;
}

/** Fields needed to compute the Board's watch end for a ticket or its merged build (BOS-3949). */
export type WatchEndTicket = {
  mergeCommit?: string | null;
  noCode?: boolean | null;
  watchUntil?: Date | string | null;
  liveAt?: Date | string | null;
  mergedAt?: Date | string | null;
  /** BOS-4626: the criteria let the Board use the same watch-end rule as the sweep (7-day event, 14-day duration floor). */
  acceptanceCriteria?: unknown;
  /** BOS-4626: reported verdicts let the Board skip criteria the sweep no longer watches. */
  stateNote?: string | null;
  /** BOS-4626: 0-based indexes of after-merge criteria tied to an open check ticket, which the build sweep skips. */
  skipCriteria?: ReadonlySet<number>;
};

export type WatchEnd = { endsAt: Date | null; explicit: boolean };

/**
 * BOS-4626: one rule for "approved work landed": a code merge (mergeCommit) or a no-code ticket whose work landed with a
 * recorded merge time (mergedAt). Shared by the watch end, the Board, the sweep, watching state and the watch tools so
 * they cannot disagree.
 */
export type LandedTicket = { mergeCommit?: string | null; noCode?: boolean | null; mergedAt?: Date | string | null };
export function hasLanded(t: LandedTicket | null | undefined): boolean {
  return !!t && (!!t.mergeCommit || (t.noCode === true && !!t.mergedAt));
}

const landedWatch = (t: WatchEndTicket): boolean => hasLanded(t);

/**
 * BOS-4626: the real end of a watch, using the same rules as the end sweep: a duration criterion ends at the latest of
 * its named length plus a day, 14 days after go-live and any recorded watchUntil; every other criterion ends 7 days
 * after go-live or at the recorded watchUntil. Without criteria it falls back to watchEndsAt (the old 14-day default).
 */
export function watchEndFor(t: WatchEndTicket, watchUntilOverride?: Date | string | null): WatchEnd {
  const watchUntil = watchUntilOverride ?? t.watchUntil ?? null;
  const criteria = readCriteria(t.acceptanceCriteria);
  const allAfter = criteria.flatMap((c, i) => (isAfterMerge(c) ? [{ c, i }] : []));
  const verdicts = t.stateNote !== undefined ? readVerdicts(criteria, t.stateNote) : null;
  // BOS-4626: skip criteria already reported; a criterion tied to an open check is skipped while the build has own
  // watch targets, and otherwise its end is the one the check shares with the build.
  const unreported = allAfter.filter(({ i }) => !(verdicts && verdicts[i]?.verdict !== null));
  const own = unreported.filter(({ i }) => !t.skipCriteria?.has(i));
  const texts = (allAfter.length ? (own.length ? own : unreported).map((x) => x.c) : criteria).map(criterionText);
  if (!texts.length) return { endsAt: watchEndsAt({ ...t, watchUntil }), explicit: !!watchUntil };
  const ends: Date[] = [];
  for (const text of texts) {
    const days = longWatchDays(text);
    const e = days !== null ? durationWatchEndsAt({ watchUntil, liveAt: t.liveAt, mergedAt: t.mergedAt }, days) : eventWatchEndsAt({ watchUntil, liveAt: t.liveAt, mergedAt: t.mergedAt });
    if (e) ends.push(e);
  }
  if (!ends.length) return { endsAt: watchUntil ? new Date(watchUntil) : null, explicit: !!watchUntil };
  const endsAt = new Date(Math.max(...ends.map((d) => d.getTime())));
  // A criteria-driven date (7-day event or duration rule) is a real rule date, not the 14-day fallback for a ticket
  // with no criteria; only the no-criteria fallback below is marked default.
  return { endsAt, explicit: true };
}

/**
 * BOS-3949 / BOS-4030 / BOS-4626: the watch end the Board's Watching column uses (BOS-3119), shared by the Board payload
 * (work.ts) and the tickets tool (mcp.ts) so the two can't disagree with the end sweep. A landed ticket uses its own
 * criteria-aware end; a split-out check ticket whose build has landed uses its own watchUntil if set, else its build's
 * watch end, and ends with the last folded build that has merged and gone live (folded, from the server's look-up);
 * anything else has no watch end (endsAt: null). `explicit` is true when the date came from a recorded watchUntil or the
 * criteria rule (event or duration), false when it fell back to the 14-day default (or is null).
 */
export function boardWatchEnd(t: WatchEndTicket, parent?: WatchEndTicket | null, folded?: ReadonlyArray<WatchEndTicket>): WatchEnd {
  if (landedWatch(t)) return watchEndFor(t);
  if (!parent || !landedWatch(parent)) return { endsAt: null, explicit: false };
  const base = watchEndFor(parent, t.watchUntil ?? parent.watchUntil ?? null);
  let endsAt = base.endsAt;
  const explicit = !!t.watchUntil || !!parent.watchUntil || base.explicit;
  for (const f of folded ?? []) {
    if (!landedWatch(f)) continue;
    const w = watchEndFor(f);
    if (!w.endsAt) return { endsAt: null, explicit };
    if (endsAt && w.endsAt.getTime() > endsAt.getTime()) endsAt = w.endsAt;
  }
  return { endsAt, explicit };
}
