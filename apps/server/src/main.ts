import { loadMasterKey, MasterKeyFileError } from "./crypto.js";
import { databaseUrl } from "./database-url.js";
import { openPglite, openPostgres } from "./db/client.js";
import { buildApp } from "./app.js";
import { createLeader } from "./leader.js";
import { createRoleMemory } from "./role-memory.js";
import { movedAwayReason } from "./services/moved-away.js";
import { createBackground } from "./background.js";
import { buildPortalApp } from "./portal.js";
import { parseClientHeader, parseTrustedProxies } from "./portal-ip.js";
import { closeOpenOnStart, pruneConnections } from "./services/runner-connections.js";
import { pruneBranchClashes } from "./services/branch-clashes.js";
import { failureSignaturesDays, pruneExpiredPolicyRules, pruneFailureSignatures, prunePermissionDecisions, permissionLogDays, pruneQuotaSamples, pruneRunnerEvents, quotaSamplesDays, runnerEventsCeilingBytes, runnerEventsDays, runnerEventsMinDays } from "./services/housekeeping.js";
import { providerLiveValidator } from "./services/secrets.js";
import { checkLimitReconciler, isTransientStagingRun, readCompanyNeeds, readRunnerAgents, runnerBudgetWatch } from "./services/check-limit.js";
import { serverCompany } from "./services/server-company.js";
import { checkQueue } from "./services/check-queue.js";
import { getHold } from "./services/maintenance.js";
import { backfillEventSubscriptions } from "./services/event-subscriptions.js";
import { cleanupOwnerDecisionsQueueOnce } from "./services/queue-cleanup.js";
import { backfillReadoutExtras, runCostRepairOnce } from "./services/cost-repair.js";
import { repriceRunsOnSourceChange, repriceUnpricedRunsOnce } from "./services/cost-check.js";
import { repairRunSourcesOnce } from "./services/run-source-repair.js";
import { linkUnpaidDefaultAgentsOnce } from "./services/agents.js";
import { backfillMilestoneHistory } from "./services/milestone-history.js";
import { repairOverwrittenPlansOnce } from "./services/plan-repair.js";
import { parkNeverStartedWaitersOnce } from "./services/park-waiting-tickets.js";
import { recordTakeover, takeoverCause } from "./services/merge-line.js";
import { installRejectionGuard } from "./process-guards.js";
import { resolveInitialSetupCode } from "./setup-code.js";

// BOS-4031: first, so a missed rejection anywhere below (start-up included) is logged instead of ending the server.
const rejectionGuard = installRejectionGuard();
const env = process.env;
// The password may live in a file (BOS-974); the rest of start-up, including the leader lock, then reads DATABASE_URL as before.
const resolvedUrl = databaseUrl(env);
if (resolvedUrl) env.DATABASE_URL = resolvedUrl;
const master = (() => {
  try {
    return loadMasterKey(env);
  } catch (e) {
    if (!(e instanceof MasterKeyFileError)) throw e;
    console.error(`boss-man: ${e.message}`);
    return process.exit(1);
  }
})();
// BOSSMAN_MIGRATE_ON_START=0: a separate step (node dist/migrate.js) migrates; this server only checks the database is current.
const { db, close } = env.DATABASE_URL ? await openPostgres(env.DATABASE_URL, { migrate: env.BOSSMAN_MIGRATE_ON_START !== "0" }) : await openPglite(env.BOSSMAN_PGLITE_DIR ?? "./data/pglite");

// Who is in charge (leader.ts). BOSSMAN_LEADER_LOCK=0 turns the lock off; PGlite has none. Both mean "always the leader".
const roleMemory = createRoleMemory(env, (m) => console.warn(m));
const leader = createLeader({
  url: env.DATABASE_URL,
  enabled: env.BOSSMAN_LEADER_LOCK !== "0",
  role: roleMemory.startRole(),
  // Heartbeats in a row with no reply before stepping down (BOS-432). 1 = the old step-down-at-once behaviour.
  maxMisses: Number(env.BOSSMAN_LEADER_MISSES) >= 1 ? Number(env.BOSSMAN_LEADER_MISSES) : 2,
  // BOS-4041: a copy the move guide marked "moved away" never contests the lock.
  refuse: movedAwayReason,
  log: (m) => console.warn(m),
});

const trustedProxies = (env.BOSSMAN_TRUSTED_PROXIES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const setupCode = await resolveInitialSetupCode({ db, master, env });

const { app, modelPrices, webhooks, linkSameLogin, sweepExpiredSessions, mailer, weeklySummary, mainCi, releaseWindow, releaseResultWatch, secretScan, skillsAttention, skills: skillsSvc, launcher, companyDelete, githubWatch, githubCalls, memory, serverHealth, dailyBackup, tokenExpiry, hostWarnings, checks, runnerWatch, briefUpkeep, retro, scheduler, sweeps, wiki, watchdog, alerts, notes, chatPush, feedback, review, semantic, selfDeploy, deployWait, maintenance, runners, refreshSyntheticQuota, deploys, ledger } = await buildApp({
  db,
  master,
  setupCode,
  liveValidator: providerLiveValidator,
  // Per request: Secure over https through the trusted proxy, plain http on the LAN still logs in. With a trusted proxy set this wins over BOSSMAN_INSECURE_COOKIES, so leaving that flag in place is harmless.
  secureCookies: trustedProxies.length ? "auto" : env.BOSSMAN_INSECURE_COOKIES === "1" ? false : true,
  trustedProxies,
  leader,
  // DR-049 point 1: an agent run starts only when its runner has proven the fence and the network guard (or the owner chose otherwise).
  requireRunnerProof: true,
  // BOS-5187: no wake starts a run for an agent with no account connected; it waits until an AI plan is connected.
  holdNoPlan: true,
  // BOS-3485: a run on a model with no price has the provider's own price read before its cost is saved.
  priceLookups: true,
  logger: true,
  webDir: env.BOSSMAN_WEB_DIR,
  deployerDir: env.BOSSMAN_DEPLOYER_DIR,
  portalUrl: env.BOSSMAN_PORTAL_URL,
  drainMinutes: env.BOSSMAN_DRAIN_MINUTES ? Number(env.BOSSMAN_DRAIN_MINUTES) : undefined,
  // BOS-3938: a merged ticket's working copy is freed after a quiet spell; BOSSMAN_RELEASE_MERGED_WORKSPACES=0 keeps it for the usual 7 days after done.
  diskLimits: env.BOSSMAN_RELEASE_MERGED_WORKSPACES === "0" ? { releaseMerged: false } : undefined,
  // The runner launcher (R55): starts each company's runner, so no tokens are copied by hand.
  launcher: env.BOSSMAN_LAUNCHER === "1" ? { url: env.BOSSMAN_LAUNCHER_URL ?? "http://launcher:3105", keyFile: env.BOSSMAN_LAUNCHER_KEY_FILE ?? "/run/launcher/key" } : undefined,
  sweepLimits: {
    ...(env.BOSSMAN_STALE_BLOCKER_HOURS ? { staleAfterMs: Number(env.BOSSMAN_STALE_BLOCKER_HOURS) * 3_600_000 } : {}),
    ...(env.BOSSMAN_RESUME_MERGES_MAX && Number(env.BOSSMAN_RESUME_MERGES_MAX) > 0 ? { resumeRestartsAtOnce: Number(env.BOSSMAN_RESUME_MERGES_MAX) } : {}),
    ...(env.BOSSMAN_STALL_MINUTES ? { stallAfterMs: Number(env.BOSSMAN_STALL_MINUTES) * 60_000 } : {}),
  },
});

// From here a missed rejection goes to the app log at error level, which the error buffer counts (BOS-2160).
rejectionGuard.setLog((err) => app.log.error({ err }, "unhandled rejection (kept running, BOS-4031)"));

const checkQueueSvc = checkQueue(db);
const checkLimit = checkLimitReconciler({
  slots: () => checkQueueSvc.slots(),
  agents: () => readRunnerAgents(db, scheduler.limits),
  // BOS-4032: each company's own agents and checks, so runners are sized together against the host. BOS-4348: check workers
  // don't enter it; the runner takes checks beside them.
  companies: async () => readCompanyNeeds(db, scheduler.limits),
  // BOS-4032: one card while the runners and other containers are promised more memory than the machine has.
  onBudget: runnerBudgetWatch(db, {
    imageInstall: env.BOSSMAN_IMAGE_INSTALL === "1",
    homeCompany: () => serverCompany(db, { notify: (n) => notes.notify(n) }),
    raise: async (input) => {
      const r = await alerts.raise(input);
      if (r) await notes.syncDecisions();
      return r;
    },
  }),
  launch: launcher,
  holdActive: async () => !!(await getHold(db)),
  // BOS-4360: `why` (which runner is off its plan, and what) goes into the update's record, which the owner reads. BOS-4330:
  // `reason` says the same without naming a runner, since every company can read the hold's reason.
  startDrain: (why, reason) => maintenance.start({ kind: "settings", why, reason }),
  // BOS-4484: defer runner drains/alerts during an active on-demand staging deploy (capped at 35 min failsafe).
  stagingRunning: async () => isTransientStagingRun(await selfDeploy.stagingStatus().catch(() => null)),
});
const bg = createBackground(
  [
    // Scheduling passes; run ends and new wakes also prompt one.
    { name: "scheduler tick", everyMs: Number(env.BOSSMAN_TICK_MS ?? 5000), run: () => scheduler.tick() },
    // Watchers' reports, scheduled checks that are due and quota notices (BOS-414). Watch intervals are in
    // minutes and schedule_check's minimum is 5 minutes, so 30 s is plenty.
    { name: "watch and monitor", everyMs: Number(env.BOSSMAN_SLOW_MS ?? 30_000), run: () => scheduler.slow() },
    // New decisions reach the owner's notifications (R44).
    { name: "notification sync", everyMs: Number(env.BOSSMAN_NOTIFY_MS ?? 5000), run: () => notes.syncDecisions() },
    // BOS-3866: unprompted owner-chat messages reach the phone, batched after ~2 minutes and held in quiet hours.
    { name: "chat pushes", everyMs: Number(env.BOSSMAN_CHAT_PUSH_MS ?? 10_000), run: () => chatPush.sweep() },
    // BOS-3614: check linked skills' sources without the owner opening the Skills page, so a newer version or
    // failed fetch reaches the CEO. The 6-hour cache keeps GitHub calls rare; nothing is written when nothing changed.
    { name: "skill upstream check", everyMs: Number(env.BOSSMAN_SKILL_UPSTREAM_MS ?? 60 * 60_000), firstAfterMs: Number(env.BOSSMAN_SKILL_UPSTREAM_FIRST_MS ?? 5 * 60_000), run: async () => { const r = await skillsSvc.upstreamAll(); if (r.failed) app.log.warn(`skills upstream check: ${r.failed} of ${r.companies} companies failed`); } },
    // After a server takes charge: restart approved, unmerged merges (DR-026). Gives up after 30 minutes; the 66-minute merge sweep is the net after that. // leader-only
    { name: "resume merges", everyMs: Number(env.BOSSMAN_RESUME_MERGES_MS ?? 10_000), run: async () => {
      if (!resumeMergesSince) return;
      const r = await sweeps.resumeMergesOnPromotion(resumeMergesSince);
      // Merges held back by the restart cap (BOS-1371) keep being asked for, up to 6 hours; other waits give up after 30 minutes.
      const capped = "capped" in r && !!r.capped;
      const age = Date.now() - resumeMergesSince.getTime();
      if (!r.waiting || age > (capped ? 6 * 3_600_000 : 30 * 60_000)) {
        resumeMergesSince = null;
        sweeps.releaseHeldMerges();
      }
    } },
    // BOS-3485: model prices read from the providers' own lists. Each minute: retries that are due ("price being looked up"),
    // models seen with no price row, and the daily read when the stored time of the last one is over 24 hours old. Every time is
    // in the database, so a restart loses nothing. // leader-only
    { name: "model prices", everyMs: Number(env.BOSSMAN_MODEL_PRICES_MS ?? 60_000), run: async () => { await modelPrices.tick(); } },
    // Stale-blocker, stalled-run and missed-work sweeps.
    { name: "sweep", everyMs: Number(env.BOSSMAN_SWEEP_MS ?? 60_000), run: () => sweeps.run() },
    // Deploy tag moves (DR-033) that a restart or a leader change cut off: picked up again; the runner's lease makes a repeat harmless. // leader-only
    // BOS-1472: the host's staging lane: offers the staging target and records each staging deploy's result. // leader-only
    { name: "staging sync", everyMs: Number(env.BOSSMAN_STAGING_SYNC_MS ?? 30_000), run: async () => { await deploys.syncStaging(); await selfDeploy.stagingTick(); } },
    { name: "deploy tags", everyMs: Number(env.BOSSMAN_DEPLOY_TAGS_MS ?? 60_000), run: () => deploys.resumeTags() },
    // Expired owner logins (BOS-2159): refused already; this deletes the rows so the table doesn't grow. // leader-only
    { name: "expired sessions", everyMs: Number(env.BOSSMAN_SESSION_SWEEP_MS ?? 60 * 60_000), run: async () => { await sweepExpiredSessions(); } },
    // The safety net for cards closed outside the decisions service: a feed read never writes (BOS-413).
    { name: "notification read sweep", everyMs: Number(env.BOSSMAN_NOTIFY_SWEEP_MS ?? 60_000), run: async () => { await notes.markAnsweredRead(); await notes.clearSettledPushes(); } },
    // BOS-2199: the one retry, a minute later, of an alert that failed to reach a Slack, Discord or webhook destination. Kept in the database, so a restart doesn't lose it.
    { name: "alert retries", everyMs: Number(env.BOSSMAN_ALERT_RETRY_MS ?? 30_000), run: async () => { await webhooks.sweepRetries(); } },
    // The Scrum Master watchdog's rule checks (BOS-58): no model; wakes the Scrum Master only when a rule trips. Off per company until the owner switches it on.
    { name: "watchdog", everyMs: Number(env.BOSSMAN_WATCHDOG_MS ?? 5 * 60_000), run: () => watchdog.run() },
    // BOS-2195: the optional weekly email, Monday from 8 owner time; the last-sent time is stored, so a restart never repeats it. // leader-only
    { name: "weekly summary", everyMs: Number(env.BOSSMAN_WEEKLY_SUMMARY_MS ?? 10 * 60_000), run: () => weeklySummary.runAll() },
    // Workflow retros (docs/19): wakes the retro agent every 20 finished tickets or 7 days, whichever comes first. No model here.
    { name: "retro", everyMs: Number(env.BOSSMAN_RETRO_MS ?? 15 * 60_000), run: () => retro.sweep() },
    // Server health (BOS-640): rss against the memory the server may use, and freezes in the last 10 minutes; raises the memory card (CEO) and the freeze card (owner). // leader-only
    { name: "server health", everyMs: Number(env.BOSSMAN_SERVER_HEALTH_MS ?? 60_000), run: async () => { await serverHealth.check(); } },
    // The daily database backup (BOS-2176): one owner alert when the newest automatic backup is over 36 hours old. // leader-only
    { name: "daily backup watch", everyMs: Number(env.BOSSMAN_DAILY_BACKUP_WATCH_MS ?? 15 * 60_000), run: async () => { await dailyBackup.check(); } },
    // A host warning seen in 2 reports in a row tells the CEO (BOS-2674). // leader-only
    { name: "host warning watch", everyMs: Number(env.BOSSMAN_HOST_WARNING_WATCH_MS ?? 60_000), run: async () => { await hostWarnings.check(); } },
    // Token end dates (BOS-2825): one owner card per git or Claude token whose date is within a week, closed by a new value. // leader-only
    { name: "token expiry watch", everyMs: Number(env.BOSSMAN_TOKEN_EXPIRY_MS ?? 6 * 3_600_000), firstAfterMs: 5 * 60_000, run: async () => { await tokenExpiry.check(); } },
    // Boss Man's own alerts that sat on the Scrum Master or the CEO past the time limit move up a rung (BOS-64).
    { name: "alert ladder", everyMs: Number(env.BOSSMAN_ALERT_LADDER_MS ?? 60_000), run: () => alerts.sweep() },
    // The stuck-work ledger (DR-085, BOS-3245): due deadlines raise one fault card each, and a fault card whose wake didn't start climbs. Stored rows only, no model. // leader-only
    { name: "stuck ledger", everyMs: Number(env.BOSSMAN_STUCK_LEDGER_MS ?? 60_000), run: async () => { await ledger.pass(); } },
    // Main's GitHub CI (BOS-1072): one ticket per distinct failing step, later runs added to it, a note when green again. Quiet where there is no GitHub CI. // leader-only
    { name: "main CI watch", everyMs: Number(env.BOSSMAN_MAIN_CI_MS ?? 10 * 60_000), run: async () => { await mainCi.run(); } },
    // The release window (BOS-3211): opens when main's docs-check record changes, closes when a Release run releases or is refused (or 36 h); skipped green runs leave it open; workflow-file merges wait in it. // leader-only
    { name: "release window", everyMs: Number(env.BOSSMAN_RELEASE_WINDOW_MS ?? 2 * 60_000), run: async () => { await releaseWindow.run(); } },
    // A release's install-result.json on the public releases list wakes the Release Manager once (BOS-4228), so the install guide is republished within the hour with no deploy near it. // leader-only
    { name: "release result watch", everyMs: Number(env.BOSSMAN_RELEASE_RESULT_MS ?? 10 * 60_000), run: async () => { await releaseResultWatch.run(); } },
    // The whole-repo secrets pass (BOS-1932): each project's main once a day (the pass itself skips a project scanned in the last 20 h, so restarts don't repeat it); the first tick soon after start is the one-off pass after an update. Tickets go to the security reviewer. // leader-only
    { name: "secret scan", everyMs: Number(env.BOSSMAN_SECRET_SCAN_MS ?? 60 * 60_000), firstAfterMs: Number(env.BOSSMAN_SECRET_SCAN_FIRST_MS ?? 10 * 60_000), run: async () => { await secretScan.run(); } },
    // Pull requests waiting on the git host: merged there, or mergeable now (R59).
    { name: "pull request sync", everyMs: Number(env.BOSSMAN_PR_SYNC_MS ?? 120_000), run: () => review.syncPullRequests() },
    // Merges on main the gate never recorded (BOS-1645): a runner swap between push and record. Recorded within minutes.
    { name: "missed merges", everyMs: Number(env.BOSSMAN_MISSED_MERGES_MS ?? 3 * 60_000), run: () => review.recordMissedMerges() },
    // Project briefs whose branch moved on the git host, merges made outside Boss Man included.
    { name: "brief upkeep", everyMs: Number(env.BOSSMAN_BRIEF_UPKEEP_MS ?? 30 * 60_000), run: briefUpkeep },
    // What the host deployer reports: raises "Deploy?" when main moves and tells the owner how a deploy went. // leader-only
    // The sync itself skips the pass when the deployer's files haven't changed (BOS-414), so polling this often costs a stat.
    { name: "self-deploy sync", everyMs: Number(env.BOSSMAN_SELF_DEPLOY_MS ?? 30_000), run: () => selfDeploy.sync() },
    // The runner update drain: starts when update-runner.sh asks, swaps each runner as its company goes idle, lifts the hold at the end. // leader-only
    // What each runner's add-ons say about their health (docs/12).
    { name: "add-on check", everyMs: Number(env.BOSSMAN_ADDON_CHECK_MS ?? 30 * 60_000), run: () => runners.checkAllAddons() },
    // BOS-1152: the runners follow "Checks at once" after any rebuild, swap or launcher restart, not only after the owner changes it. // leader-only
    { name: "check limit", everyMs: Number(env.BOSSMAN_CHECK_LIMIT_MS ?? 60_000), run: () => checkLimit.step() },
    // The GitHub watcher (BOS-1393): files new issues, discussions and comments into the feedback inbox. Each watch has its own interval (default 60 min, minimum 15); this tick only runs the ones that are due. Calls api.github.com. // leader-only
    { name: "github watch", everyMs: Number(env.BOSSMAN_GITHUB_WATCH_MS ?? 60_000), run: () => githubWatch.runDue() },
    { name: "drain step", everyMs: Number(env.BOSSMAN_DRAIN_MS ?? 5000), run: () => maintenance.step() },
    // A server update waiting for a quiet machine (BOS-420): sends it when quiet, asks the owner at 30 min, follows it through the standby window. // leader-only
    { name: "deploy wait", everyMs: Number(env.BOSSMAN_DEPLOY_WAIT_MS ?? 15_000), run: async () => { await deployWait.step(); } },
    // Every company's runner stays connected: tells that company's CEO and the owner when one does not, and checks a deploy brought them all back (BOS-467). // leader-only
    { name: "runner watch", everyMs: Number(env.BOSSMAN_RUNNER_WATCH_MS ?? 30_000), run: () => runnerWatch.step() },
    // The server-owned check queue (DR-003): starts due jobs and marks silent ones stuck, each with a recorded reason.
    { name: "check queue", everyMs: Number(env.BOSSMAN_CHECK_QUEUE_MS ?? 15_000), run: async () => { await checks.sweep(); } },
    // Synthetic's quota, cached and read at most every 5 minutes; warns the owner once per period at 80% and 100% (BOS-239).
    { name: "synthetic quota", everyMs: Number(env.BOSSMAN_SYNTHETIC_QUOTA_MS ?? 5 * 60_000), run: () => refreshSyntheticQuota() },
    // Housekeeping (BOS-416): deletes runner events older than BOSSMAN_RUNNER_EVENTS_DAYS (default 30), in small batches; BOS-4755 also enforces BOSSMAN_RUNNER_EVENTS_MAX_BYTES (default 8 GB) oldest-first and alerts the CEO. // leader-only
    // First pass 15 min after start (clear of the start-up memory burst), then daily: this server restarts several times a day.
    { name: "permission decisions prune", everyMs: 24 * 3_600_000, firstAfterMs: 20 * 60_000, run: () => prunePermissionDecisions(db, { days: permissionLogDays(env.BOSSMAN_PERMISSION_LOG_DAYS), stop: () => leader.role() !== "leader" }) },
    // Timed allow rules that ended more than 7 days ago (BOS-2188). // leader-only
    { name: "expired permission rules prune", everyMs: 24 * 3_600_000, firstAfterMs: 25 * 60_000, run: () => pruneExpiredPolicyRules(db, { stop: () => leader.role() !== "leader" }) },
    // Runner connection history older than 30 days (BOS-2459). // leader-only
    { name: "runner connections prune", everyMs: 24 * 3_600_000, firstAfterMs: 30 * 60_000, run: () => pruneConnections(db) },
    { name: "runner events prune", everyMs: Number(env.BOSSMAN_RUNNER_EVENTS_PRUNE_MS ?? 24 * 3_600_000), firstAfterMs: Number(env.BOSSMAN_RUNNER_EVENTS_PRUNE_FIRST_MS ?? 15 * 60_000), run: () => pruneRunnerEvents(db, { days: runnerEventsDays(env.BOSSMAN_RUNNER_EVENTS_DAYS), ceilingBytes: runnerEventsCeilingBytes(env.BOSSMAN_RUNNER_EVENTS_MAX_BYTES), minDays: runnerEventsMinDays(env.BOSSMAN_RUNNER_EVENTS_MIN_DAYS), alert: (input) => alerts.raise(input), homeCompany: () => serverCompany(db, { notify: (n) => notes.notify(n) }), log: (msg) => app.log.info(msg), stop: () => leader.role() !== "leader" }).then(() => undefined) },
    // Failure signatures are only read over the two-hour loop-guard window (loop-guards.ts, BOS-611); the rest go daily, in small batches. // leader-only
    { name: "failure signatures prune", everyMs: Number(env.BOSSMAN_FAILURE_SIGNATURES_PRUNE_MS ?? 24 * 3_600_000), firstAfterMs: Number(env.BOSSMAN_RUNNER_EVENTS_PRUNE_FIRST_MS ?? 15 * 60_000), run: () => pruneFailureSignatures(db, { days: failureSignaturesDays(env.BOSSMAN_FAILURE_SIGNATURES_DAYS), stop: () => leader.role() !== "leader" }) },
    // Quota samples older than BOSSMAN_QUOTA_SAMPLES_DAYS (default 30) go daily in small batches, keeping the newest per (source, window) (BOS-4164). // leader-only
    { name: "quota samples prune", everyMs: Number(env.BOSSMAN_QUOTA_SAMPLES_PRUNE_MS ?? 24 * 3_600_000), firstAfterMs: Number(env.BOSSMAN_RUNNER_EVENTS_PRUNE_FIRST_MS ?? 15 * 60_000), run: () => pruneQuotaSamples(db, { days: quotaSamplesDays(env.BOSSMAN_QUOTA_SAMPLES_DAYS), stop: () => leader.role() !== "leader" }) },
    // Deleted wiki pages are removed for good once they have waited 30 days in the Deleted pages list (BOS-2197). // leader-only
    { name: "deleted wiki pages purge", everyMs: Number(env.BOSSMAN_WIKI_PURGE_MS ?? 24 * 3_600_000), firstAfterMs: Number(env.BOSSMAN_RUNNER_EVENTS_PRUNE_FIRST_MS ?? 15 * 60_000), run: () => wiki.purgeDeleted() },
    // BOS-4268: the Cost correction readout's step-0 audit/quota. Recomputed at start on a server whose stored figures lack
    // them (an older build wrote the months without the scans) so the owner's open only reads them; cheap once stored (a
    // stored row is read and returns). A short first pass so a start-time failure is retried soon, not a day later. // leader-only
    { name: "cost repair readout backfill", everyMs: Number(env.BOSSMAN_COST_REPAIR_FIGURES_MS ?? 6 * 3_600_000), firstAfterMs: Number(env.BOSSMAN_COST_REPAIR_FIGURES_FIRST_MS ?? 60_000), run: () => backfillReadoutExtras(db).then(() => undefined) },
    // Trial-merge clash records cleared over 90 days ago are removed daily, and the table's 10 MB ceiling is checked (BOS-4470). // leader-only
    { name: "branch clashes prune", everyMs: Number(env.BOSSMAN_BRANCH_CLASHES_PRUNE_MS ?? 24 * 3_600_000), firstAfterMs: Number(env.BOSSMAN_BRANCH_CLASHES_PRUNE_FIRST_MS ?? 40 * 60_000), run: () => pruneBranchClashes(db, { alert: (input) => alerts.raise(input), homeCompany: () => serverCompany(db, { notify: (n) => notes.notify(n) }) }).then(() => undefined) },
    // GitHub call counts older than 90 days are removed daily, and the table's 20 MB ceiling is checked (BOS-4245). // leader-only
    { name: "github call counts prune", everyMs: Number(env.BOSSMAN_GITHUB_CALLS_PRUNE_MS ?? 24 * 3_600_000), firstAfterMs: Number(env.BOSSMAN_GITHUB_CALLS_PRUNE_FIRST_MS ?? 35 * 60_000), run: () => githubCalls.prune({ stop: () => leader.role() !== "leader" }) },
    // BOS-3869: a company delete that stopped halfway (launcher down, read-only file fixed) is tried again on a timer, and
    // the owner is told once if it stays stuck. Re-checks resume/rename/refusal on every pass. // leader-only
    { name: "company delete retry", everyMs: Number(env.BOSSMAN_COMPANY_DELETE_RETRY_MS ?? 5 * 60_000), run: () => companyDelete.resumeAll() },
  ],
  (err, name) => app.log.error({ err }, `${name} failed`),
);
// Background work follows leadership; runner sockets are closed by buildApp on demotion.
// A server that takes charge holds no merges: it restarts every approved, unmerged one (DR-026). The loop below keeps asking until the update hold is off and the runners are connected.
// shortcut: real cross-request state, but lost on restart harmlessly: a restarted leader promotes again and resets this to now, then resumes merges from then (BOS-907).
let resumeMergesSince: Date | null = null;
// BOS-1399: why this server took charge, for the merge-line "takeover" rows. SIGUSR2 is the deployer's switch.
const processStartedAt = new Date(); // shortcut: this process's own start time, lost with it, which is exactly what it marks.
let promotions = 0; // shortcut: lost on restart, harmless because a fresh process is always its first promotion (cause "restart" or "deployer_switch").
let signalled = false; // shortcut: lost on restart, harmless because it only marks a SIGUSR2 promotion in flight and is reset right after.
leader.onPromote(async () => {
  resumeMergesSince = new Date();
  const commit = env.BOSSMAN_COMMIT || null;
  // BOS-4031: a slow database here must not stop startBackground() below (leader.run() would swallow the error and
  // leave this server leading with no background loops), so both merge-line writes fall back and carry on.
  const first = promotions++ === 0;
  const cause = await takeoverCause(db, { first, signalled, commit }).catch((err) => (app.log.warn({ err }, "takeover cause unreadable; recorded as restart"), "restart" as const));
  signalled = false;
  await recordTakeover(db, { cause, commit }).catch((err) => app.log.warn({ err }, "recording the takeover failed")); // one row per company, merge waiting or not
  await closeOpenOnStart(db, processStartedAt).catch((err) => app.log.warn({ err }, "closing runner connection rows left open failed")); // BOS-2459
  // BOS-3111: the move of today's watches onto event subscriptions. Idempotent; only watches the old trigger path already wakes are mapped, so it changes no wake.
  await backfillEventSubscriptions(db).catch((err) => app.log.warn({ err }, "event subscription backfill failed"));
  // BOS-4286: one-off clean-up of open stale-blocker alerts and done-ticket report cards on the owner's Decisions queue.
  // Runs before startBackground() so legacy owner-visible stale-blocker rows are cleared before the first sweep; guarded by a setting.
  await cleanupOwnerDecisionsQueueOnce(db, (m) => app.log.info(m)).catch((err) => app.log.warn({ err }, "owner decisions queue clean-up failed"));
  bg.startBackground();
  // BOS-3869: finish stopped company deletes and send every runner its allow list side by side, so a long purge doesn't
  // hold up other companies' allow lists; syncAll skips any company with a delete marker, so a late allow-list push can
  // never make a deleted company's folder again.
  void Promise.all([
    companyDelete.resumeAll(), // a company delete that stopped halfway (server restart, launcher down) is finished
    launcher.syncAll(), // once per promotion: runners that outlived a deploy get their allow list (git hosts) without a restart
  ]).catch((err) => app.log.warn({ err }, "resuming company deletes or syncing launchers failed"));
  // BOS-3206: the one-time correction of the past cost rows a reopened session inflated. Guarded by a setting, so it
  // runs once however often the server starts; a failure leaves the guard unset and is retried on the next start.
  // Runs after startBackground() so it never delays or holds up the background loops.
  // A skip is never silent: it raises one CEO card, so the alert ladder is passed too (BOS-3206 review).
  void runCostRepairOnce(db, (m) => app.log.info(m), (input) => alerts.raise(input as Parameters<typeof alerts.raise>[0]).then(() => undefined)).catch((err) => app.log.warn({ err }, "cost repair failed"));
  // BOS-3377: once after this ships, cost the runs an unpriced model left at $0 now that its price is known (Ollama
  // Cloud's table), so an owner's past runs stop reading as free. Guarded by a setting so it runs once; a failure leaves
  // the guard unset for the next start. Runs after startBackground() so it never delays the loops.
  void repriceUnpricedRunsOnce(db, (m) => app.log.info(m)).catch((err) => app.log.warn({ err }, "unpriced reprice failed"));
  // BOS-3609: once after this ships, move the runs booked to a source that can't serve their model (a kimi run on a
  // Claude Max card) to the source that did, so they leave the wrong card and count on the right one. Guarded by a
  // setting so it runs once; a failure leaves the guard unset for the next start. Never delays the loops. A run left
  // with no source that serves it raises one owner card, so it is not silent (BOS-3609 review).
  void repairRunSourcesOnce(db, (m) => app.log.info(m), (input) => alerts.raise(input as Parameters<typeof alerts.raise>[0]).then(() => undefined)).catch((err) => app.log.warn({ err }, "run-source repair failed"));
  // BOS-3586: once after this ships, link a default-model agent with no account (the built-in Wiki Maintainer, an
  // older Default hire) to a subscription that can run it, so its row names the plan. Once, guarded; never on a read.
  // BOS-4727: then, at every start and whether or not that worked, put an agent whose company login is proven to be a shared
  // plan's own on that plan, and take one off whose login no longer is.
  void linkUnpaidDefaultAgentsOnce(db, (m) => app.log.info(m))
    .catch((err) => app.log.warn({ err }, "unpaid-agent backfill failed"))
    .then(linkSameLogin);
  // BOS-4925: once after this ships, fill the existing milestones' history from the milestone review log and ticket
  // creation times, every figure marked estimated. Guarded by a setting so it runs once.
  void backfillMilestoneHistory(db, (m) => app.log.info(m)).catch((err) => app.log.warn({ err }, "milestone history backfill failed"));
  // BOS-4425: once after this ships, put the planner's plan back on approved plan-first tickets whose stored plan an
  // approver's note replaced. Guarded by a setting so it runs once; a failure leaves the guard unset for the next start.
  void repairOverwrittenPlansOnce(db, (m) => app.log.info(m)).catch((err) => app.log.warn({ err }, "plan repair failed"));
  // BOS-3890: once after this ships, move never-started tickets that only wait on a ticket link from Blocked to Backlog.
  void parkNeverStartedWaitersOnce(db, (m) => app.log.info(m)).catch((err) => app.log.warn({ err }, "moving waiting tickets to backlog failed"));
  // BOS-3970: every start, cost any run still marked unpriced whose booked source now prices its model (a run BOS-3609/
  // BOS-3920 moved to the Ollama account), with no once-guard so moved rows keep being priced. Cheap: it reads only runs
  // still marked unpriced. Runs after the one-time source repair so a run it moves is costed on the same start.
  void repriceRunsOnSourceChange(db)
    .then(({ runs: priced }) => priced.length && app.log.info(`source-change reprice (BOS-3970): costed ${priced.length} previously-unpriced run${priced.length === 1 ? "" : "s"}.`))
    .catch((err) => app.log.warn({ err }, "source-change reprice failed"));
  // BOS-3614: once after this ships, scan every company's library so skills already needing attention (for example
  // body-less rows) get their CEO ticket too. Guarded by a setting, so it runs once; a failure leaves the guard unset.
  void skillsAttention
    .scanOnce()
    .then((r) => !r.skipped && app.log.info(`skills needs-attention scan (BOS-3614): ${r.companies} compan${r.companies === 1 ? "y" : "ies"} scanned${r.failed ? `, ${r.failed} failed` : ""}.`))
    .catch((err) => app.log.warn({ err }, "skills needs-attention scan failed"));
});
leader.onDemote(() => bg.stopBackground());
// Host signals only (no HTTP endpoint changes the role): SIGUSR1 = hand over, SIGUSR2 = take over.
process.on("SIGUSR1", () => {
  roleMemory.save("standby");
  void leader.demote();
});
process.on("SIGUSR2", () => {
  roleMemory.save("leader");
  signalled = true;
  void leader.promote().finally(() => (signalled = false));
});

// Memory logging runs on every process, leader or standby (BOS-410), so it is not background work.
memory.start();

const shutdown = async () => {
  let code = 0;
  try {
    memory.stop();
    await leader.stop();
    await bg.stopBackground();
    await semantic.drain(); // embed queued wiki pages instead of dropping them
    await app.close();
    await close();
  } catch (err) {
    code = 1;
    console.error(`boss-man: shutdown step failed: ${(err as Error)?.stack ?? String(err)}`); // BOS-4031: exit with the reason, not an unhandled rejection
  } finally {
    process.exit(code);
  }
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await leader.start(); // a lone server leads before it can be asked anything else
await app.listen({ host: env.HOST ?? "0.0.0.0", port: Number(env.PORT ?? 3100) });

// The feedback portal on its own port, serving nothing else, so it can be shared without the owner's side.
if (env.BOSSMAN_PORTAL_PORT) {
  // The portal is never fronted by Serve (plain http), so its voter cookie is not Secure once the sidecar is in use.
  // BOSSMAN_PORTAL_TRUSTED_PROXY (BOS-1386): the reverse proxy's own address(es), so each visitor gets their own limit.
  const portalProxy = parseTrustedProxies(env.BOSSMAN_PORTAL_TRUSTED_PROXY);
  if (portalProxy.ignored.length) console.warn(`BOSSMAN_PORTAL_TRUSTED_PROXY: ignoring ${portalProxy.ignored.length} entr${portalProxy.ignored.length === 1 ? "y" : "ies"} that are not an address or CIDR (or are a /0): ${portalProxy.ignored.join(", ")}`);
  // BOSSMAN_PORTAL_CLIENT_HEADER: which header names the visitor; default X-Forwarded-For, cf-connecting-ip only for Cloudflare.
  const portalHeader = parseClientHeader(env.BOSSMAN_PORTAL_CLIENT_HEADER);
  if (portalHeader.bad) console.warn(`BOSSMAN_PORTAL_CLIENT_HEADER: "${portalHeader.bad}" is not x-forwarded-for or cf-connecting-ip, using x-forwarded-for`);
  const portal = await buildPortalApp({ feedback, webDir: env.BOSSMAN_WEB_DIR, secureCookies: env.BOSSMAN_INSECURE_COOKIES !== "1" && !trustedProxies.length, logger: true, trustedProxies: (env.BOSSMAN_PORTAL_TRUSTED_PROXY ?? "").split(/[\s,]+/).filter(Boolean), clientHeader: portalHeader.header, mailer, portalUrl: env.BOSSMAN_PORTAL_URL, leader });
  await portal.listen({ host: env.HOST ?? "0.0.0.0", port: Number(env.BOSSMAN_PORTAL_PORT) });
}
