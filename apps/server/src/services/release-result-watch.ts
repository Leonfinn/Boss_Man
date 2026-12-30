// Wake the Release Manager when a GitHub Release's install result lands (BOS-4228). The install guide's "Last tested on ..."
// line comes from the release's install-result.json, which the Install test attaches 10 minutes or more after the release
// is published. The only Release Manager wake used to be "Release log: record" (release-log.ts), fired when the live server
// commit changes, so a release with no deploy near it left the guide stale until the next deploy (beta.5: 102 minutes).
// GitHub cannot message Boss Man, so the server reads the project's public releases list and wakes once per result file: a
// re-run Install test replaces the file (gh release upload --clobber), and that is news again.
//
// Generic by design: the repo comes from the project's own address, the file name is the Install test's convention, and
// nothing names a host. It reads public data (a token is used only for a higher rate limit). Only the home company, whose
// projects are Boss Man's own code (go-live-wait.ts serverIsGoLive), has a release to publish a site for.
//
// State lives in the settings table, one row per repository (releaseResultKey), never in memory: a restart or a second
// server reads the same list of result files already woken for, so a second look at a file never wakes again, and two
// projects on one repository share the row.
import { and, eq, inArray, isNull, like, ne } from "drizzle-orm";
import { formatDate, parseRepoUrl, type GitHostKind } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, settings, tickets, wakes } from "../db/schema.js";
import { serverIsGoLive } from "./go-live-wait.js";
import { findReleaseManager, releasesProjectIdOf, RELEASE_REASON } from "./release-log.js";
import { VERSION_RE } from "./release-watch.js";
import type { AlertInput } from "./alert-ladder.js";
import type { GitHostConfig, PublishedRelease, gitHostService } from "./git-hosts.js";

/** The file the Install test workflow attaches to the release once the test is done, pass or fail. */
export const INSTALL_RESULT_ASSET = "install-result.json";
/** The ticket for one release's site publish carries this prefix (a different one from "Release log: record ", so the two never fold). */
export const SITE_TICKET_PREFIX = "Release site: publish v";
/** A result file uploaded longer ago than this with no record is old news (a watch started long after it): no wake. */
export const NEWS_WINDOW_MS = 7 * 24 * 3_600_000;
/** How long the releases list may stay unreadable before one alert is raised (BOS-4769). */
export const FAILED_ALERT_MS = 24 * 3_600_000;
/** How many entries the list of result files already woken for keeps. */
const SEEN_MAX = 100;

const RELEASE_RESULT_WATCH_PREFIX = "release_result_watch:";
export const releaseResultKey = (companyId: string, owner: string, repo: string) => `${RELEASE_RESULT_WATCH_PREFIX}${companyId}:${owner}/${repo}`.toLowerCase();
export const releaseResultWatchAlertKey = (key: string) => `alert:release-result-watch:${key}`;

export type ReleaseResultState = {
  /** `tag@upload time` of each result file already woken for (or present at the first look), newest first. Absent until a read has succeeded. */
  seen?: string[];
  checkedAt: string;
  /** The last read failed with this; cleared by the next good one. Logged once per change, not on every pass. */
  error?: string;
  /** When the current spell of failed reads began; cleared by the next good read. */
  failedSince?: string;
  /** When the alert for this failing spell was raised, so it is raised once; cleared by the next good read. */
  alertedAt?: string;
  /** When the repository dropped out of the watched set (project archived, address changed); cleared if it is watched again. */
  unwatchedAt?: string;
};

/** For the alert's closer: null while the list is still failing, otherwise why the card can close. */
export async function releaseResultWatchOkReason(db: Db, key: string): Promise<string | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
  const state = row?.value as ReleaseResultState | undefined;
  if (!state || state.unwatchedAt) return "the release-result watch no longer watches that repository";
  return state.error ? null : `the GitHub releases list was read successfully at ${state.checkedAt}`;
}

type Project = { id: string; companyId: string; name: string; repoUrl: string | null; gitHost: string | null; gitApiBase: string | null };

const isSha = (s: string) => /^[0-9a-f]{40}$/i.test(s);

export function releaseResultWatchService(
  db: Db,
  deps: {
    gitHosts: Pick<ReturnType<typeof gitHostService>, "releases">;
    /** A token for the company's git host, only for a higher rate limit: the releases list is public. */
    gitToken?: (companyId: string) => Promise<string | undefined>;
    /** Creates the ticket on the company's board (work.createTicket), returning the full row. */
    createTicket: (projectId: string, input: { title: string; body: string; assigneeAgentId: string; state: "ready"; noCode: true; risk: "trivial" }) => Promise<{ id: string; title: string }>;
    /** Queues the wake on that ticket (scheduler.notify). */
    notify: (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<{ status?: string; statusReason?: string | null } & Record<string, unknown>>;
    /** Raises Boss Man's own alert when the releases list stays unreadable for a day (alerts.raise). */
    alert?: (input: AlertInput) => Promise<unknown>;
    now?: () => Date;
    log?: (msg: string) => void;
  },
) {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());

  async function stateOf(key: string): Promise<ReleaseResultState | null> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
    return (row?.value as ReleaseResultState | undefined) ?? null;
  }
  async function save(key: string, value: ReleaseResultState) {
    await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  }

  const versionOf = (tag: string) => (tag.startsWith("v") ? tag.slice(1) : tag);
  const resultOf = (r: PublishedRelease) => r.assets.find((a) => a.name === INSTALL_RESULT_ASSET);
  const seenKey = (r: PublishedRelease) => `${r.tag}@${resultOf(r)?.updatedAt ?? ""}`;

  /** Opens (or finds) the one ticket for this release and makes sure exactly one "live release" wake waits on it. Returns whether a wake was queued. */
  async function wakeFor(p: Project, rmId: string, r: PublishedRelease): Promise<boolean> {
    const version = versionOf(r.tag);
    const title = `${SITE_TICKET_PREFIX}${version}`;
    const commit = isSha(r.commit) ? r.commit.toLowerCase() : null;
    const release = commit ? `commit ${commit}` : `the commit tag ${r.tag} points at (git fetch --tags, then git rev-parse ${r.tag}^{commit})`;
    // Deploys publish newer commits than the last release, so publishing the release's commit alone would take pages back.
    const from = `${release}, or from the commit the site was last published from if that is newer (the newest Release log entry saying the website was republished names it)`;
    // A tag can be pushed to a commit nobody reviewed, and the publish runs that commit's code with the site's secrets.
    const onMain = `Before publishing, confirm the release's commit is on origin/main (git fetch --tags origin, then git merge-base --is-ancestor ${commit ?? `${r.tag}^{commit}`} origin/main). If it is not, publish nothing and raise a ticket for the CEO with create_ticket (project Development, risk high, size 1).`;
    const note = `Release ${r.tag} has its ${INSTALL_RESULT_ASSET} now${/FAILED/i.test(r.name) ? " (the install test FAILED)" : ""}. ${onMain} Republish the website with scripts/publish-site.sh from ${from}. Read the live install guide to check it shows this release's date, version and minutes, and say in the Release log entry what the test gave, whether the site was republished and from which commit. Then finish this ticket.`;
    let ticket = await db
      .select({ id: tickets.id, title: tickets.title })
      .from(tickets)
      .where(and(eq(tickets.companyId, p.companyId), eq(tickets.title, title), ne(tickets.systemState, "done")))
      .then((x) => x[0] ?? null);
    if (!ticket) {
      const projectId = (await releasesProjectIdOf(db, p.companyId)) ?? p.id;
      const body = [
        `Release ${r.tag} was published${r.publishedAt ? ` at ${r.publishedAt}` : ""}, and its Install test has attached ${INSTALL_RESULT_ASSET} (pass or fail).`,
        "",
        onMain,
        `Republish the website with scripts/publish-site.sh (docs/18-website.md) from ${from}, so the install guide's "Last tested on ..." line shows this release. Read the live guide afterwards.`,
        `If the release title ends "(install test FAILED)", also raise a ticket for the CEO with create_ticket (project Development, risk high, size 1), saying which release failed.`,
        `In the Release log entry say what the test gave (pass or fail, minutes), whether the site was republished and from which commit.`,
        "",
        `Release: ${r.url || r.tag}`,
        commit ? `Commit: ${commit}` : `Tag: ${r.tag}`,
        "This ticket is the wake, not the work: it was opened by Boss Man's watch on the releases list, not by a deploy.",
      ].join("\n");
      ticket = await deps.createTicket(projectId, { title, body, assigneeAgentId: rmId, state: "ready", noCode: true, risk: "trivial" });
    }
    const waiting = await db
      .select({ id: wakes.id, reason: wakes.reason })
      .from(wakes)
      .where(and(eq(wakes.ticketId, ticket.id), eq(wakes.agentId, rmId), inArray(wakes.status, ["queued", "deferred"])));
    const already = waiting.find((w) => w.reason === RELEASE_REASON);
    if (already) {
      await db.update(wakes).set({ note }).where(eq(wakes.id, already.id));
      for (const w of waiting) if (w.reason === "assigned") await db.delete(wakes).where(eq(wakes.id, w.id));
      return false;
    }
    // Creating the ticket queued its own "assigned" wake: it becomes the release wake rather than doubling it.
    const assigned = waiting.find((w) => w.reason === "assigned");
    if (assigned) {
      await db.update(wakes).set({ reason: RELEASE_REASON, note }).where(eq(wakes.id, assigned.id));
      return true;
    }
    const w = await deps.notify(rmId, { ticketId: ticket.id, reason: RELEASE_REASON, priority: 2, note });
    if (w?.status === "dropped") throw new Error(`the wake for ${r.tag} was dropped (${String(w.statusReason ?? "unknown")})`);
    return true;
  }

  function githubConfigOf(p: Project): GitHostConfig | null {
    const addr = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!addr || addr.kind !== "github" || p.gitHost !== "github" || !p.gitApiBase) return null;
    return { kind: p.gitHost as GitHostKind, apiBase: p.gitApiBase, owner: addr.owner, repo: addr.repo, companyId: p.companyId, projectId: p.id, tokenName: "GIT_TOKEN" };
  }

  /** One repository: reads its releases list and wakes for each new release that has a result. Returns how many wakes were queued. */
  async function watchRepo(key: string, p: Project, cfg: GitHostConfig): Promise<number> {
    const before = await stateOf(key);
    let list: PublishedRelease[];
    try {
      list = await deps.gitHosts.releases(cfg, (await deps.gitToken?.(p.companyId).catch(() => undefined)) ?? null);
    } catch (err) {
      const t = now();
      const error = (err as Error).message.slice(0, 200);
      // The seen list is kept as it was, absent if nothing was ever read: a failed read never wakes and never forgets.
      if (before?.error !== error) log(`release result watch: ${p.name}: ${error}`);
      const failedSince = before?.failedSince && Number.isFinite(Date.parse(before.failedSince)) ? before.failedSince : t.toISOString();
      let alertedAt = before?.alertedAt;
      if (!alertedAt && deps.alert && t.getTime() - Date.parse(failedSince) >= FAILED_ALERT_MS) {
        try {
          await deps.alert({
            companyId: p.companyId,
            kind: "release_result_watch_unreadable",
            question: `Boss Man hasn't been able to read the GitHub releases list for ${cfg.owner}/${cfg.repo} for over a day (since ${formatDate("en-GB", new Date(failedSince), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" })} UTC). Last error: ${error}. Until it can, the watch that wakes the Release Manager when a release's install test finishes is not running, so the public install guide can go stale. Check that the repository is public or that the GitHub token in Settings → Secrets (GIT_TOKEN) can read it; this card closes by itself once the list is read again.`,
            from: "ceo",
            why: "the release-result watch has failed for a day; the CEO can find out what is wrong and ask the owner for a token if needed",
            dedupeKey: releaseResultWatchAlertKey(key),
            clearWhen: [{ kind: "releaseResultWatchOk", key }],
            options: ["Got it"],
          });
          alertedAt = t.toISOString();
        } catch (alertErr) {
          log(`release result watch: ${p.name}: could not raise the unreadable-list alert: ${(alertErr as Error).message}`);
        }
      }
      await save(key, { seen: before?.seen, checkedAt: t.toISOString(), error, failedSince, ...(alertedAt ? { alertedAt } : {}) });
      return 0;
    }
    // Only a version tag: the tag goes into a command the Release Manager is told to run.
    const withResult = list.filter((r) => VERSION_RE.test(versionOf(r.tag)) && resultOf(r));
    // The first good read only records what already has a result, so switching this on never wakes anyone for old releases.
    if (!before?.seen) {
      await save(key, { seen: withResult.map(seenKey).slice(0, SEEN_MAX), checkedAt: now().toISOString() });
      return 0;
    }
    const known = new Set(before.seen);
    const fresh = withResult.filter((r) => {
      const at = resultOf(r)?.updatedAt ?? r.publishedAt;
      return !known.has(seenKey(r)) && (!at || now().getTime() - Date.parse(at) <= NEWS_WINDOW_MS);
    });
    const rm = fresh.length ? await findReleaseManager(db, p.companyId) : null;
    let woken = 0;
    const done: string[] = [];
    // Oldest first, so the newest release's wake is the last one and leads the Release Manager's queue.
    for (const r of [...fresh].reverse()) {
      // A company with no Release Manager still records the release, so one hired later isn't woken for old news.
      if (rm) {
        try {
          if (await wakeFor(p, rm.id, r)) woken++;
        } catch (err) {
          log(`release result watch: ${p.name}: ${r.tag}: ${(err as Error).message}`);
          continue; // not recorded: the next pass tries again
        }
      }
      done.push(seenKey(r));
    }
    await save(key, { seen: [...done.reverse(), ...before.seen].slice(0, SEEN_MAX), checkedAt: now().toISOString() });
    return woken;
  }

  return {
    /** One pass over the home company's GitHub repositories. A failure on one never stops the rest. Returns the wakes queued. */
    async run(): Promise<number> {
      const rows: Project[] = await db
        .select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase })
        .from(projects)
        .where(isNull(projects.archivedAt));
      let woken = 0;
      const home = new Map<string, boolean>();
      const repos = new Map<string, { p: Project; cfg: GitHostConfig }>();
      for (const p of rows) {
        const cfg = githubConfigOf(p);
        if (!cfg) continue;
        if (!home.has(p.companyId)) home.set(p.companyId, await serverIsGoLive(db, p.companyId));
        if (home.get(p.companyId)) repos.set(releaseResultKey(p.companyId, cfg.owner, cfg.repo), { p, cfg });
      }
      for (const [key, { p, cfg }] of repos) {
        try {
          woken += await watchRepo(key, p, cfg);
        } catch (err) {
          log(`release result watch: ${p.name}: ${(err as Error).message}`);
        }
      }
      // A repository no longer watched (project archived, repository address corrected, company no longer home) must not
      // keep an old error around: its alert could never close and a later watch would inherit a stale failing spell.
      const settingRows = await db.select({ key: settings.key, value: settings.value }).from(settings).where(like(settings.key, `${RELEASE_RESULT_WATCH_PREFIX}%`));
      for (const row of settingRows) {
        if (repos.has(row.key)) continue;
        const state = row.value as ReleaseResultState | undefined;
        if (!state || state.unwatchedAt) continue;
        await save(row.key, { ...(state.seen ? { seen: state.seen } : {}), checkedAt: state.checkedAt, unwatchedAt: now().toISOString() });
      }
      return woken;
    },
  };
}
export type ReleaseResultWatch = ReturnType<typeof releaseResultWatchService>;
