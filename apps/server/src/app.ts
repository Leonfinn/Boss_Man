import path from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { HOST_WARNING_REASON } from "./services/alert-kinds.js";
import { readFileSync } from "node:fs";
import { z, ZodError } from "zod";
import { GOOGLE_NO_CREDITS, RISK_TIERS, SECRET_KINDS, SYSTEM_STATES, stateWords, featureHorizon, formatDate, parseEndsOn, usdToMicros, ruleFor, PERMISSION_JUDGE_MODES, FENCE_MODES, FENCE_ENFORCE_AVAILABLE, actLevelAvailable, PURPOSE_IDS, PURPOSE_TOGGLES, hasChatgptLogin } from "@boss-man/shared";
import { BLOCKED_UNTIL_MAX_DAYS, BLOCKED_UNTIL_MAX_MS, BLOCKED_UNTIL_REASON_MAX, CEO_TEMPLATE, parseRecurSchedule, timeZoneOr, WatchdogSettings } from "@boss-man/shared";
import { BULK_TICKET_MAX, THINKING_LEVELS, TICKET_PREFIX, defaultTicketPrefix, parseRepoUrl, ticketRef, type AdoptMergeResult, type MergeResult, type WorkspaceDiff } from "@boss-man/shared";
import { defaultQuotaOverage, FUNDING_KINDS, FUNDING_PROVIDERS, fundingComboError, windowLabel, AGY_CODE_MAX, AGY_RUN_STOPPED, AGY_SIGNIN_NEEDED, ANTIGRAVITY_FEATURE, CHATGPT_PLAN_RATE_LIMIT_PREFIX, CHATGPT_RENEWAL_WAIT, CHATGPT_SIGNIN_NEEDED, CHATGPT_TOKEN_EXPIRED_STOP, CLAUDE_PACK_WATCH_FEATURE, type RunnerCommand } from "@boss-man/shared";
import { OWNER_MESSAGE_MAX, DAEMON_ONLY_SECRET_REFUSAL, isDaemonOnlySecret } from "@boss-man/shared";
import { hashPassword, hashToken, newSessionToken, SESSION_COOKIE, SESSION_DAYS, verifyPassword } from "./auth.js";
import { OWNER_PASSWORD_RESET_KEY } from "./reset-password-lib.js";
import type { MasterKey } from "./crypto.js";
import type { Db } from "./db/client.js";
import { agents, checkJobs, companies, decisions, engagements, features as featuresTable, fundingSources, mcpServers, owners, projects, runnerEvents, runners as runnersTable, runs as runsTable, sessions, settings, tickets, wakes } from "./db/schema.js";
import { fundingService } from "./services/funding.js";
import { workKindSpendFor } from "./services/work-kind-spend.js";
import { companyFundingSources, fittingSubscriptionForCompany, singleSourceLink, usableFundingSources } from "./services/company-funding.js";
import { planShareAccuracy } from "./services/plan-share.js";
import { RUN_SOURCE_REPAIR_DONE, findMisBookedRuns, sourceCounts } from "./services/run-source-repair.js";
import { AGENT_APPROVALS, AgentError, WIKI_MAINTAINER_HARNESS, agentsService, currentAgents, linkUnpaidDefaultAgents } from "./services/agents.js";
import { isClaudeLoginName, linkSameLoginAgents } from "./services/unshared-agents.js";
import { notesService } from "./services/agent-notes.js";
import { modelsService } from "./services/models.js";
import { modelProbeService } from "./services/model-probe.js";
import { assetPathOf, PRECOMPRESSED_SUFFIX_LIST } from "@boss-man/shared";
import { gitHostService } from "./services/git-hosts.js";
import { classifyGitPushError, githubCallsService, type GithubCallsService } from "./services/github-calls.js";
import { githubRateLimitService, parseGitPushRateLimitUntil, type GithubRateLimitGate } from "./services/github-rate-limit.js";
import { setupService } from "./services/setup.js";
import { claudePackFaultReader, claudePackMissing } from "./services/claude-pack-state.js";
import { ticketStartHolds } from "./services/start-holds.js";
import { DEFAULT_MAX_RUN_MINUTES } from "./services/run-time-limit.js";
import { starterJobsService } from "./services/starter-jobs.js";
import { addWriterCeoLine } from "./services/writer-ceo-line.js";
import { recommendedSetupService } from "./services/recommended-setup.js";
import { mergeToggles, purposeWrite } from "./services/purpose.js";
import { secretGrants, secrets as secretsTable, watchdogActions, checkWorkers } from "./db/schema.js";
import { RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS, RunnerGone, runnersService, RunnerTimeout, type GoogleReading } from "./services/runners.js";
import { connectionSummary } from "./services/runner-connections.js";
import { allowsPrivate, type HostLookup, LauncherError, launcherService, type LauncherOptions } from "./services/launcher.js";
import { watchCiTokenGrant } from "./services/ci-identity-card.js";
import { APPROVE_MERGE, APPROVE_WORK, AnswerError, UPDATE_RUNNERS, clearOwnerTodo, decisionsService, setDecisionSettledListener, setOwnerTodoFacts } from "./services/decisions.js";
import { githubWatchService, WATCH_TOKEN_ENV } from "./services/github-watch.js";
import { markOwnerOpened, recentClosedNotices } from "./services/closed-notice.js";
import { checkHoldWait, getHold, maintenanceService } from "./services/maintenance.js";
import { serverCeo, serverCompany } from "./services/server-company.js";
import { runnerBusy, runnerChecks, serverWaitChecks, updateCheckMarks, updateWaitCountsRun, workerChecks } from "./services/runner-busy.js";
import { activeWaits, checkCountingWaits } from "./services/update-waits.js";
import { runnerWatchService } from "./services/runner-watch.js";
import { runnerReportService } from "./services/runner-report.js";
import { createErrorBuffer, logCompany, logMessage } from "./services/error-buffer.js";
import { serverStatusService } from "./services/server-status.js";
import { stoppedChecksNote } from "./services/merge-land.js";
import { updateImpactService } from "./services/update-impact.js";
import { WRAP_LINE } from "./services/watch-triggers.js";
import { updateStages } from "./services/update-stages.js";
import { watchEndsFor } from "./services/watch-end.js";
import { failuresForStatus } from "./services/merge-failures.js";
import { estimateStatus, mergeEstimateService } from "./services/merge-estimates.js";
import { raiseCostAlert, raiseUnpricedAlert, unpricedFindingsFor, unpricedModelKey, type UnpricedFinding } from "./services/cost-check.js";
import { companiesUsingPrice, heldPriceCard, modelPricesService, unreadPricesCard } from "./services/model-prices.js";
import { pricedModelKeys } from "./services/model-price-read.js";
import { makeFetchPage } from "./services/price-sources.js";
import { addonsService, mergeHostAddons, unknownAddons } from "./services/addons.js";
import { probeColours } from "./services/bluegreen.js";
import { createStallMonitor } from "./services/stall-monitor.js";
import { isHandlerTimeout, ownerRouteTiming, timeoutReply } from "./services/owner-route-timing.js";
import { dailyBackupService, trueNasProject } from "./services/daily-backup.js";
import { tokenExpiryService } from "./services/token-expiry.js";
import { hostWarningService } from "./services/host-warnings.js";
import { openTicketNaming } from "./services/owner-follow-up.js";
import { serverHealthService, type ServerHealth, type ServerHealthDeps } from "./services/server-health.js";
import { createPermissionLog } from "./services/permission-log.js";
import { permissionStore } from "./services/permission-store.js";
import { selfDeployService } from "./services/self-deploy.js";
import { buildNtfyRouteReader, releaseWatchService } from "./services/release-watch.js";
import { deployWaitService } from "./services/deploy-wait.js";
import { readUpdateChain } from "./services/update-chain.js";
import { hostFactsService, OWNER_FACTS, type ImageContainersReport } from "./services/host-facts.js";
import { gitTokenActionsProbe } from "./services/owner-record.js";
import { netguardAllowReport } from "./services/netguard-allow.js";
import { deviceProfilesService } from "./services/device-profiles.js";
import { ownerPreferencesService } from "./services/owner-preferences.js";
import { releaseLogService } from "./services/release-log.js";
import { setupReadbackService } from "./services/setup-readback.js";
import { ownerSetupFacts } from "./services/owner-setup-check.js";
import { closeStallAlertForRun, sweepService, type SweepLimits } from "./services/sweeps.js";
import { stuckLedger } from "./services/stuck-ledger.js";
import { trainSeatList } from "./services/stuck-line-reconcile.js";
import { ownerSignedOffHeld } from "./services/line-owner-held.js";
import { failureRecorded, joinMainCiFailure, logFailureKey, noteCheckFailure } from "./services/check-failure-key.js";
import { isMainRerun } from "./services/main-rerun.js";
import { mainFaultFor } from "./services/main-rot.js";
import { alertClearing } from "./services/alert-clearing.js";
import { ceoCanAct, googleAgents, googleStoppedText, ownerCardAgain, refreshOwnerCards, releaseStoppedCards, stoppedKey, stoppedOwnerKey, stuckCeo } from "./services/google-stopped-card.js";
import { ceoStartCauseService, type CeoStartCause } from "./services/ceo-start-cause.js";
import { closeInvalidCards } from "./services/card-validity.js";
import { markStaleCards } from "./services/card-facts.js";
import { WatchdogError, watchdogService } from "./services/watchdog.js";
import { alertLadder, GOT_IT } from "./services/alert-ladder.js";
import { EngagementError, engagementsService } from "./services/engagements.js";
import { PageQuery } from "./services/list-page.js";
import { acceptanceCriteriaSchema, isTaskSize, SIZE_SCALE } from "@boss-man/shared";
import { deploysService } from "./services/deploys.js";
import { runsService } from "./services/runs.js";
import { CompanyDeleteError, companyDeleteService } from "./services/company-delete.js";
import { recoveryService } from "./services/recovery.js";
import { holdView, openMergeFixRefs } from "./services/review-holds.js";
import type { HoldStamp } from "./services/overlap-hold.js";
import { cleanVerdictOf, oneAtATime, returnHeldToReviewOutcome, type CleanVerdict, type ReturnHeldOutcome } from "./services/overlap-return.js";
import { isSignoffPending, MERGE_WAIT_MS, ReviewError, ReviewHeldError, reviewService } from "./services/review.js";
import { CI_TIMING as CI_PUBLISH_TIMING, type CiTiming } from "./services/ci-publish.js";
import { activeDeferredFor, ciPreflightService, homeCompanyOnly, type PreflightHoldState } from "./services/ci-preflight.js";
import { preflightContext } from "./services/ci-preflight-context.js";
import { checkPolicy as checkPolicyIn, effectivePolicy } from "./services/review-policy.js";
import { listReviews } from "./services/review-kinds.js";
import { TRIAL_STEP_BUDGET_MS, trialWithin } from "./services/trial-clash.js";
import { openSignoffCard, signoffState } from "./services/signoff.js";
import { loopGuards, type LoopLimits } from "./services/loop-guards.js";
import { limitRequeue } from "./services/limit-requeue.js";
import { accountUsedUp } from "./services/account-used-up.js";
import { runErrorRetry } from "./services/run-error-retry.js";
import { record } from "./services/activity.js";
import { branchOverlapView } from "./services/branch-overlaps.js";
import { chooseFence, chooseGuard, computeFenceModePatch, featureStates, SafetyChoiceError, updateCompanyWithFenceMode } from "./services/fence-default.js";
import { workService, WorkError } from "./services/work.js";
import { ticketLaneFacts } from "./services/ticket-lane.js";
import { workingHoursNotes } from "./services/working-hours-note.js";
import { companyLessonEntries, refreshBriefs, removeCompanyLesson } from "./services/project-brief.js";
import { planningService } from "./services/planning.js";
import { planShown, setPlanWakeHook } from "./services/plan-refs.js";
import { chaptersService } from "./services/chapters.js";
import { FeedbackError, feedbackService } from "./services/feedback.js";
import { ceoAgentFor, FEEDBACK_NOTE_REASON, feedbackNoteWakeText, hasPausedSupport, portalFeedbackWakeDeferral, supportAgentFor } from "./services/feedback-wake.js";
import { portalRoutes, sendLogo, type PortalLimits } from "./portal.js";
import { TicketImageError, ticketImagesService } from "./services/ticket-images.js";
import { NOTE_KEEP_MAX, NOTE_PASTE_MAX, shrinkNote } from "./services/long-note.js";
import { ChatError, chatService } from "./services/chat.js";
import { chatSilenceService } from "./services/chat-silence.js";
import { chatgptSigninService } from "./services/chatgpt-signin.js";
import { chatTraceService } from "./services/chat-trace.js";
import type { TraceUpdate } from "./services/chat-trace.js";
import { paService } from "./services/pa.js";
import { dashboardService } from "./services/dashboard.js";
import { mergeQueueService, runningCheckJobs, endedMergePlaces } from "./services/merge-queue.js";
import { seatWaitReasonFor } from "./services/seat-wait-reason.js";
import { setStartHoldCounts } from "./services/agent-wip.js";
import { mergeJamService } from "./services/merge-jam.js";
import { checkHoldService } from "./services/check-hold.js";
import { dailyInstallWatch, latestDailyInstall, mainCiService } from "./services/main-ci.js";
import { companyCapReader, githubWriteLimiter, projectCapReader, type GithubWriteLimiter } from "./services/github-write-limiter.js";
import { CHANGELOG_PATH, releaseWindowService } from "./services/release-window.js";
import { releaseResultWatchService } from "./services/release-result-watch.js";
import { secretScanService } from "./services/secret-scan.js";
import { CEO_EVERY_MS, PRIORITY_WATCH_REASON, priorityWatchService } from "./services/priority-watch.js";
import { checkIdleService, IDLE_CHECK_SLOT_REASON, idleView } from "./services/check-idle.js";import { MERGE_STALL_REASON, mergeStallService, mergeTrainStatus, stallStanding } from "./services/merge-stall.js";
import { milestoneRiskService } from "./services/milestone-risk.js";
import { raiseCrowdedBlockers } from "./services/wait-chain.js";
import { milestoneDateService } from "./services/milestone-date.js";
import { watchEndSweeps } from "./services/event-check-end.js";
import { ownerMoveRefusal, watchingSweep } from "./services/watching-state.js";
import { parkWaitingChecks, splitStuckWatches } from "./services/after-merge-check-tickets.js";
import { openBlockers } from "./services/ticket-links.js";
import { landingTurnAlertSweep, usualCiWait, usualMergeCheck } from "./services/landing-turn-eta.js";
import { softHold } from "./services/deploy-wait-hold.js";
import { checkGate } from "./services/check-gate.js";
import { RetroError, retroService } from "./services/retro.js";
import { workflowService } from "./services/workflow.js";
import { SkillError, skillsService } from "./services/skills.js";
import { skillAttentionService } from "./services/skill-attention.js";
import { skillProposalsService } from "./services/skill-proposals.js";
import { TicketChatError, ticketChatService } from "./services/ticket-chat.js";
import { ownerRepliesService } from "./services/owner-replies.js";
import { buildBrief, setMergeLineBanner } from "./services/brief.js";
import { lineBannerText } from "./services/merge-line-health.js";
import { wikiSemanticService } from "./services/wiki-semantic.js";
import { bossCostService } from "./services/boss-cost.js";
import { ownerAnswerEmbedLoop } from "./services/owner-answers.js";
import { meaningBriefLines, ticketMeaningEmbedLoop } from "./services/ticket-meaning.js";
import { SecondOpinionSettings, secondOpinionService } from "./services/second-opinion.js";
import { wikiService } from "./services/wiki.js";
import { UPDATE_ALERT_REASON, DEFAULT_LIMITS, OWNER_OVERRIDE_PRIORITY, schedulerService, type Limits } from "./services/scheduler.js";
import { raiseStraightCard, WorkKindError, workKindSettingsService } from "./services/work-kind-settings.js";
import { checkWakeModel, wakeModelOverview, writeWakeModelKind, WakeModelError } from "./services/wake-models.js";
import { wizardMemoryLine, readRunnerAgents } from "./services/check-limit.js";
import { exportCompany } from "./services/company-export.js";
import { applyPackage, checkImportPreconditions, fetchPointedSkills, ImportError, previewPackage, readPackage } from "./services/company-import.js";
import { importChecklist } from "./services/import-checklist.js";
import { mcpRoutes } from "./mcp.js";
import { PrivateDetailsRejected, privateDetailsService } from "./services/private-details.js";
import { scanListReader, type ScanListWarning } from "./services/scan-list.js";
import { SecretRejected, secretsService, type LiveValidator } from "./services/secrets.js";
import { checkDispatcher } from "./services/check-dispatcher.js";
import { checkWorkersService } from "./services/check-workers.js";
import { checkWorkerSocketRoutes } from "./routes/check-worker-socket.js";
import { checkBundleRoutes } from "./routes/check-bundles.js";
import { checkBundleStore } from "./services/check-bundles.js";
import { CheckBundleInfo, type GoLiveWait } from "@boss-man/shared";
import { goLiveNote, openUpdateCards } from "./services/go-live-note.js";
import { checkRequestService, projectCheckCommand } from "./services/check-request.js";
import { checkQueue } from "./services/check-queue.js";
import { retierWaiting, trainFacts } from "./services/merge-train.js";
import { runnerCaughtUpTo, runnerIngestWaiting, runnerSocketRoutes } from "./routes/runner-socket.js";
import { serverAdminRoutes } from "./routes/server-admin.js";
import { settingsLimitsRoutes } from "./routes/settings-limits.js";
import { emailSettingsRoutes } from "./routes/email-settings.js";
import { weeklySummaryRoutes } from "./routes/weekly-summary.js";
import { weeklySummaryService } from "./services/weekly-summary.js";
import { PENPOT_ENV, penpotRoutes } from "./routes/penpot.js";
import { netguardExtrasRoutes } from "./routes/netguard-extras.js";
import { mailerService } from "./services/mailer.js";
import { wikiRoutes } from "./routes/wiki.js";
import { skillRoutes } from "./routes/skills.js";
import { policyRoutes } from "./routes/policy.js";
import { projectRoutes } from "./routes/projects.js";
import { chatgptSigninRoutes } from "./routes/chatgpt-signin.js";
import { spendReportRoutes } from "./routes/spend-report.js";
import { judgeReportRoutes } from "./routes/judge-report.js";
import { featureRoutes } from "./routes/features.js";
import { DateStr, companyExists, objectiveRoutes, roadmapRoutes } from "./routes/roadmap.js";
import { searchRoutes } from "./routes/search.js";
import { deviceRoutes, notificationRoutes, notificationSettingsRoutes, ntfySetupSaver, phoneApproveRoutes, preferenceRoutes } from "./routes/devices-notifications.js";
import { agentRunsRoutes } from "./routes/agents-runs.js";
import { ticketRecordRoutes } from "./routes/ticket-record.js";
import { createMemorySampler, readRssAndPeak } from "./services/memory-sampler.js";
import { readNativeDetail } from "./services/native-memory.js";
import { createLeader, type Leader } from "./leader.js";
import { attachStandbyConnectionClose } from "./standby-connections.js";
import { diskService, type DiskLimits } from "./services/disk.js";
import { opencodeVacuumAlerts } from "./services/opencode-vacuum.js";
import { runnerOomAlerts } from "./services/runner-oom.js";
import { DEFAULT_LOGIN_LIMITS, loginLimiter, lockoutNoticeGate, type LoginLimits } from "./login-limit.js";
import { clearStoredSetupCode, setupCodesMatch } from "./setup-code.js";
import { refusedInputMessage } from "./refused-input.js";
import { policyRulesService } from "./services/policy-rules.js";
import { notificationsService } from "./services/notifications.js";
import { chatPushService } from "./services/chat-push.js";
import { webhookDeliveryService } from "./services/webhook-delivery.js";
import { alertDestinationRoutes } from "./routes/alert-destinations.js";
import { phoneApproveService } from "./services/phone-approve.js";
import { phoneLoginService } from "./services/phone-login.js";

/** The owner's timezone for times and days shown: the server's TZ when it's a zone name, else UK time. */
const OWNER_TZ = timeZoneOr(process.env.TZ);

/** Set on the blue/green colours only (deploy/truenas-bluegreen.yml); null on a single server. */
const colour = () => (process.env.BOSSMAN_COLOUR === "blue" || process.env.BOSSMAN_COLOUR === "green" ? process.env.BOSSMAN_COLOUR : null);
const STARTED_AT = new Date().toISOString();
// BOS-2799: an image install is told its release by the updater (BOSSMAN_VERSION); package.json stays 0.0.0 until the package is stamped.
const SERVER_VERSION = process.env.BOSSMAN_VERSION?.trim() || (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export type AppOptions = {
  db: Db;
  master: MasterKey;
  liveValidator?: LiveValidator;
  /** Tests only: extra TLS options for the outgoing mail connection (a test CA). */
  mailTlsOptions?: import("node:tls").ConnectionOptions;
  /**
   * Mark cookies Secure: true always (default), false never (plain-HTTP development), or "auto" to
   * decide per request from req.protocol, which is https only behind a trusted proxy (BOS-242).
   */
  secureCookies?: boolean | "auto";
  /** Exact addresses of the proxies whose X-Forwarded-* headers are believed (BOS-242). Never "true". */
  trustedProxies?: string[];
  /** Fastify's logger: on, off, or options (tests pass a stream to read what is logged). */
  logger?: FastifyServerOptions["logger"];
  /** BOS-3416: when an owner GET counts as slow and its time limit (defaults 5 s and 60 s); tests lower them. */
  ownerGetTiming?: { slowMs?: number; limitMs?: number };
  /** BOS-4318: rolling window for the 4-pushes-per-minute per-repository GitHub push cap (default 60 s); tests shorten it. */
  githubPushWindowMs?: number;
  /** Quiet time before a wiki page is embedded after a write. Default 30s. */
  semanticDebounceMs?: number;
  /** Runner heartbeat interval; tests shorten it. */
  heartbeatMs?: number;
  /** BOS-1436: where check bundles wait for their worker (else BOSSMAN_CHECK_BUNDLE_DIR, else under the OS temp folder); tests give their own. */
  checkBundleDir?: string;
  /** Launch-safety limits (R30); defaults in DEFAULT_LIMITS. */
  limits?: Partial<Limits>;
  /** Start a scheduler pass as soon as a wake is queued; on unless a test turns it off (R85). */
  tickOnWake?: boolean;
  /** Hold every run until its runner's report proves the fence and the network guard (DR-049 point 1). main.ts sets it; most tests build without a runner report. */
  requireRunnerProof?: boolean;
  /** BOS-5187: hold wakes for an agent with no account connected until an AI plan is connected. main.ts sets it; tests that build without an account still run. */
  holdNoPlan?: boolean;
  /** Where runners put each ticket's workspace. */
  workspaceRoot?: string;
  /** Stale-blocker and stalled-run thresholds (R21, R32). */
  sweepLimits?: Partial<SweepLimits>;
  /** Replaces the runner lookup of a ticket's branch head in the missed-work sweep (tests). */
  branchHead?: (ticketId: string) => Promise<string | null>;
  /** Review-loop and circular-failure limits (R49, R50). */
  loopLimits?: Partial<LoopLimits>;
  /** The built web UI (apps/web/dist). Without it the server is API-only, e.g. under `vite dev`. */
  webDir?: string;
  /** Login failures allowed per address and per username in a window (R45). */
  loginLimits?: LoginLimits;
  /** Default disk cap and how long done tickets keep their worktrees (R54). */
  diskLimits?: Partial<DiskLimits>;
  /** Outbound HTTP, e.g. phone pushes; tests replace it. */
  fetch?: typeof fetch;
  /**
   * BOS-3485: read a model's price from the provider's own price list when a run uses a model with none. On in the
   * real server (main.ts); off by default so a test that ends a run never reaches the internet. A test turns it on with
   * its own `fetch`.
   */
  priceLookups?: boolean;
  /** BOS-1070: shorter waits for GitHub CI at the merge gate; tests only. */
  ciTiming?: Partial<CiTiming>;
  /** The portal's own address for share links, e.g. http://192.0.2.10:3111; without it links use the owner's address. */
  portalUrl?: string;
  /** Rate limits on the public feedback portal; tests lower them. */
  portalLimits?: Partial<PortalLimits>;
  /** Clock for scheduling, sweeps and ranking; tests move it forward. */
  now?: () => Date;
  /** Server-health readings (BOS-640); tests pass made-up rss, memory limit and freezes. */
  serverHealth?: Partial<Pick<ServerHealthDeps, "rssMb" | "memoryLimit" | "stallsSince">>;
  /** The runner launcher (R55), when BOSSMAN_LAUNCHER=1. */
  launcher?: LauncherOptions;
  /** BOS-3869: how often to ask the launcher whether a long purge is still running (tests shorten it). */
  launcherPurgePollMs?: number;
  /** BOS-3869: how long a purge may run before it is recorded as failed and retried later (tests shorten it). */
  launcherPurgeDeadlineMs?: number;
  /** BOS-5077: how long one launcher request may wait before it is treated as timed out (tests shorten it; default 90 s). */
  launcherCallTimeoutMs?: number;
  /** DNS lookup for the network-guard page's "resolves to a private address" check (BOS-791); tests pass a made-up one. */
  lookup?: HostLookup;
  /** The folder shared with the host deployer (docs/09-self-deploy.md); self-deploy is off without it. */
  deployerDir?: string;
  /** How long a runner update waits for runs to finish before asking the owner (default 30). */
  drainMinutes?: number;
  /** How long a recreated runner has to reconnect before the update is reported as a problem (ms, default 5 minutes). */
  drainReconnectMs?: number;
  /** BOS-1954: how long a drain pass waits for a scheduling pass to end (tests make it short). */
  drainSettleMs?: number;
  /** Who is in charge (leader.ts). Default: a lone server that always leads. */
  leader?: Leader;
  /** One-time setup code required on POST /api/setup before the first owner exists (BOS-4208). */
  setupCode?: string;
};

const Credentials = z.object({ username: z.string().trim().min(1).max(64), password: z.string().min(12).max(256) });
const SetupCredentials = Credentials.extend({ setupCode: z.string().max(128).optional() });
const Uuid = z.string().uuid();
const IdParam = z.object({ id: Uuid });
// An address for the activity log: no login, query or fragment, which could carry a secret.
function plainUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "address not shown";
  }
}

/** Unique-violation detection across node-postgres and PGlite, including Drizzle's wrapper. */
function pgCode(err: unknown): string | undefined {
  let e: unknown = err;
  for (let i = 0; i < 3 && e; i++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

// The UI is one static page that only talks to this origin, so the policy can be strict.
const WEB_CSP = "default-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

/** Serves the built web UI. Hashed assets are cached for good; the page itself never is. */
async function serveWeb(app: FastifyInstance, root: string) {
  await app.register(fastifyStatic, {
    root,
    wildcard: false,
    cacheControl: false,
    index: ["index.html"],
    // The build writes a .br/.gz sibling next to each asset (BOS-411), so a request that accepts one is
    // answered from disk with no CPU per request. A sidecar is never a route of its own: only the
    // negotiation below may pick it, so nobody downloads one as a file. @fastify/static hands setHeaders
    // the sibling's path, so the immutable rule is applied to the original name.
    preCompressed: true,
    globIgnore: PRECOMPRESSED_SUFFIX_LIST.map((suffix) => `**/*${suffix}`),
    setHeaders(res, file) {
      res.header("cache-control", assetPathOf(file).includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache");
    },
  });
  app.addHook("onSend", async (req, reply) => {
    if (req.url.startsWith("/api/") || req.url === "/mcp") return;
    reply.header("content-security-policy", WEB_CSP);
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "same-origin");
  });
  app.setNotFoundHandler((req, reply) => {
    // The UI routes after "#", so anything else that isn't a file is simply not found.
    if (req.method === "GET" && !req.url.startsWith("/api/")) return reply.code(404).type("text/plain").send("Not found");
    return reply.code(404).send({ error: "Not Found", message: `Route ${req.method}:${req.url} not found`, statusCode: 404 });
  });
}

export async function buildApp(opts: AppOptions) {
  const { db, master } = opts;
  // Trust only the exact proxy addresses given (the Tailscale Serve hop), never every hop.
  // An owner's message can be a whole log (up to OWNER_MESSAGE_MAX characters, more once JSON-encoded and
  // with attachments added); the default 1 MiB body limit would refuse it before validation ever ran.
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: opts.trustedProxies?.length ? opts.trustedProxies : false, bodyLimit: 4 * 1024 * 1024 });
  // Keep recent server errors for the CEO's server_status tool (BOS-224), redacted.
  const errorBuffer = createErrorBuffer();
  const logError = app.log.error.bind(app.log);
  app.log.error = ((...args: unknown[]) => {
    const message = logMessage(args);
    if (message) errorBuffer.push(message, logCompany(args));
    return logError(...(args as Parameters<typeof logError>));
  }) as typeof app.log.error;
  await app.register(cookie);
  // A long owner message (up to OWNER_MESSAGE_MAX, plus the prompt around it) travels over the runner socket;
  // the default 1 MiB frame limit could cut it off, so allow room for it.
  await app.register(websocket, { options: { maxPayload: 4 * 1024 * 1024 } });

  // Event-loop stalls and GC pauses, with memory and what was in flight (BOS-432): logged, and shown in server_status.
  const stalls = createStallMonitor({ runnerSockets: () => app.websocketServer?.clients.size ?? 0, log: (line) => app.log.warn(line) });
  stalls.start();
  app.addHook("onClose", async () => stalls.stop());
  app.addHook("onRequest", async (req, reply) => {
    if (req.headers.upgrade) return; // a websocket is counted as a runner socket, not a request
    stalls.requestStarted(req, `${req.method} ${req.routeOptions.url ?? "unmatched"}`);
    reply.raw.once("close", () => stalls.requestEnded(req));
  });
  // BOS-3416: owner GETs over 5 s are logged and counted for server_status, and each has a 60 s limit (registered on the owner group below).
  const ownerTiming = ownerRouteTiming({ ...opts.ownerGetTiming, log: (line) => app.log.warn(line) });

  const secretsSvc = secretsService(db, master, opts.liveValidator);
  const mailer = mailerService(db, { reveal: (id) => secretsSvc.reveal(id), tlsOptions: opts.mailTlsOptions });
  // BOS-2195: the optional weekly email, sent Monday from 8 owner time (main.ts runs it on a timer).
  const weeklySummary = weeklySummaryService(db, {
    send: (m) => mailer.send(m),
    isConfigured: () => mailer.isConfigured(),
    localDayHour: (t) => ({ day: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(formatDate("en-US", t, { weekday: "short", timeZone: OWNER_TZ })) + 1, hour: Number(formatDate("en-GB", t, { hour: "2-digit", hourCycle: "h23", timeZone: OWNER_TZ })) }),
    now: opts.now,
    log: (m) => app.log.error(m),
  });
  const privateDetails = privateDetailsService(db, master);
  const funding = fundingService(db, { reveal: (id) => secretsSvc.reveal(id), fetch: opts.fetch, now: opts.now });
  const runners = runnersService(db, funding, { notify: (n) => notes.notify(n) });
  const notesSvc = notesService(db);
  const agentsSvc = agentsService(db, {
    now: opts.now,
    notify: (n) => notes.notify(n),
    catalog: (companyId) => models.forCompany(companyId),
    // BOS-3264: the role that does a starter regular job was hired; `starterJobs` is built below, before any hire can run.
    // BOS-5127: a Writer hired in a new Documents or Media company gives the CEO the copy-and-documents line.
    onHired: async (companyId, hired) => {
      await addWriterCeoLine(db, agentsSvc, companyId, hired).catch((e) => app.log.warn(`CEO Writer line for ${companyId}: ${e instanceof Error ? e.message : String(e)}`));
      await starterJobs.ensure(companyId);
    },
    // Tickets the CEO planned for a hire go to them once hired; one already taken or finished is left alone.
    assignPlanned: async (companyId, hired, ticketIds) => {
      for (const id of ticketIds) {
        const [t] = await db.select({ assignee: tickets.assigneeAgentId, state: tickets.systemState }).from(tickets).where(and(eq(tickets.id, id), eq(tickets.companyId, companyId)));
        if (!t || t.assignee || t.state === "done") continue;
        await work.updateTicket(id, { assigneeAgentId: hired.id, stateNote: `Assigned to ${hired.name}: the hire was approved.` }).catch((e) => app.log.warn(`Could not assign planned ticket ${id} to ${hired.name}: ${e instanceof Error ? e.message : String(e)}`));
      }
    },
  });
  const models = modelsService(db, { reveal: (id) => secretsSvc.reveal(id), fetch: opts.fetch, now: opts.now });
  const launch = launcherService(db, { runners, options: opts.launcher, fetch: opts.fetch, lookup: opts.lookup, purgePollMs: opts.launcherPurgePollMs, purgeDeadlineMs: opts.launcherPurgeDeadlineMs, callTimeoutMs: opts.launcherCallTimeoutMs, penpotUrl: (companyId) => secretsSvc.grantedValue(companyId, PENPOT_ENV.url) });
  // BOS-5077: the launcher's Claude Code fault note (reason and retry state), cached for a few seconds for the scheduler and the start check.
  const packFaultFor = claudePackFaultReader((companyId) => launch.status(companyId), { now: opts.now, ttlMs: 3_000 });
  // BOS-1582: the guard opens the company's Penpot from its PENPOT_URL grant, so a change to that grant re-sends the list.
  // BOS-4729: a provider-key grant change (or secret value replacement/deletion) can change the account a source reads,
  // so clear its old readings and cached model list when the resolved key actually changes.
  secretsSvc.onGrantChange(async (change) => {
    if (change.envName === PENPOT_ENV.url) void launch.syncAllow(change.companyId);
    for (const id of await funding.providerGrantChanged(change)) models.forget(id);
  });
  secretsSvc.onSecretChange(async (change) => {
    for (const id of await funding.secretChanged(change.secretId, { removed: change.removed, grants: change.grants, sourceIds: change.sourceIds })) models.forget(id);
  });
  // BOS-2335: the second-account card closes when GIT_CI_TOKEN is granted, not at the next merge.
  watchCiTokenGrant(secretsSvc, db);
  // BOS-4727: agents with no account whose company login is proven to be a shared plan's own go on that plan, and come off it
  // when that is no longer so. Run at every start (main.ts) and when a login, a subscription or its shares change. It never
  // throws. One pass at a time: the last one always reads the logins as the last change left them.
  let lastLink: Promise<number> = Promise.resolve(0);
  const linkSameLogin = () => (lastLink = lastLink.then(() => linkSameLoginAgents(db, { reveal: (id) => secretsSvc.reveal(id), log: (m) => app.log.info(m) })));
  secretsSvc.onGrantChange(({ envName }) => {
    if (isClaudeLoginName(envName)) void linkSameLogin();
  });
  const rules = policyRulesService(db);
  const notes = notificationsService(db, { reveal: (id) => secretsSvc.reveal(id), now: opts.now, fetch: opts.fetch, log: (m) => app.log.warn(m) });
  // BOS-3866: unprompted owner-chat messages reach the owner's phone, batched and held in quiet hours.
  const chatPush = chatPushService(db, { notes, quietHours: async () => (await notes.getSettings()).quietHours, timeZone: OWNER_TZ, now: opts.now, log: (m) => app.log.warn(m) });
  setDecisionSettledListener((decisionId) => notes.clearPush(decisionId));
  // BOS-3461: the company whose CEO gets every server-level card and alert, as the owner chose it in Settings → Server
  // and runner → This server (the oldest company by default). A fallback from that choice tells the owner once.
  const serverCo = () => serverCompany(db, { notify: (n) => notes.notify(n) });
  // BOS-2199: Slack, Discord and webhook destinations. The hook returns at once; a send never holds up an alert.
  const webhooks = webhookDeliveryService(db, { reveal: (id) => secretsSvc.reveal(id), notifyOwner: (n) => notes.notify({ companyId: null, level: "flag", link: "#/notifications", ...n }), fetch: opts.fetch, lookup: opts.lookup, now: opts.now, log: (m) => app.log.warn(m) });
  notes.setAlertHook((a) => webhooks.onAlert(a));
  // Which add-ons are running (DR-023, BOS-521), for server_status and the card lint's R9. Every route that raises a
  // card reads it through addonFacts, and a failed read is "unknown" for all (warnings only), never a refused card.
  const addonsSvc = addonsService(db, { trustedProxies: opts.trustedProxies ?? [], notifySettings: () => notes.getSettings(), phoneTest: () => notes.testStatus(), now: opts.now });
  // The host deployer's add-on report (BOS-419) is merged in; the worse state wins when the two disagree.
  const addonFacts = async () => {
    const own = await addonsSvc.facts().catch(() => unknownAddons("Boss Man couldn't read the add-on state just now"));
    const reported = await hostFacts.reportedAddons().catch(() => ({}));
    return mergeHostAddons(own, reported, new Date().toISOString());
  };
  // The socket peer, not req.ip: the edge is the hop itself, and X-Forwarded-For is the client's to set.
  app.addHook("onRequest", async (req) => addonsSvc.noteRequest(req.socket.remoteAddress));
  const leader = opts.leader ?? createLeader();
  // BOS-4808: close idle keep-alive sockets on step-down and send Connection: close while standby.
  attachStandbyConnectionClose(app, leader);
  // A standby holds no runner: on demotion every runner socket is closed with 1013 ("try again later"), and they retry.
  leader.onDemote(() => {
    for (const c of app.websocketServer.clients) c.close(1013, "standby");
  });
  // A standby serves reads and login, nothing that changes or sends anything. Runner and agent paths are closed to it entirely.
  const STANDBY_WRITES = new Set(["/api/login", "/api/logout"]);
  app.addHook("onRequest", async (req, reply) => {
    if (leader.isLeader()) return;
    const path = req.url.split("?")[0]!;
    const write = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    // Check bundles (BOS-1436) live in the leader's folder only, so a standby refuses their downloads too.
    const blocked = path.startsWith("/api/runner/") || path.startsWith("/api/check-worker/") || path.startsWith("/api/check-bundles/") || path === "/mcp" || (write && path.startsWith("/api/") && !STANDBY_WRITES.has(path));
    if (!blocked) return;
    // A moved-away copy (BOS-4041) is not switching over, so "try again" would be wrong there.
    const why = leader.standbyReason();
    const message = why ? `${why.charAt(0).toUpperCase()}${why.slice(1)}.` : "Boss Man is switching to its new copy. Try again in a moment.";
    return reply.code(503).header("retry-after", "2").send({ error: "standby", message });
  });
  // The server-owned check queue (DR-003, BOS-316), always on since BOS-1503; wake is filled in once the scheduler exists.
  let checkWake: ((agentId: string, w: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>) | undefined;
  let checkHold: ReturnType<typeof checkHoldService> | undefined;
  // BOS-2284: set where the GitHub-CI pre-flight is built (below); the check that ended starts or drops the run that waited for it.
  let ciPreflightLate: { onQuickEnded: (job: { kind: string; ticketId: string }) => Promise<void>; holdState: (ticketId: string, head: string) => Promise<PreflightHoldState>; budgetWait: (ticketId: string) => string | null; retryDeferred: () => Promise<{ started: number }>; isRunning: (ticketId: string) => boolean } | undefined;
  // BOS-1093: a set private-details list that can't be read says so once, in the log and to the owner, and the scan runs its secret rules only.
  const scanListWarning: ScanListWarning = {
    log: (m) => app.log.warn(m),
    notify: (n) => notes.notify({ companyId: null, agentId: null, level: n.level, title: n.title, body: n.body, link: n.link }),
    isSet: () => privateDetails.isSet(),
  };
  // Check workers on other machines (DR-060, BOS-1435): their own table, token and socket; they take checks the runner has no slot for.
  const checkWorkersSvc = checkWorkersService(db);
  // BOS-1436: a worker's code comes as a git bundle the company runner packs and uploads here. Nothing in the folder
  // outlives a restart usefully (a worker asks again), so it starts empty.
  const bundleStore = checkBundleStore(opts.checkBundleDir ? { dir: opts.checkBundleDir } : {});
  bundleStore.clear();
  const checks = checkDispatcher(db, {
    // BOS-1471: while a runner drain is under way (image update or setting change) no new check goes to a runner about to be swapped.
    // BOS-2108: which wait it is, so the dispatcher stops only what that wait's WAIT_RULES row blocks (a worker keeps its quick checks).
    // BOS-2786: a wrap-up (the owner's or Boss Man's own) is its own row, which blocks every runner check as its message to
    // agents says ("no new checks either"); it used to be read through runnerCardHold, which leaves a wrap-up out, so merge
    // and quick checks kept starting during one.
    // BOS-3963: asked as "checks" (maintenance.ts checkHoldWait), so Boss Man's own wrap-up keeps checks held from its start.
    drainPending: checkHoldWait(db, () => opts.now?.() ?? new Date()),
    scanList: () => privateDetails.forRunner(),
    scanListWarning,
    send: (id, c) => runners.send(id, c),
    isConnected: (id) => runners.isConnected(id),
    can: (id) => runners.can(id, "check-jobs"),
    wake: (a, w) => checkWake?.(a, w) ?? Promise.resolve(null),
    log: (m) => app.log.warn(m),
    onEnded: async (job) => {
      // BOS-3567: a re-run on main's tip belongs to a merged ticket; its result is main's (check-queue mainTipResult), nothing to settle.
      if (isMainRerun(job)) return;
      await ciPreflightLate?.onQuickEnded(job).catch(() => undefined);
      return checkHold?.onEnded(job);
    },
    workers: checkWorkersSvc,
    bundles: {
      store: bundleStore,
      canPack: (id) => runners.can(id, "check-bundle"),
      // A first (full) bundle of a large repo takes a minute or two to pack and upload.
      pack: async (runnerId, cmd) => CheckBundleInfo.parse(await runners.request<unknown>(runnerId, (requestId) => ({ type: "check.bundle", requestId, ...cmd }), 10 * 60_000)),
    },
    isLeader: () => leader.isLeader(),
  });
  await checkWorkerSocketRoutes(app, checkWorkersSvc, { heartbeatMs: opts.heartbeatMs, isLeader: () => leader.isLeader(), checks });
  await checkBundleRoutes(app, db, { store: bundleStore, runners, workers: checkWorkersSvc, checks });
  // After-merge checks that waited for go-live (BOS-1021) start when the server commit or the runner image catches up; review exists further down.
  let releaseGoLive: ((companyId: string) => Promise<unknown>) | undefined;
  await runnerSocketRoutes(app, runners, secretsSvc, { heartbeatMs: opts.heartbeatMs, isLeader: () => leader.isLeader(), checks, onImage: (companyId) => releaseGoLive?.(companyId) ?? Promise.resolve(),
    // BOS-1161: a finished runner rebuild closes the cards that named it in clearsWhen. The rest are no longer flagged or
    // their authors woken (BOS-3682): a card keeps its own route and deadline.
    onRebuilt: async (companyId) => {
      const closed = await clearing.check();
      if (closed) await notes.syncDecisions();
      // BOS-4193: runner code that just reached the runners can finish a feature whose last ticket closed at merge.
      await feedback.syncLiveFeatures(companyId).catch(() => undefined);
    } });
  // The live commit each company's server runs (BOS-284): a deploy, a switch-back, a rollback or a
  // restart after a hand-apply wakes the Release Manager. Its deps are filled in further down.
  const releaseLog = releaseLogService(db, {
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    notify: (agentId, input) => scheduler.notify(agentId, input),
    closeTicket: (id) => work.updateTicket(id, { state: "done" }),
    notifyOwner: (n) => notes.notify({ ...n, agentId: null }),
    afterLive: (companyId) => releaseGoLive?.(companyId) ?? Promise.resolve(),
    // BOS-4193: a new live commit re-runs the feature release rule, so a feature whose last ticket closed at merge releases now its code runs.
    afterLiveChange: (companyId) => feedback.syncLiveFeatures(companyId),
    // DR-052: go-live setup cards are filled and checked with the host's facts, like every other owner card.
    // hostFacts is created just below; this only runs on a later release pass.
    // BOS-1650: the values behind `[when <fact>]` steps come from the same record server_status shows; null when it can't be read.
    ownerSetupFacts: async () => ({ ...(await ownerSetupFacts(hostFacts)), when: { "network guard allow line can go": await netguardAllow().then((r) => (r ? r.lineCanGo : null)).catch(() => null) } }),
    log: (m) => app.log.warn(m),
  });
  // What each host says about itself (BOS-427), for the owner-card lint's R6 and the hand-apply cards' host line.
  // BOS-4655: on an image install (no host.json), falls back to the updater's per-container memory and log-limit readings.
  let imageContainersLate: (() => Promise<ImageContainersReport | null>) | null = null;
  let imageContainersLastAtLate: (() => string | null) | null = null;
  const hostFacts = hostFactsService({
    dir: opts.deployerDir,
    db,
    now: opts.now,
    imageContainers: () => (imageContainersLate ? imageContainersLate() : Promise.resolve(null)),
    imageContainersLastAt: () => (imageContainersLastAtLate ? imageContainersLastAtLate() : null),
    log: (m) => app.log.warn(m),
  });
  // BOS-2336: Boss Man's own owner cards (raiseOwnerTodo) are checked against this host's reported facts before they go out.
  setOwnerTodoFacts(() => ownerSetupFacts(hostFacts));
  const deviceProfiles = deviceProfilesService(db);
  const ownerPreferences = ownerPreferencesService(db);
  // BOS-3850: the merge queue is built further down; the deploy rule reads its line size and held-behind-fix count through this holder.
  let mergeLineForDeploy: (companyId: string) => Promise<{ count: number; heldByFix: Map<string, number> }> = async () => ({ count: 0, heldByFix: new Map() });
  const selfDeploy = selfDeployService(db, { dir: opts.deployerDir, notify: (n) => notes.notify(n), releaseLog, hosts: () => hostFacts.hosts(), deployerScript: () => hostFacts.deployerScript(), launcherCommit: async () => (launch.enabled ? await hostFacts.launcherImageCommit() : undefined), facts: async () => Object.fromEntries(Object.entries((await hostFacts.sync()).facts).map(([k, f]) => [k, f.value])), mergeLine: (companyId) => mergeLineForDeploy(companyId), refreshCardNotice: (decisionId) => notes.refreshDecisionCard(decisionId), log: (m) => app.log.warn(m),
    // BOS-1648: the CEO is woken once when Boss Man can't tell whether a runner update is needed.
    wake: (agentId, input) => scheduler.notify(agentId, input),
    // BOS-2609: a failed update opens its own diagnosis ticket.
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    // Both colours, the same probe Settings shows: the runner trial ends as soon as the standby is stopped (BOS-953). `build` is defined further down; this only runs per request.
    colours: () => probeColours(colour(), build),
    // Quiet = no agent run in flight (an owner chat doesn't count) and no merge landing: a few seconds' outage of the database or proxy would cut them short (BOS-487).
    // DR-008's memory-headroom check is not built; this is the part that exists today.
    hostQuiet: async () => {
      // A run row left open by a restart must not hold the card back for ever: runs that started over 6 hours ago don't count.
      // BOS-2088: the one "an update waits for it" rule (runner-busy.ts updateWaitCountsRun).
      const [live] = await db.select({ n: count() }).from(runsTable).where(and(isNull(runsTable.endedAt), updateWaitCountsRun(), sql`${runsTable.startedAt} > now() - interval '6 hours'`));
      return (live?.n ?? 0) === 0 && review.runningMerges().length === 0;
    } });
  const decisionsSvc = decisionsService(db, (runnerId, command) => runners.send(runnerId, command), opts.now, (runnerId) => runners.isConnected(runnerId), (m) => app.log.error(m), opts.workspaceRoot ?? "/home/node/workspaces");
  runners.setPermissionHook((runner, event) => decisionsSvc.onPermissionRequest(runner, event));
  // BOS-3513: a card the owner took back is open again, so its push comes off the phone and its notice reads as new.
  decisionsSvc.setPushClearHook((decisionId) => notes.clearPush(decisionId));
  // Phone Approve (BOS-243): the decision push asks it for an Approve button; a tap answers through decisionsSvc.
  const phoneApprove = phoneApproveService(db, {
    getSettings: () => notes.getSettings(),
    reveal: (id) => secretsSvc.reveal(id),
    pushPlain: (n) => notes.pushPlain(n),
    answer: (id, answer, extra) => decisionsSvc.answer(id, answer, extra),
    now: opts.now,
    fetch: opts.fetch,
  });
  notes.setApproveHook(phoneApprove);
  // What Boss Man itself spends on a paid model outside an agent run (BOS-3334): wiki meaning search, the second
  // opinion and the model list. Recorded against the funding source that holds the key, batched, flushed on close.
  const bossCosts = bossCostService(db, { log: (m) => app.log.warn(m) });
  app.addHook("onClose", async () => bossCosts.flush());
  // The optional model second opinion on permission cards (BOS-338): off until the owner sets it up.
  const secondOpinion = secondOpinionService(db, { reveal: (id) => secretsSvc.reveal(id), fetch: opts.fetch, workspaceRoot: opts.workspaceRoot ?? "/home/node/workspaces", now: opts.now, costs: bossCosts });
  decisionsSvc.setSecondOpinion(secondOpinion);
  app.addHook("onClose", async () => decisionsSvc.drainSecondOpinions());
  // BOS-4318: late binding for services constructed before githubWrites so deploy tags and adoptMerge pushes share the per-repository 4/min push cap.
  let githubWritesLate: GithubWriteLimiter | null = null;
  const deploysSvc = deploysService(db, {
    now: opts.now,
    // DR-033: the runner resolves a deploy's commit and moves its tag; a tag it can't move goes to the CEO (`alerts` is built below).
    runners,
    alert: (input) => alerts.raise(input),
    log: (m) => app.log.warn(m),
    runGithubPush: (repo, fn) => (githubWritesLate ? githubWritesLate.runPush({ repo, token: "GIT_TOKEN", kind: "push" }, fn) : fn()),
    // BOS-1472: the host deployer's staging lane (its own files; off until the host sets STAGING_DIR).
    staging: { on: () => selfDeploy.stagingLane(), submit: (id, commit, by) => selfDeploy.writeStagingRequest(id, commit, by), origin: () => selfDeploy.stagingOrigin(), status: () => selfDeploy.stagingStatus(), pending: () => selfDeploy.stagingPending() },
    onShipped: async (ticketId) => {
      const [t] = await db.select({ featureId: tickets.featureId }).from(tickets).where(eq(tickets.id, ticketId));
      await feedback.syncFeature(t?.featureId);
    },
  });
  const chapters = chaptersService(db, { now: opts.now });
  const feedback = feedbackService(db, {
    now: opts.now,
    // BOS-4261: a saved note wakes Support (the one who triages the inbox), batching notes into one wake in the
    // scheduler; without a Support agent the wake falls back to the CEO, under the owner's CEO-triage setting.
    onNote: async (n) => {
      if (n.state !== "unprocessed") return;
      const support = await supportAgentFor(db, n.companyId);
      if (support) {
        if (n.createdByAgentId === support.id) return;
        const defer = n.source === "portal" ? await portalFeedbackWakeDeferral(db, support.id, opts.now?.() ?? new Date()) : undefined;
        await scheduler.notify(support.id, { reason: FEEDBACK_NOTE_REASON, priority: 1, note: feedbackNoteWakeText(n, { forCeo: false }), ...(defer ? { defer } : {}) });
        return;
      }
      if (!(await feedback.settings(n.companyId)).ceoTriage) return;
      const ceo = await ceoAgentFor(db, n.companyId);
      if (!ceo || n.createdByAgentId === ceo.id) return;
      const pausedSupport = await hasPausedSupport(db, n.companyId);
      const defer = n.source === "portal" ? await portalFeedbackWakeDeferral(db, ceo.id, opts.now?.() ?? new Date()) : undefined;
      await scheduler.notify(ceo.id, {
        reason: FEEDBACK_NOTE_REASON,
        priority: 1,
        note: feedbackNoteWakeText(n, { forCeo: true, pausedSupport }),
        feedbackForCeo: true,
        feedbackPausedSupport: pausedSupport,
        ...(defer ? { defer } : {}),
      });
    },
    onReleased: (f) => notes.notify({ companyId: f.companyId, level: "note", title: `Released: ${f.title}`, body: "Every ticket delivering it is done.", link: `#/features/${f.companyId}/${f.id}` }),
    // BOS-2686: a merge is live once the server runs it; a fresh server has nothing recorded yet, so it is its own commit.
    liveCommit: () => process.env.BOSSMAN_COMMIT || null,
    log: (m) => app.log.warn(m),
  });
  // The scheduler is made below; the chat only needs it once a message is sent.
  const trace = chatTraceService();
  const chat = chatService(db, {
    notify: (agentId, input) => scheduler.notify(agentId, input),
    // BOS-4404: a chat run that never started is asked again later, not at once.
    later: (agentId, input, until, why) => scheduler.wake({ ...input, agentId, defer: { until, why } }),
    workspaceRoot: opts.workspaceRoot ?? "/home/node/workspaces",
    trace,
    flag: (n) => notes.notify({ ...n, level: "flag" }),
    // BOS-3656: a message sent while the agent is answering goes into that run, no interrupt; the company's runner is found as the scheduler's steer does.
    steer: async (companyId, runId, text) => {
      const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, companyId));
      return !!runner && runners.send(runner.id, { type: "run.message", runId, text, interrupt: false, steer: true });
    },
    // DR-069 D2: read lazily, because the git host service and the host facts are made further down.
    // BOS-2116: lazy, because the semantic service is made further down.
    meaning: (companyId, ownerText) => meaningBriefLines(db, companyId, ownerText, { embedder: (c) => semantic.ticketEmbedder(c), wiki: (c, q) => semantic.similar(c, q) }),
    named: { addons: () => addonFacts(), serverHost: () => hostFacts.serverHost(), gitTokenProbe: (companyId) => gitTokenProbe(companyId), limits: async () => { const l = await scheduler.limitsInForce(); return { allCompanies: l.allCompanies, background: l.background }; }, now: opts.now },
    now: opts.now,
  });
  const chatSilence = chatSilenceService(db, { notify: (agentId, input) => scheduler.notify(agentId, input), trace, now: opts.now });
  const pa =paService(db, {
    notify: (agentId, input) => scheduler.notify(agentId, input),
    now: opts.now,
    auditRate: Number(process.env.PA_AUDIT_RATE ?? 0.1),
    timeZone: async () => (await notes.getSettings()).quietHours?.timeZone,
  });
  // BOS-4495: clean-with-main and migration-adoption tries go one at a time per runner, not across companies: a silent
  // runner only holds its own company's releases. A try that gets no answer (timeout or offline/disconnected runner)
  // trips the queue for the batch, so the tries queued behind it decline at once as no_answer instead of each waiting a
  // full MERGE_WAIT_MS in turn. The trip outlasts an empty queue, so tickets released one after another cost one wait too;
  // it clears when the runner answers or reconnects, or after an idle window when the next try probes it again. A queue
  // still tripped is kept so that state is not lost; idle queues without a trip are pruned.
  // shortcut: in-process per-runner queues, pruned when idle; lost on restart harmlessly because the sweep re-releases held tickets.
  const cleanTries = new Map<string, ReturnType<typeof oneAtATime>>();
  const withRunnerTries = <T>(runnerId: string, work: () => Promise<T>, opts?: { noAnswer?: (result: T) => boolean; whenTripped?: () => T }): Promise<T> => {
    let q = cleanTries.get(runnerId);
    if (!q) {
      q = oneAtATime();
      cleanTries.set(runnerId, q);
    }
    const queue = q;
    return queue(work, opts).finally(() => {
      if (queue.canDrop() && cleanTries.get(runnerId) === queue) cleanTries.delete(runnerId);
    });
  };
  runners.onConnect((runnerId) => {
    const q = cleanTries.get(runnerId);
    if (!q) return;
    q.clearTrip();
    if (q.canDrop() && cleanTries.get(runnerId) === q) cleanTries.delete(runnerId);
  });
  // BOS-4495: two overlapping releases of one ticket join the first one's try, instead of the second reading a stale held
  // state and moving the ticket to Ready after the first already returned it to review.
  // BOS-4573: only releases of the same hold join. One for a newer hold must not take the older one's answer.
  // shortcut: in-process in-flight release dedupe; lost on restart harmlessly because a fresh release re-reads the ticket.
  const releaseInFlight = new Map<string, Promise<ReturnHeldOutcome>>();
  const releaseHeldOnce = (ticketId: string, under: HoldStamp | undefined, run: () => Promise<ReturnHeldOutcome>): Promise<ReturnHeldOutcome> => {
    const key = under ? `${ticketId}:${under.heldAt}:${under.holds}` : ticketId;
    const existing = releaseInFlight.get(key);
    if (existing) return existing;
    const p = run()
      .catch(() => ({ returned: false }))
      .finally(() => {
        if (releaseInFlight.get(key) === p) releaseInFlight.delete(key);
      });
    releaseInFlight.set(key, p);
    return p;
  };
  const scheduler = schedulerService(db, {
    runners,
    packFault: packFaultFor,
    chapters,
    chat,
    funding,
    deploys: deploysSvc,
    onFeature: (id) => feedback.syncFeature(id),
    limits: opts.limits,
    workspaceRoot: opts.workspaceRoot,
    now: opts.now,
    // BOS-3726: record the branch head when a stepped-down run starts, so only a commit during the run counts.
    branchHead: opts.branchHead ?? ((ticketId) => review.head(ticketId)),
    // BOS-2780: runsSvc is built further down; this only runs when a held Ready ticket ends an idle run.
    cancelRun: (runId, reason) => runsSvc.cancel(runId, undefined, reason),
    // BOS-2968: `review` is built further down; this only runs when a ticket's reviews are about to open.
    recordFiles: (ticketId) => review.recordFiles(ticketId),
    // BOS-3143: `review`, `runners` and `checkHold` are built further down; this only runs when a same-file hold lifts.
    returnHeldToReview: (ticketId, under) =>
      releaseHeldOnce(ticketId, under, () =>
        returnHeldToReviewOutcome(db, ticketId, {
          head: (id) => review.diff(id).then((d) => (d.unsynced ? null : d.head)).catch(() => null),
          cleanWithMain: async (id) => {
            const [t] = await db.select({ projectId: tickets.projectId, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, id));
            const [runner] = t ? await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, t.companyId)) : [];
            const [p] = t ? await db.select({ defaultBranch: projects.defaultBranch }).from(projects).where(eq(projects.id, t.projectId)) : [];
            if (!t || !runner || !p) return { clean: false, why: "no_runner" } as const;
            // BOS-4495: one try at a time per runner (not per server, so one company's silent runner never holds another's
            // releases), each with the runner to itself for its full wait; only a clash is the branch's fault. Only a real
            // timeout or an offline/disconnected runner (RunnerTimeout/RunnerGone) trips the batch; an error reply or a
            // verdict about this one ticket (lost workspace, main moved) does not, so the branches behind it still run.
            return withRunnerTries(
              runner.id,
              async (): Promise<CleanVerdict> => {
                try {
                  const r = await runners.request<MergeResult>(runner.id, (requestId) => ({ type: "workspace.merge", requestId, projectId: t.projectId, ticketId: id, target: p.defaultBranch, message: "Check before review", phase: "prepare" }) as never, MERGE_WAIT_MS);
                  return cleanVerdictOf(r);
                } catch (err) {
                  const detail = String((err as Error)?.message ?? err).slice(0, 200);
                  if (err instanceof RunnerTimeout || err instanceof RunnerGone) return { clean: false, why: "no_answer", detail };
                  return { clean: false, why: "try_failed", detail };
                }
              },
              { noAnswer: (v) => !v.clean && v.why === "no_answer", whenTripped: () => ({ clean: false, why: "no_answer", detail: "the runner stopped answering; waiting for it to answer or reconnect" }) as const },
            );
          },
          adoptMigrations: async (id) => {
            const [t] = await db.select({ projectId: tickets.projectId, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, id));
            if (!t) return null;
            const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, t.companyId));
            const [p] = await db.select({ defaultBranch: projects.defaultBranch, gitHost: projects.gitHost, repoUrl: projects.repoUrl }).from(projects).where(eq(projects.id, t.projectId));
            // Only a runner that has the step: an older one would drop the command and the branch would stay clashing.
            if (!runner || !p || !runners.can(runner.id, "migration-adopt")) return null;
            const parsedRepo = p.gitHost === "github" && p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
            const repoName = parsedRepo ? `${parsedRepo.owner}/${parsedRepo.repo}` : null;
            // BOS-4495: migration adoption shares the runner's repo lock with the clean-with-main try, so serialise it on
            // the same per-runner queue. A timed-out or offline adopt try trips the queue too (a runner that fails to
            // answer this also fails the tries behind it); an error reply about this ticket does not. A tripped queue
            // skips it (the clean-with-main try that follows reports no_answer).
            const attempt = await withRunnerTries<{ renamed: { from: string; to: string }[] | null; noAnswer: boolean }>(
              runner.id,
              async () => {
                try {
                  const sendAdopt = () => runners.request<AdoptMergeResult>(runner.id, (requestId) => ({ type: "workspace.adoptMerge", requestId, projectId: t.projectId, ticketId: id, target: p.defaultBranch }) as never, MERGE_WAIT_MS);
                  const r = repoName && githubWritesLate ? await githubWritesLate.runPush({ repo: repoName, token: "GIT_TOKEN", kind: "push" }, sendAdopt) : await sendAdopt();
                  return { renamed: r.status === "adopted" ? r.renamed : null, noAnswer: false };
                } catch (err) {
                  return { renamed: null, noAnswer: err instanceof RunnerTimeout || err instanceof RunnerGone };
                }
              },
              { noAnswer: (v) => v.noAnswer, whenTripped: () => ({ renamed: null, noAnswer: true }) },
            );
            return attempt.renamed;
          },
          settle: async (id) => checkHold?.settle(id),
          now: opts.now,
        }, under),
      ),
    quietHours: async () => (await notes.getSettings()).quietHours,
    notifyOwner: (n) => notes.notify({ ...n, agentId: null }),
    tickOnWake: opts.tickOnWake,
    requireRunnerProof: opts.requireRunnerProof,
    holdNoPlan: opts.holdNoPlan,
    log: (m, companyId) => (companyId ? app.log.error({ companyId }, m) : app.log.error(m)),
    // Loop and runaway alerts go up the alert ladder (BOS-64): Scrum Master, CEO, then the owner.
    alert: (companyId, question, o) => alerts.raise({ companyId, question, ...o }),
  });
  decisionsSvc.setWakeHook((w) => scheduler.notify(w.agentId, w));
  decisionsSvc.setUnlinkedHook((ticketId) => scheduler.releaseUnlinked(ticketId));
  // BOS-3953: every card close path can wake the CEO when a plan names the closed card.
  setPlanWakeHook((w) => scheduler.notify(w.agentId, w));
  // DR-058: a withdrawn owner card tells the feed (a quiet note) as well as Decisions.
  decisionsSvc.setNotifyHook((n) => notes.notify(n));
  const maintenance = maintenanceService(db, {
    fleet: async () => (launch.enabled ? launch.fleet() : []),
    rollback: (slug) => launch.rollback(slug),
    // BOS-993: the launcher is told "Checks at once" first, so a recreate always uses the current setting (it also covers a launcher that lost it).
    recreate: async (slug) => {
      await launch.setChecks(await checkQueueSvc.slots(), await readRunnerAgents(db, scheduler.limits)).catch(() => undefined); // an older launcher has no such call: the recreate still goes ahead
      return launch.recreate(slug);
    },
    connected: async (companyId) => {
      const [r] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, companyId));
      return !!r && runners.isConnected(r.id);
    },
    settled: () => scheduler.settled(),
    passInfo: () => scheduler.passInfo(),
    // BOS-1645: `review` is built further down; this only runs during a drain pass.
    landingMerges: () => review.landingMergesByCompany(),
    landingMergeIds: () => review.landingMergeIds(),
    // BOS-4473: the same gate count the deploy wait's checksRunning adds, so the wrap-up banner counts what that wait counts.
    gateChecksRunning: () => review.gateState().running,
    landingEndsAt: async () => (await review.landingWaitFacts()).endsAt,
    // BOS-2672: the owner's wrap-up is tied to the whole update chain it was pressed for (`deployWait` is built further down; this only runs on a pass).
    updateChain: (tied) => readUpdateChain(db, { wait: () => deployWait.get(), trialUntil: () => selfDeploy.trialUntil(), facts: () => selfDeploy.chainFacts() }, tied),
    tick: () => scheduler.tick(),
    notify: (n) => notes.notify(n),
    // BOS-2755: a runner update's end wakes the tickets watching for one.
    wake: (agentId, input) => scheduler.notify(agentId, input),
    // BOS-1377: the per-run Stop (runsSvc is built further down; this only runs when the owner answers a card).
    cancelRun: (runId) => runsSvc.cancel(runId, undefined, undefined),
    tellRunning: async (text) => {
      const live = await db.select({ id: runsTable.id, companyId: runsTable.companyId }).from(runsTable).where(and(isNull(runsTable.endedAt), sql`${runsTable.purpose} is distinct from 'chat'`));
      for (const r of live) {
        const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, r.companyId));
        // steer (BOS-1016): an agent in one long step gets this now, inside its turn, not when the step ends.
        if (runner) runners.send(runner.id, { type: "run.message", runId: r.id, text: `Message from Boss Man: ${text}`, interrupt: false, steer: true });
      }
    },
    // BOS-988: the same message, only to the runs the drain has not told yet, answering with the ones it reached.
    tellRuns: async (text, runIds) => {
      const reached: string[] = [];
      for (const runId of runIds) {
        const [r] = await db.select({ companyId: runsTable.companyId }).from(runsTable).where(and(eq(runsTable.id, runId), isNull(runsTable.endedAt)));
        if (!r) continue;
        const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, r.companyId));
        // BOS-3731: a run that can't be steered (OpenCode) reads the message only when its turn ends, which for it is the whole
        // job. atNextStep makes the runner cancel the turn at the next step so the message runs as the next one. The runner
        // says `steering: false` on run.started for such a run; a run that never said (an older runner, which would ignore atNextStep anyway) is sent as before.
        const [started] = await db.select({ payload: runnerEvents.payload }).from(runnerEvents).where(and(sql`${runnerEvents.payload}->>'runId' = ${runId}`, eq(runnerEvents.type, "run.started"))).orderBy(desc(runnerEvents.seq)).limit(1);
        const atNextStep = (started?.payload as { steering?: boolean } | undefined)?.steering === false;
        if (runner && runners.send(runner.id, { type: "run.message", runId, text: `Message from Boss Man: ${text}`, interrupt: false, steer: true, ...(atNextStep ? { atNextStep: true } : {}) })) reached.push(runId);
      }
      return reached;
    },
    // BOS-1954: the swap waited past its expected finish. Each affected company's CEO is woken once with only that
    // company's own work, through the reply lane (the only wake a drain lets through while work is going); the owner is not asked.
    wakeCeo: async (companyId, note, owner) => {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
      if (ceo) {
        await scheduler.notify(ceo.id, {
          reason: UPDATE_ALERT_REASON,
          ticketId: null,
          priority: 4,
          note,
          ownerCard: async () => {
            const targetCo = owner?.dedupeKey ? ((await serverCompany(db)) ?? companyId) : companyId;
            return !!(await raiseStraightCard(db, {
              companyId: targetCo,
              ...(owner?.dedupeKey ? { dedupeKey: owner.dedupeKey } : {}),
              question: owner?.question ?? `${note}\n\nNo agent checked this first because “Update and host alerts” is set to “Straight to me”.`,
            }));
          },
        });
      }
    },
    // `sweeps` is built further down; this only runs when a hold lifts.
    afterHold: (since, toldRunIds) => sweeps.resumeAfterUpdate(since, toldRunIds),
    dir: opts.deployerDir,
    // BOS-5186: on an image install, auto-drain runners left on an older image after an update moves release-current.json.
    imageInstallVersion: () => (process.env.BOSSMAN_IMAGE_INSTALL === "1" ? process.env.BOSSMAN_VERSION?.trim() || null : null),
    drainMinutes: opts.drainMinutes,
    reconnectMs: opts.drainReconnectMs,
    settleWaitMs: opts.drainSettleMs,
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  decisionsSvc.setMaintenanceHook(maintenance);
  // Every runner restart, with its reason, in the owner's feed (BOS-594). Planned ones are quiet notes; a crash
  // or out-of-memory restart is a flag, since runs were cut off with no warning and it may recur.
  runners.onRestart((runner, last) =>
    notes
      .notify({
        companyId: runner.companyId,
        agentId: null,
        level: last.reason === "crash or out of memory" ? "flag" : "note",
        title: `Runner restarted: ${last.reason}`,
        body: `${last.detail}${last.reason === "crash or out of memory" ? " Runs that were going are resumed by crash recovery. If this repeats, raise the runner's memory (BOSSMAN_RUNNER_MEMORY) or ask the CEO to look at Settings → Server and runner." : ""}`,
        link: "#/settings",
      })
      .catch((err) => app.log.warn({ err }, "runner restart notice failed")),
  );
  // Settings → Runner leads with the live state and keeps a past problem only as history (BOS-465).
  const runnerReport = runnerReportService(db, maintenance, {
    isConnected: (id) => runners.isConnected(id),
    connectedSince: (id) => runners.connectedSince(id),
    launcher: (companyId) => launch.status(companyId),
    launcherOn: () => launch.enabled,
  });
  const permLog = createPermissionLog({ log: (line) => app.log.info(line), now: opts.now, store: permissionStore(db) });
  decisionsSvc.setPermissionLog(permLog);
  // Memory logging (BOS-410 step 1). Built here so server_status can read it; main.ts starts it on
  // every process, standby too. Tests never start it, so no timer runs under vitest.
  const memory = createMemorySampler({
    everyMs: Number(process.env.BOSSMAN_MEMORY_LOG_MS ?? 0) || undefined,
    log: (sample) => app.log.info({ memory: sample }, "memory"),
    // What the off-heap part is made of (BOS-410 step 2: 15 GiB native with a 100 MiB heap on 5 Nov).
    native: () => readNativeDetail(),
    extra: () => {
      let sockets = 0;
      let socketBuffered = 0;
      for (const c of app.websocketServer?.clients ?? []) {
        sockets++;
        socketBuffered += c.bufferedAmount;
      }
      return { sockets, socketBufferedKiB: Math.round(socketBuffered / 1024), runnerEventsWaiting: runnerIngestWaiting() };
    },
    // Catch the moment of a burst (5 Nov: 2-3 GiB to 15 GiB in one go) and what was running then.
    jump: {
      read: readRssAndPeak,
      context: (windowMs) => stalls.activity(windowMs),
      log: (line) => app.log.warn({ memoryJump: line }, "memory jump"),
    },
  });
  // BOS-770: the owner's BOSSMAN_NETGUARD_ALLOW entries, and (BOS-791) what the guard opens by itself; null when neither
  // the launcher nor the host has anything to say.
  const netguardAllow = async () => {
    const [launcher, env, unavailable] = await Promise.all([
      launch.netguardConfig(),
      hostFacts.netguardEnv().catch(() => null),
      db
        .select({ companyId: runnersTable.companyId })
        .from(runnersTable)
        .where(sql`${runnersTable.sandbox}->'guard'->>'state' = 'absent'`)
        .catch(() => []),
    ]);
    if (!launcher && !env) return null;
    return netguardAllowReport({ launcher, env, ...(await launch.ownAllows()), guardUnavailable: unavailable.map((r) => r.companyId) });
  };
  // BOS-3477: the merge line's "last one expected by" time against what really landed (merge-estimates.ts).
  const mergeEstimates = mergeEstimateService(db);
  /**
   * BOS-4386: the banner the owner sees on Decisions for a company's merge line, from the Merge queue's one verdict, as one sentence.
   * The CEO's brief and server_status carry it, so the CEO never tells the owner something it contradicts. Called after `mergeQueue` is built.
   */
  async function mergeLineBannerOf(companyId: string): Promise<string | null> {
    const view = await mergeQueue.get(companyId);
    return view.line ? lineBannerText(view.line, (iso) => `${new Date(iso).toISOString().slice(11, 16)} UTC`) : null;
  }
  // BOS-3729: updates per day against held start minutes and restarted merges (update-impact.ts).
  const updateImpact = updateImpactService(db, opts.now);
  const serverStatus = serverStatusService(db, {
    updateWaits: () => currentUpdateWaits(),
    memory,
    netguardAllow,
    runLimits: (id) => scheduler.runLimits(id),
    mergeFailures: (id) => failuresForStatus(db, id),
    mergeEstimates: async (id) => estimateStatus(await mergeEstimates.read(id)),
    // BOS-3116: the same two figures the owner's update line shows, so "0 merge checks running" reads with its GitHub waits beside it.
    mergeChecks: async () => ({ running: review.gateState().running + (await serverWaitChecks(db)), waitingForGithub: await review.ciWaitCount() }),
    // BOS-4330: `reason` says what the hold is for and, for a server update (kind "server"), who or what started it; `endsAt`
    // is the end of the wait it is in (the time updateWaits gives) while it is on.
    holdRecords: async () => (await maintenance.history(5)).map((r) => ({ startedAt: r.startedAt.toISOString(), kind: r.kind, reason: r.reason, ...(r.kind === "server" && !r.endedAt ? { endsAt: r.deadline?.toISOString() ?? null } : {}), endedAt: r.endedAt?.toISOString() ?? null, endTitle: r.endTitle, stages: updateStages(r), wrapUpLines: r.events.filter((e) => e.text === "Wrap-up asked" || WRAP_LINE.test(e.text)).map((e) => `${e.at}: ${e.text}`) })),
    // BOS-4386: the owner's banner for the merge line, one sentence (read when asked, so `mergeQueue` below is built by then).
    mergeLineBanner: (id) => mergeLineBannerOf(id),
    updateImpact: (companyId) => updateImpact.recent(companyId),
    mergeTrain: (id) => mergeTrainStatus(db, id, undefined, (ticketId) => review.seatPhase(ticketId)),
    // BOS-2119: read when server_status is asked, after `review` below is built.
    landingTurns: (id) => review.landingTurnStatus(id),
    idleCheckSlots: async (id) => (await checkIdle.view(id)).map(idleView),
    role: () => leader.role(),
    isConnected: (id) => runners.isConnected(id),
    isSettling: (id, at) => runners.isSettling(id, at),
    connectedSince: (id) => runners.connectedSince(id),
    deploy: () => selfDeploy.overview(),
    // BOS-4040: on an images install (no host deployer), surface the updater's watchman status in server_status.
    updaterWatch: () => releaseWatch.watchStatus(),
    // Both colours, the same probe as GET /api/bluegreen (DR-020 E). `build` is defined further down; this only runs per request.
    colours: () => probeColours(colour(), build),
    hold: async () => {
      const h = await getHold(db);
      return h ? { reason: h.reason, since: h.since, deadline: h.deadline, force: h.force } : null;
    },
    swapping: (companyId) => runnerReport.swappingFor(companyId),
    errors: errorBuffer,
    stalls: () => stalls.summary(),
    slowOwnerRoutes: () => ownerTiming.summary(),
    cpuReserve: () => launch.cpuReserve(),
    permissions: (companyId: string) => permLog.summary(companyId),
    // Synthetic's cached quota, for the CEO's server_status in chat and runs (BOS-239).
    syntheticUsage: (companyId: string) => funding.syntheticUsage(companyId),
    dailyInstall: (companyId: string) => latestDailyInstall(db, companyId),
    claudeQuota: () => funding.claudeQuotaReports(),
    planShares: () => planShareAccuracy(db, new Date()),
    addons: addonFacts,
    hostFacts: () => hostFacts.sync(),
    // BOS-4721: the same stored host reports the Server health disk card reads.
    dockerDf: () => hostFacts.dockerDf(),
    backupsReport: () => hostFacts.backupsReport(),
    commit: process.env.BOSSMAN_COMMIT || "dev",
    startedAt: new Date(STARTED_AT),
    now: opts.now,
  });
  const engagementsSvc = engagementsService(db, { release: (ticketId) => decisionsSvc.release(ticketId), now: opts.now });
  engagementsSvc.setWakeHook((w) => scheduler.wake(w));
  decisionsSvc.setEngagementHook((id, approved) => engagementsSvc.approve(id, approved));
  decisionsSvc.setEngagementStepHook((companyId, ctx, answer, note) => engagementsSvc.answerStep(companyId, ctx, answer, note));
  deploysSvc.setWakeHook((w) => scheduler.wake(w));
  const runsSvc = runsService(db, { runners, now: opts.now, log: (m) => app.log.error(m) });
  decisionsSvc.setCancelHook((runId) => runsSvc.cancel(runId));
  runsSvc.setWakeHook((w) => scheduler.wake(w));
  // BOS-3869: the owner's Delete a company (owner scope only; no agent tool reaches it).
  const companyDelete = companyDeleteService(db, {
    purge: (id) => launch.purge(id),
    cancelRun: (runId, companyId) => runsSvc.cancel(runId, companyId),
    cancelCheck: (jobId, reason) => checks.cancel(jobId, reason),
    grantsRemoved: async (companyId, grants, usedSourceIds, setSourceIds) => {
      for (const id of await funding.companyGrantsRemoved({ companyId, grants, usedSourceIds, setSourceIds })) models.forget(id);
    },
    log: (m) => app.log.warn(m),
    notify: async (n) => {
      await notes.notify({ companyId: n.companyId, agentId: null, level: "flag", title: n.title, body: n.body, link: n.link });
    },
    isLeader: () => leader.isLeader(),
    now: opts.now,
  });
  // The owner's unanswered ticket messages (BOS-425). The scheduler and the alert ladder are built
  // further down, so the hooks look them up when they run, not when this is built.
  const ownerReplies = ownerRepliesService(db, {
    notify: (agentId, w) => scheduler.notify(agentId, w),
    alert: (input) => alerts.raise(input),
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  const ticketChat = ticketChatService(db, { runs: runsSvc, notify: (agentId, w) => scheduler.notify(agentId, w), replyLane: (agentId, w) => scheduler.replyLaneFor(agentId, { reason: "message", ...w }), replies: ownerReplies });
  const semantic = wikiSemanticService(db, { reveal: (id) => secretsSvc.reveal(id), fetch: opts.fetch, log: (m) => app.log.warn(m), debounceMs: opts.semanticDebounceMs, costs: bossCosts });
  app.addHook("onClose", async () => semantic.stop());
  // Owner-answer meaning search (BOS-1593): embeds new owner answers every two minutes for companies that switched it on.
  const ownerAnswerEmbeds = ownerAnswerEmbedLoop(db, { companies: () => semantic.ownerAnswerCompanies(), embedder: (companyId) => semantic.ownerAnswerEmbedder(companyId), log: (m) => app.log.warn(m) });
  app.addHook("onClose", async () => (ownerAnswerEmbeds.stop(), await ownerAnswerEmbeds.drain()));
  const ticketMeaningEmbeds = ticketMeaningEmbedLoop(db, { companies: () => semantic.ticketMeaningCompanies(), embedder: (companyId) => semantic.ticketEmbedder(companyId), log: (m) => app.log.warn(m) });
  app.addHook("onClose", async () => (ticketMeaningEmbeds.stop(), await ticketMeaningEmbeds.drain()));
  const wiki = wikiService(db, semantic);
  const images = ticketImagesService(db, { runners });
  const dashboard = dashboardService(db, { now: opts.now, decisions: decisionsSvc, runnerConnected: (id) => runners.isConnected(id), updateWait: () => deployWait.status(), runLimit: async () => (await scheduler.limitsInForce()).allCompanies });
  const workflow = workflowService(db, { now: opts.now });
  // Read fresh on each import (BOS-1891): a token added or rotated in Settings → Secrets counts at once. With a run, that agent's grant limits apply.
  let githubCallsLate: GithubCallsService | null = null;
  let githubRateLimitLate: GithubRateLimitGate | null = null;
  // BOS-3614: the needs-attention service needs work.createTicket, built further down; this runs per library change, after it exists.
  let skillsAttentionLate: ReturnType<typeof skillAttentionService> | null = null;
  const skillsSvc = skillsService(db, {
    fetch: opts.fetch,
    gitToken: async (companyId, runId) => (await secretsSvc.resolveCompanyEnv(companyId, "skill_import", runId)).GIT_TOKEN,
    onCall: (event) => githubCallsLate?.record(event),
    rateLimit: {
      active: (repo) => (githubRateLimitLate ? githubRateLimitLate.active(repo) : Promise.resolve(null)),
      record: (input) => (githubRateLimitLate ? githubRateLimitLate.record(input) : Promise.resolve(null)),
    },
    onLibraryChange: async (companyId, changeOpts) => skillsAttentionLate?.refresh(companyId, changeOpts),
    upstreamCheckedAt: async (companyId) => (skillsAttentionLate ? skillsAttentionLate.upstreamCheckedAt(companyId) : null),
    markUpstreamChecked: async (companyId) => {
      await skillsAttentionLate?.markUpstreamChecked(companyId);
    },
    log: (message) => app.log.warn(message),
    now: opts.now,
  });
  const recovery = recoveryService(db);
  recovery.setWakeHook((w) => scheduler.wake(w));
  // A runner that comes back gets any permission verdicts it missed (R22).
  runners.onConnect((runnerId) => decisionsSvc.redeliver(runnerId));
  // Model lists come from a throwaway session on the runner, so the picker fills before any chat.
  const modelProbe = modelProbeService(db, { runners, models, now: opts.now, log: (m) => app.log.warn(m) });
  runners.onConnect((runnerId) => void modelProbe.onConnect(runnerId).catch((err) => app.log.warn({ err }, "model probe failed")));
  runners.onResume((runner, pending) => decisionsSvc.resume(runner, pending));
  decisionsSvc.setDeployHook((id, approved) => deploysSvc.approve(id, approved));
  decisionsSvc.setSelfDeployHook(selfDeploy);
  decisionsSvc.setAgentHook((ctx, companyId, approved) => agentsSvc.onDecision(ctx, companyId, approved, (agentId, skill) => skillsSvc.give(companyId, skill, agentId, ctx.byAgentId)));
  decisionsSvc.setModelChangeHook((ctx, companyId, config) => agentsSvc.applyModelChange(ctx, companyId, config));
  decisionsSvc.setSkillRemovalHook((ctx, companyId) => skillsSvc.removeApproved(companyId, ctx.skills.map((s) => s.id)));
  decisionsSvc.setTeamPlanHook((ctx, companyId, picks) => agentsSvc.hireTeam(companyId, picks.map((i) => ctx.hires[i]!), ctx.byAgentId, (agentId, skill) => skillsSvc.give(companyId, skill, agentId, ctx.byAgentId)));
  const disk = diskService(db, { send: (runnerId, command) => runners.send(runnerId, command), limits: opts.diskLimits, now: opts.now, dockerDf: () => hostFacts.dockerDf(), backupsReport: () => hostFacts.backupsReport() });
  async function quotaWatch(fundingSourceId: string) {
    const t = (opts.now ?? (() => new Date()))();
    const status = await funding.forecasts(fundingSourceId, t);
    if (!status) return;
    for (const [window, f] of Object.entries(status.forecasts)) {
      if (!f?.beforeReset || !f.runsOutAt || f.utilization < 0.5) continue;
      // Once per window: the key carries the reset time, so the next window can alert again.
      const key = `quota-alert:${fundingSourceId}:${window}:${f.resetsAt?.toISOString() ?? "none"}`;
      const told = await db.insert(settings).values({ key, value: true }).onConflictDoNothing().returning();
      if (!told.length) continue;
      const hhmm = (d: Date) => formatDate("en-GB", d, { hour: "2-digit", minute: "2-digit", timeZone: OWNER_TZ });
      const dayAt = (d: Date) => `${formatDate("en-GB", d, { weekday: "short", day: "numeric", month: "short", timeZone: OWNER_TZ })} at ${hhmm(d)}`;
      await notes.notify({
        companyId: null,
        agentId: null,
        level: "flag",
        title: `${status.source.name}: the limit "${windowLabel(window).name}" runs out about ${dayAt(f.runsOutAt)}`,
        body: `It's at ${Math.round(f.utilization * 100)}% and, at the pace of this window so far, rising about ${Math.round((f.runsOutPerHour ?? f.perHour ?? 0) * 100)}% an hour${f.resetsAt ? `, and resets ${dayAt(f.resetsAt)}` : ""}. Boss Man holds new runs on it once it's nearly used up, until it resets; pause less urgent work, or move agents to another funding source, to keep the important work going.`,
        link: "#/funding",
      });
    }
  }
  // Synthetic's own quota is cached on the server and read again at most every 5 minutes (BOS-239).
  // Every run end asks for a refresh, whatever the agent's provider: it is cheap because the reading
  // is served from the cache inside the 5-minute window, and a Synthetic run is the case that moved
  // the plan's counter. It warns the owner once per period at 80% and 100%.
  async function refreshSyntheticQuota() {
    const ownerTz = (await notes.getSettings()).quietHours?.timeZone ?? OWNER_TZ;
    await funding.refreshSynthetic((n) => notes.notify({ companyId: null, agentId: null, ...n }), ownerTz);
  }
  // Funding sources are the owner's, shared by every company (no company column), and there is at most one Google
  // source. The sign-in is per runner, so the card is per company: it names the company's runner and clears on its state.
  // BOS-3379 round 3: the card is raised only for a lapse (`lapsed`: this runner went from signed in to signed out without
  // the owner's Sign out, decided as the reading is stored). The first sign-in's "not signed in" readings and the owner's
  // own Sign out raise nothing.
  async function googleSignin(companyId: string, { signedIn, lapsed = false, stopped, wasStopped = false, ownerSignedOut = false }: GoogleReading) {
    const [source] = await db.select().from(fundingSources).where(eq(fundingSources.provider, "google")).limit(1);
    if (!source) return;
    // BOS-4616: the runner isn't starting agy. One card for the CEO, who can move the agents to another model, or for the owner while
    // the CEO can't act (google-stopped-card.ts): at once when agy was seen to answer other programs, otherwise at the second reading
    // in a row, since one busy moment passes by itself. None while no agent here is on Google, or after the owner's own Sign out.
    // Every reading asks again who can act: the owner is told once the CEO gets stuck, and the CEO once it is free again.
    // BOS-4653: the owner has one card per stop, opened again and reworded rather than raised again.
    if (stopped) {
      // A stop's first reading lets go of the last stop's cards too, in case the server was down when that one ended.
      if (!wasStopped) await releaseStoppedCards(db, companyId);
      if (ownerSignedOut || !(stopped.sure || wasStopped)) return;
      const waiting = await googleAgents(db, companyId);
      if (!waiting.length) return;
      const stuck = await stuckCeo(db, companyId, (id) => scheduler.ceoCanRun(id));
      const question = googleStoppedText(stopped.reason, waiting.map((a) => a.name), stuck);
      if (stuck && (await ownerCardAgain(db, companyId, question))) return;
      const raised = await alerts.raise({
        companyId,
        kind: stuck ? "google_agy_stopped_owner" : "google_agy_stopped",
        from: stuck ? "owner" : "ceo",
        ...(stuck ? { why: "Google agents are stopped and the CEO can't act on it" } : {}),
        about: waiting.map((a) => a.id),
        question,
        dedupeKey: stuck ? stoppedOwnerKey(companyId) : stoppedKey(companyId),
        clearWhen: [{ kind: "googleAgyStarts", companyId }, ...(stuck ? [{ kind: "ceoCanAct" as const, companyId }] : [])],
        context: { type: "question" },
      });
      if (raised) await notes.syncDecisions();
      return;
    }
    if (wasStopped) {
      await clearing.check().then((closed) => (closed ? notes.syncDecisions() : null));
      await releaseStoppedCards(db, companyId);
    }
    if (signedIn === true) {
      await clearing.check().then((closed) => (closed ? notes.syncDecisions() : null));
      await scheduler.tick();
      return;
    }
    if (signedIn !== false || !lapsed) return;
    await alerts.raise({
      companyId,
      kind: "google_signin",
      from: "owner",
      question: `Google signed Boss Man's agy tool out of ${source.name}, so agents on Gemini models are waiting (every other agent carries on). Sign in again: under Settings → Funding → Funding sources, press Sign in to Google on the ${source.name} card, open Google's link, sign in with the same personal Google Account and paste the code back. This card closes by itself once the runner says it is signed in.`,
      why: "only the owner can sign in to their own Google Account",
      dedupeKey: `google-signin:${companyId}:${source.id}`,
      clearWhen: [{ kind: "googleSignedIn", fundingSourceId: source.id, companyId }],
      context: { type: "question" },
    });
    await notes.syncDecisions();
  }
  // A signed-in reading's closing and scheduler pass is not awaited, so the event stream never waits on it; a lapse card is
  // (one insert), so it is there once the reading is stored. A failure is logged, never retried as a bad event.
  runners.setGoogleSigninHook(async (companyId, reading) => {
    const done = googleSignin(companyId, reading).catch((err) => app.log.error({ err, companyId }, "Google sign-in reading failed"));
    if (reading.signedIn !== true) await done;
  });
  // A run the runner's hello left out was closed by the server: resume it like an interrupted one (BOS-583, BOS-574).
  runners.onLost((runId) =>
    deploysSvc
      .onRunEnded(runId)
      .then(() => chat.onRunEnded(runId, null, true))
      .then(() => recovery.onInterrupted(runId))
      .then(() => scheduler.tick())
      .catch((err) => app.log.error({ err, runId }, "resuming a lost run failed")),
  );
  runners.onEvent((runner, event) => {
    // CEO continuity: a chapter follows its runs' sessions and context use.
    if (event.type === "run.started") void chapters.onRunStarted(event.runId, event.acpSessionId).catch((err) => app.log.error({ err, companyId: runner.companyId }, "chapter update failed"));
    if (event.type === "run.context") void chapters.onContext(event.runId, event.used, event.size).catch((err) => app.log.error({ err, companyId: runner.companyId }, "chapter update failed"));
    if (event.type === "run.ended") void chapters.onRunEnded(event.runId).catch((err) => app.log.error({ err, companyId: runner.companyId }, "chapter close failed"));
    // The owner chat's answers.
    if (event.type === "run.update" && (event.update as { kind?: string } | null)?.kind === "agent_message") {
      void chat.onAgentMessage(event.runId, String((event.update as { text?: unknown }).text ?? ""), (event.update as { blocks?: unknown }).blocks).catch((err) => app.log.error({ err, companyId: runner.companyId }, "chat reply failed"));
      void pa.onAgentMessage(event.runId, String((event.update as { text?: unknown }).text ?? "")).catch((err) => app.log.error({ err, companyId: runner.companyId }, "PA relay failed"));
      void ticketChat.onAgentMessage(event.runId, String((event.update as { text?: unknown }).text ?? "")).catch((err) => app.log.error({ err, companyId: runner.companyId }, "ticket reply failed"));
    }
    // The Thinking trace (BOS-1368): every step a run takes, kept for its owner-chat reply. The runner
    // clips and redacts before it emits, and runner_events redacts the same fields again as it stores
    // them (security review), so no raw secret is kept there; this service redacts once more for the
    // trace itself. A ticket run's steps are simply never asked for and dropped when the run ends.
    if (event.type === "run.started") trace.begin(event.runId);
    if (event.type === "run.update") trace.onUpdate(event.runId, event.update as TraceUpdate);
    // A tool call a fenced agent got a kernel refusal for (BOS-325).
    if (event.type === "run.update" && (event.update as { fenceDenied?: unknown } | null)?.fenceDenied === true) void decisionsSvc.onFenceDenied(runner, event.runId, ((event.update as { title?: unknown }).title as string | null) ?? null).catch((err) => app.log.error({ err, companyId: runner.companyId }, "fence refusal log failed"));
    // A tool call the agent says was refused (BOS-306).
    if (event.type === "run.update" && (event.update as { refused?: unknown } | null)?.refused === true) void decisionsSvc.onRefusedCall(runner, event.runId, ((event.update as { title?: unknown }).title as string | null) ?? null).catch((err) => app.log.error({ err, companyId: runner.companyId }, "refused call log failed"));
    if (event.type === "run.ended") void chat.onRunEnded(event.runId, event.error, !!event.interrupted).catch((err) => app.log.error({ err, companyId: runner.companyId }, "chat end failed"));
    if (event.type === "run.ended") void pa.onRunEnded(event.runId, event.error).catch((err) => app.log.error({ err, companyId: runner.companyId }, "PA fail-open failed"));
    // A subscription window set to run out before it resets: tell the owner once (R78).
    if (event.type === "run.quota") void quotaWatch(event.fundingSourceId).catch((err) => app.log.error({ err }, "quota forecast failed"));
    // BOS-3379: Google's agy says it is signed out: one owner card per company (the raise dedupes), closed by itself
    // once a reading says signed in again; a reading that is signed in lets held Google work start at once.
    // What each agent kind offers, for the model picker (R60).
    if (event.type === "runner.models") void models.record(runner.companyId, event.agentKind, event.models).catch((err) => app.log.error({ err, companyId: runner.companyId }, "model list failed"));
    if (event.type === "runner.sandbox") void runners.recordSandbox(runner.id, event.report, (opts.now ?? (() => new Date()))()).catch((err) => app.log.error({ err, companyId: runner.companyId }, "sandbox report failed"));
    if (event.type === "runner.opencode_vacuum_cut") {
      const { type: _type, ...cut } = event;
      void opencodeVacuumAlerts({ alert: (input) => alerts.raise(input) })
        .onCut(runner, cut, (opts.now ?? (() => new Date()))())
        .then(() => notes.syncDecisions())
        .catch((err) => app.log.error({ err, companyId: runner.companyId }, "OpenCode VACUUM alert failed"));
    }
    if (event.type === "runner.oom_kill") {
      const { type: _type, ...oom } = event;
      void runnerOomAlerts(db, { alert: (input) => alerts.raise(input) })
        .onOomKill(runner, oom, (opts.now ?? (() => new Date()))())
        .then(() => notes.syncDecisions())
        .catch((err) => app.log.error({ err, companyId: runner.companyId }, "runner OOM kill alert failed"));
    }
    if (event.type === "runner.disk") {
      const { type: _type, ...report } = event;
      void disk.onReport(runner, report, (opts.now ?? (() => new Date()))()).catch((err) => app.log.error({ err, companyId: runner.companyId }, "disk report handling failed"));
    }
    if (event.type === "run.ended") {
      // A deploy whose run ended without a report is failed, which also ends its secrets.
      // An interrupted run gets a recovery run (R42).
      const firstSteps = deploysSvc
        .onRunEnded(event.runId)
        .then(() => (event.interrupted ? recovery.onInterrupted(event.runId) : null))
        .then(async () => {
          // The same run error again and again means the agent is going round in circles (R50).
          if (!event.error || event.interrupted) return;
          // BOS-3379 / BOS-4886: agy/ChatGPT sign-in holds, 1-hour ChatGPT token renewal/wait, and 429 rate-limit retries are not the agent going round in circles.
          if (event.error.includes(AGY_SIGNIN_NEEDED) || event.error.startsWith(AGY_RUN_STOPPED) || event.error.includes(CHATGPT_SIGNIN_NEEDED) || event.error.includes(CHATGPT_RENEWAL_WAIT) || event.error.includes(CHATGPT_TOKEN_EXPIRED_STOP) || event.error.includes(CHATGPT_PLAN_RATE_LIMIT_PREFIX)) return;
          const [run] = await db.select().from(runsTable).where(eq(runsTable.id, event.runId));
          if (run) await loops.failure({ companyId: run.companyId, ticketId: run.ticketId, agentId: run.agentId, runId: run.id, text: event.error, what: "An agent run" });
          // A run the account refused for a usage limit goes back in the queue, held to the real reset, once per window (BOS-1438).
          // A second refusal in the same window was a per-run account card here until BOS-3701; the account's used-up
          // hold now stops the next runs, and its one card per period (below) says so.
          await limitRequeues.afterRun(event.runId);
          await usedUp.afterRun(event.runId);
        })
        .then(() => limitRequeues.releaseReady())
        // A passing error resumes the run by itself, twice an hour per ticket at most; any other error is a CEO card now (BOS-2357).
        .then(() => (event.interrupted || !event.error ? null : runErrorRetries.afterRun(event.runId)));
      // BOS-4583: any wake steered into this run that never reached the model goes back in the queue once, with its full note.
      // It runs even when a step above failed, and its own failure stops nothing below; the sweep picks up what is left.
      const requeued = firstSteps
        .catch(() => null)
        .then(() => scheduler.requeueUnreceivedSteeredWakes(event.runId))
        .catch((err) => app.log.error({ err, companyId: runner.companyId }, "queuing unread steered wakes again failed"));
      void firstSteps
        .then(() => requeued)
        // A run that took the owner's message and ended without an answer wakes its agent again (BOS-425).
        .then(() => ownerReplies.afterRunEnded(event.runId))
        // BOS-4305: the last run on a done ticket is over, so its working copy can be freed now.
        .then(() => scheduler.releaseAfterRun(event.runId))
        .then(() => (event.interrupted ? null : scheduler.afterTicketRun(event.runId)))
        .then(() => (event.interrupted ? null : scheduler.afterReviewRun(event.runId)))
        // BOS-3000: the agent's slot is free: its oldest approved-plan Ready ticket starts now.
        .then(() => (event.interrupted ? null : scheduler.afterRunOffersApprovedPlan(event.runId)))
        .then(() => scheduler.tick())
        .catch((err) => app.log.error({ err, companyId: runner.companyId }, "run-ended handling failed"));
      // A run ended; ask for a quota refresh. Any provider ends here, but the reading is cached for
      // 5 minutes so only a refresh after a Synthetic run actually calls Synthetic (BOS-239).
      void refreshSyntheticQuota().catch((err) => app.log.warn({ err }, "synthetic quota refresh failed"));
    }
  });
  // One closer for every card Boss Man raises itself (DR-016, BOS-470): a card carries the conditions
  // under which its cause is gone, and this closes it, on any tier, with the reason. It runs on the
  // sweep below and on the events that make a condition true: a run ending or speaking, a runner
  // connecting, a deploy finishing.
  // Built after the ladder below (it raises through it); the closer asks it whether a rule is calm.
  let health: ServerHealth | null = null;
  // BOS-5088: filled once the setup service exists, below; the ladder and closer read it through this.
  let ceoStartCauseOf: (companyId: string) => Promise<CeoStartCause | null> = async () => null;
  const clearing = alertClearing(db, {
    isConnected: (runnerId) => runners.isConnected(runnerId),
    hasRoom: (fundingSourceId) => scheduler.hasRoom(fundingSourceId),
    addons: addonFacts,
    release: (ticketId) => decisionsSvc.release(ticketId),
    serverCalm: (rule) => health?.calmReason(rule) ?? null,
    freeSlots: (companyId) => scheduler.freeSlots(companyId),
    ceoCanAct: (companyId) => ceoCanAct(db, companyId, (id) => scheduler.ceoCanRun(id)),
    ceoStartCause: (companyId) => ceoStartCauseOf(companyId),
    landingTurnHeld: async (companyId, ticketId) => (await review.landingTurnStatus(companyId)).some((s) => s.holder?.ticketId === ticketId),
    liveCommit: () => process.env.BOSSMAN_COMMIT || null,
    // DR-085: an overdue update wait's fault closes when that wait is over; `currentUpdateWaits` is defined further down.
    updateWaits: () => currentUpdateWaits(),
    // BOS-3247: a merge-line stall fault closes when the train no longer has that stall standing.
    mergeStallStanding: (projectId, cause) => stallStanding(projectId, cause, (opts.now?.() ?? new Date()).getTime()),
    now: opts.now,
  });
  // A runner coming back clears "could not start … runner offline" cards at once, on any tier
  // (BOS-475 E): the wake it could not start is what matters, so a connected runner alone isn't enough.
  runners.onConnect(() => void clearing.check().then((closed) => (closed ? notes.syncDecisions() : null)).catch((err) => app.log.error({ err }, "closing cards on runner connect failed")));
  // A "has sent nothing" alert for a run closes the moment the run ends or speaks again (BOS-217),
  // so the CEO and the owner are never asked about a run that has already moved on. Awaited before
  // the event is acknowledged, so nothing reads an alert the run has left behind.
  runners.onEventSync(async (runner, event) => {
    if (!("runId" in event) || !event.runId || event.type === "run.started") return;
    // BOS-3731: a run counts as told to wrap up only once the runner says the message reached it.
    if (event.type === "run.update" && (event.update as { kind?: string } | null)?.kind === "message_delivered") {
      await maintenance.messageDelivered(event.runId, String((event.update as { text?: unknown }).text ?? "")).catch((err) => app.log.error({ err, companyId: runner.companyId }, "recording a delivered wrap-up failed"));
      // BOS-3656: the runner gave the run a message; one the chat passed in is now answered by it. Awaited here, before the
      // runner's next event (the reply, the run's end) is applied and before the scheduler can start another chat run, so a
      // confirmation never lands after the run it belongs to has moved on and the same message is answered twice.
      await chat.onMessageDelivered(event.runId, String((event.update as { text?: unknown }).text ?? "")).catch((err) => app.log.error({ err, companyId: runner.companyId }, "chat steer confirm failed"));
    }
    await closeStallAlertForRun(db, clearing, event.runId)
      .then((closed) => (closed ? notes.syncDecisions() : null))
      .catch((err) => app.log.error({ err, companyId: runner.companyId }, "closing a stall alert failed"));
    // A clean run (or the ticket finishing, or the deploy settling) can clear other cards too.
    // BOS-4404: only when a run ends. This hook is awaited before each event is acknowledged, and one runner's events
    // are applied one at a time, so a check over every open card on each streamed update put the runner's queue
    // minutes behind: a run's "started" waited past the never-started limit and a working run was ended as lost.
    // The sweep (clearAlerts) runs the same check every pass for every other kind of condition.
    if (event.type !== "run.ended") return;
    await clearing
      .check()
      .then((closed) => (closed ? notes.syncDecisions() : null))
      .catch((err) => app.log.error({ err, companyId: runner.companyId }, "closing cards failed"));
  });
  const planningHooks = { release: (ticketId: string) => decisionsSvc.release(ticketId), unlinked: (ticketId: string) => scheduler.releaseUnlinked(ticketId) };
  const roadmapPlanning = planningService(db, planningHooks);
  const milestoneRisk = milestoneRiskService(db, {
    // The Roadmap's own status rule (BOS-2579), for the managed milestones only; it starts no run, only tells.
    planning: roadmapPlanning,
    wake: (input) => scheduler.wake(input),
    // BOS-2650: a wake can be saved (status "queued") and still never start: quiet hours, a quota hold, or too many
    // ticketless wakes that hour. The sweep reads the row it made to tell a started wake from one still waiting.
    // BOS-2653: it also reads when that row was saved, the real time the 30-minute grace is measured from.
    wakeStatus: async (wakeId) => ((await db.select({ status: wakes.status, createdAt: wakes.createdAt }).from(wakes).where(eq(wakes.id, wakeId)))[0] ?? null),
    now: opts.now,
    // BOS-2627, BOS-2633: tellOnce logs a wake that doesn't start (BOS-2160: into the error buffer, which raises an alert if it keeps failing) and never counts it as delivered.
    log: (message) => app.log.error(message),
  });
  const sweeps = sweepService(db, {
    // BOS-4470: the trial merge that decides a same-files hold (no-reviewer cards) and the go-live re-test of today's holds.
    trialRunners: runners,
    // BOS-4743: held tickets marked urgent or as a live fix are re-checked again each pass when the runner gave no answer.
    ...{ reconsiderPriorityHold: (...args: Parameters<typeof scheduler.reconsiderPriorityHold>) => scheduler.reconsiderPriorityHold(...args) },
    // BOS-2160: a background step that throws is logged (the error buffer reads app.log.error) and, if it keeps failing, raises one alert (sweep-step-guard.ts).
    log: (message) => app.log.error(message),
    // BOS-2555: the owner's feed flag when a card answer's result never reached them.
    notify: (n) => notes.notify(n),
    homeCompany: serverCo,
    // BOS-3345: the unreleased review hold and "nothing is running" raise through the stuck-work ledger (built below; resolved per pass).
    detected: (f) => ledger.raiseDetected(f),
    // BOS-4010: a merge the restart cap held over an hour raises "restart-cap-held" through the ledger.
    lineFault: (kind, f) => ledger.found(kind, f),
    // The merge line jam alert (BOS-766) reads the same view the Merge queue screen does; `mergeQueue` is
    // built below, so this resolves it per pass.
    mergeJam: () => mergeJam.run(),
    // BOS-4242/BOS-4308: only a delete pass a merge queued is run here, once its 30-minute window opens (at most 5 deletes per
    // pass, <= 10/hour); idle minutes make no GitHub call. The pass is started without awaiting it (as the idle timer below does),
    // so a slow or rate-limited GitHub call cannot hold the minute sweep or a blue/green demotion waiting for background passes to finish.
    ciBranchSweep: () => {
      void review.ciBranchPending()?.catch(() => undefined);
      return Promise.resolve(undefined);
    },
    checkHold: async () => {
      await checkHold?.sweepProgress().catch(() => undefined); // BOS-2114
      await ciPreflightLate?.retryDeferred().catch(() => undefined); // BOS-4231: GitHub's run held for a refused push or an open merge-check fix
      return checkHold?.sweep();
    },
    priorityWatch: () => priorityWatch.run(),
    // BOS-2581: a milestone the owner put in the CEO's hands turning At risk or Late; tells only.
    milestoneRisk: () => milestoneRisk.run(),
    // BOS-3715: an open ticket three or more finished ones wait on is marked urgent and the CEO told once.
    raiseCrowded: () => {
      const trial = trialWithin(runners, TRIAL_STEP_BUDGET_MS);
      return raiseCrowdedBlockers(db, { wake: (input) => scheduler.wake(input), log: (message) => app.log.error(message), reconsiderPriorityHold: (ticketId) => scheduler.reconsiderPriorityHold(ticketId, trial) });
    },
    // BOS-2863: an event check ends 7 days after go-live; it closes as "not observed" and its assignee is warned a day before.
    // BOS-2934: also the old watches, builds watching their own event, and builds left with only their check tickets.
    // BOS-3016: first, the one-time split of builds left Blocked on a watch with no check ticket, so this pass can close them.
    // DR-080 (BOS-3108): then merged watches still in Blocked or In progress move to Watching (columns added first).
    eventChecks: async () => {
      await splitStuckWatches(db, work, { log: (line) => app.log.info(line) });
      await parkWaitingChecks(db, { log: (line) => app.log.info(line) }); // BOS-3886
      await watchingSweep(db, { now: opts.now, log: (line) => app.log.info(line) });
      return watchEndSweeps(db, { now: opts.now, notify: (agentId, input) => scheduler.notify(agentId, input), close: (ticketId, outcome, detail) => work.updateTicket(ticketId, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }), log: (line) => app.log.warn(line) });
    },
    mergeStall: async () => {
      await landingTurnAlert.run(); // BOS-2359
      return mergeStall.run();
    },
    // R46: refresh what each free check slot declined (the pump), then tell on any that has sat idle with a job waiting.
    checkIdle: async () => {
      await checks.pump();
      return checkIdle.run();
    },
    clearAlerts: async () => {
      let closed = await clearing.check();
      // BOS-1193: the validity table runs over every open agent card: a dead one closes by itself.
      closed += await closeInvalidCards(db, { release: (ticketId) => decisionsSvc.release(ticketId), now: opts.now, notify: (n) => notes.notify(n) }).catch((err) => { app.log.error({ err }, "closing dead cards failed"); return 0; });
      // BOS-5038: what is left open is marked when the tickets it is about have moved on.
      await markStaleCards(db, { now: opts.now, log: (line) => app.log.error(line) }).catch((err) => app.log.error({ err }, "marking cards that may be out of date failed"));
      return closed;
    },
    // A feature the roadmap commits to but nothing is working on (BOS-595): the sweep raises one CEO
    // card, which the one closer above withdraws as soon as a ticket is linked to the feature.
    featuresWithoutTickets: async () => {
      let raised = 0;
      for (const companyId of [...new Set((await db.select({ id: featuresTable.companyId }).from(featuresTable)).map((r) => r.id))]) {
        // BOS-1388: the same pass deletes unconfirmed portal posts whose emailed link ran out.
        await feedback.purgeUnconfirmed().catch((err) => app.log.error({ err }, "deleting expired unconfirmed portal posts failed"));
        raised += await feedback.raiseFeatureNoTicket(companyId, async (f) => {
          const column = featureHorizon(f);
          const where = column === "now" ? "on the roadmap's Now column" : column === "next" ? "on the roadmap's Next column" : "in progress";
          await alerts.raise({
            companyId,
            kind: "feature_no_ticket",
            question: `The feature "${f.title}" is ${where}, but no open ticket is doing its work, so nothing will deliver it. Create a ticket for it (with create_ticket and feature set to it), or move it out of Now or Next.`,
            options: [GOT_IT],
            recommended: GOT_IT,
            from: "ceo",
            why: "creating a ticket for a feature is the CEO's",
            dedupeKey: `feature-no-ticket:${f.id}`,
            context: { type: "question", featureId: f.id, clearWhen: [{ kind: "featureHasTicket", featureId: f.id }] },
          });
        });
      }
      return raised;
    },
    // BOS-3632: every open feature's release rule is worked out again each pass, so a feature a ticket's move
    // or a go-live left behind is put right within a minute without anyone stepping in.
    syncOpenFeatures: () => feedback.syncLiveFeatures(),
    // BOS-3632: this sweep's own system moves (a released ticket) re-check the feature it delivers now, like a
    // person's or agent's move does, instead of waiting for the next pass.
    featureHook: (id) => feedback.syncFeature(id),
    // The same sweep settles second opinions whose asker was lost to a restart (BOS-338).
    expireAdvice: () => Promise.all([decisionsSvc.expireAdvice(), decisionsSvc.expireSecondOpinions()]),
    limits: opts.sweepLimits,
    now: opts.now,
    wake: (input) => scheduler.notify(input.agentId, input),
    isConnected: (runnerId) => runners.isConnected(runnerId),
    runnerSettling: (runnerId) => runners.isSettling(runnerId, (opts.now ?? (() => new Date()))()),
    caughtUpTo: runnerCaughtUpTo,
    runnerRestartedAt: (runnerId) => runners.restartedAt(runnerId),
    endRun: (runId, outcome, at, how) => runners.endRun(runId, outcome, at, how),
    // Free run slots go to idle in-progress work (BOS-574, DR-029).
    freeSlots: (companyId) => scheduler.freeSlots(companyId),
    // A never-started run's retry (BOS-480) is a wake of its own, not merged into a waiting one, so it keeps its resume and retry count.
    requeue: (input) => scheduler.wake(input),
    cancelOnRunner: (runnerId, runId) => runners.send(runnerId, { type: "run.cancel", runId }),
    endUnconfirmedCancels: (t) => runsSvc.endUnconfirmedCancels(t),
    // BOS-4583: wakes steered into a run that ended without its run-ended step settling them.
    requeueSteered: () => scheduler.requeueLeftSteeredWakes(),
    // The run time limit stops a run through the Stop button's own cancel (BOS-846).
    cancelRun: (runId, reason) => runsSvc.cancel(runId, undefined, reason),
    // BOS-1647: a push that landed but was never recorded is recorded, wherever the ticket sits now.
    recordLanded: (ticketId) => review.recordLanded(ticketId).then((r) => !!r),
    // An approved merge cut off (e.g. by a deploy's hand-over) is tried once more, in the background.
    retryLand: (ticketId) => review.startLanding(ticketId, "Boss Man (trying an interrupted merge again)"),
    resumeLand: (ticketId, adopt) => review.startLanding(ticketId, adopt ? "Boss Man (the server restarted; carrying on with the merge check that is still running)" : "Boss Man (the server restarted during this merge; starting it again)", undefined, adopt ? { adopt } : undefined),
    // Approved work held on a fix goes on once the fix is merged and live (BOS-1173); a repeat round on passed code is withdrawn.
    releaseHolds: () => review.releaseHolds(),
    withdrawRepeatRounds: (judged) => review.withdrawRepeatRounds(judged),
    releaseUnblocked: (ticketId) => scheduler.releaseIfUnblocked(ticketId),
    landingActive: (ticketId) => review.landingActive(ticketId),
    landingRunning: (ticketId) => review.runningMerges().some((m) => m.ticketId === ticketId),
    branchClash: (ticketId) => review.branchClash(ticketId),
    signoffCovers: (ticketId, signed, head) => review.signoffCovers(ticketId, signed, head),
    signoffWithdraw: (ticketId, cardHead, head, why) => review.withdrawStaleSignoff(ticketId, cardHead, head, why),
    stuckChangesRequested: (t) => review.sweepStuckChangesRequested(t),
    expireSkills: () => skillProposals.expireOld(),
    // Stalled runs go to the Scrum Master first (BOS-119); `alerts` is built below.
    alert: (input) => alerts.raise(input),
    // DR-085 (BOS-3249): the spend reconcile raises through the ledger's one fault writer so it carries a fault key.
    fault: (kind, input) => ledger.raiseFault({ kind: kind as "spend_reconcile", input }),
    // The owner's messages on tickets that nobody has answered (BOS-425).
    ownerReplies: (t) => ownerReplies.sweep(t),
    // BOS-3659: the owner chat's messages nobody has answered for 180 s get a line saying why; a cut-off chat run is started again.
    chatSilence: (t) => chatSilence.sweep(t),
    // Whether a run committed (BOS-612): the branch head from the runner that holds the worktree. Read only when a "looks stuck" card is being written.
    // BOS-3150: the head alone (one rev-parse on a runner with "branch-head"), not a fetch and a full diff per ticket.
    branchHead: opts.branchHead ?? ((ticketId) => review.head(ticketId)),
  });
  const work = workService(db, {
    // A blocked ticket wakes its assignee when it is freed, not when it is assigned. BOS-3890: so does a Backlog ticket that
    // waits on another ticket (a launch would refuse to start it and waste the run); the release sweep wakes it ("unblocked").
    onAssigned: async (t) => (t.systemState === "blocked" || (t.systemState === "backlog" && (await openBlockers(db, t.id)).some((b) => b.kind === "ticket")) ? null : scheduler.notify(t.assigneeAgentId!, { ticketId: t.id, reason: "assigned" })),
    onUnlinked: (ticketId) => scheduler.releaseUnlinked(ticketId),
    onDone: (t, o) => Promise.all([scheduler.onTicketDone(t.id, undefined, o), decisionsSvc.withdrawMergeCardsForTicket(t.id)]),
    // Back in review on code its last round already passed: that round stands, no new one (BOS-1173).
    onReview: async (t) => {
      // BOS-2179: the overlap warning records the branch's files on every move to review; advisory, not awaited.
      void review.recordFiles(t.id).catch(() => undefined);
      return (await review.keptRound(t.id).catch(() => false)) ? undefined : scheduler.onTicketReview(t.id, null);
    },
    onFeature: (id) => feedback.syncFeature(id),
    // BOS-4743: a held ticket marked urgent or as a live fix is re-checked at once with a fresh trial merge.
    reconsiderPriorityHold: (ticketId, trial) => scheduler.reconsiderPriorityHold(ticketId, trial),
    // BOS-3264: a company's first project gives its starter regular jobs somewhere to live.
    onProject: (companyId) => starterJobs.ensure(companyId),
    // The board's "Approved, merging" cards say where their merge is (BOS-667). `review` is built below; this runs per request.
    runningMerges: () => review.runningMerges(),
    githubBudgetWait: (ticketId) => ciPreflightLate?.budgetWait(ticketId) ?? null,
    now: opts.now,
  });
  // BOS-3264: the starter regular jobs, made when the role that does each is hired (hooks above and in agentsSvc).
  const starterJobs = starterJobsService(db, { work, wiki });
  // BOS-3614: one CEO ticket per company when library skills need attention, updated from library changes.
  const skillsAttention = skillAttentionService(db, {
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    updateTicket: (ticketId, patch) => work.updateTicket(ticketId, patch),
    now: opts.now,
    log: (message) => app.log.warn(message),
  });
  skillsAttentionLate = skillsAttention;
  // The CEO's proposed skills (BOS-86): review by the Security Reviewer where required, the owner's decision, then install.
  const skillProposals = skillProposalsService(db, skillsSvc, {
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    raiseRemovalDecision: (input) => decisionsSvc.raiseSkillRemoval(input),
    raiseDecision: (input, tx) => decisionsSvc.raiseSkill(input, tx),
    withdrawDecision: (id) => decisionsSvc.withdrawSkill(id),
    tell: (agentId, note) => scheduler.notify(agentId, { reason: "skill decided", note, priority: 2 }),
    closeReview: (ticketId, stateNote) => work.updateTicket(ticketId, { state: "done", outcome: "cancelled", stateNote }),
    closeReviewDone: (ticketId, stateNote) => work.updateTicket(ticketId, { state: "done", outcome: "completed", stateNote }),
    // `retro` is built below; this runs per answer, after it exists.
    ended: (companyId, proposalId) => retro.proposalEnded(companyId, proposalId),
    now: opts.now,
  });
  decisionsSvc.setSkillHook(async (ctx, companyId, answer, by) => {
    try {
      await skillProposals.decide(companyId, ctx.proposalId, answer, by);
    } catch (err) {
      // A refusal the install could not settle (GitHub rate-limiting, a failed lookup, a 5xx): the card reopens, and the owner is
      // told in words why nothing happened and that Add can be pressed again, not shown an empty "internal error" (BOS-3617).
      if (err instanceof SkillError) throw new AnswerError(`Nothing was installed. ${err.message} Your answer was not lost: the card is still open, so press it again in a little while.`);
      throw err;
    }
  });
  // BOS-3745: the owner's answer to a proposed milestone date changes the date itself (or keeps it) and tells the PM.
  const milestoneDates = milestoneDateService(db, { wake: (agentId, input) => scheduler.notify(agentId, { ...input, priority: 2 }), now: opts.now });
  decisionsSvc.setMilestoneDateHook((ctx, companyId, answer, card) => milestoneDates.answered(ctx, companyId, answer, card));
  // A limit or auth failure closes into one card per account (DR-017 B, BOS-469 point 3): the agent's own
  // funding source, or the one the run used when it says so.
  const limitRequeues = limitRequeue(db, { now: opts.now ?? (() => new Date()) });
  // BOS-3701: one card per used-up account and period; `alerts` is built below, and this runs per run end, after it exists.
  const usedUp = accountUsedUp(db, { now: opts.now ?? (() => new Date()), alert: (input) => alerts.raise(input), ceoCanRun: (companyId) => scheduler.ceoCanRun(companyId) });
  const runErrorRetries = runErrorRetry(db, { now: opts.now ?? (() => new Date()), resume: (runId, o) => recovery.onInterrupted(runId, o), alert: (input) => alerts.raise(input) });
  const loops = loopGuards(db, {
    limits: opts.loopLimits,
    now: opts.now,
    alert: (input) => alerts.raise(input),
  });
  // The Scrum Master watchdog (BOS-58): its sweep runs on the leader's timer (main.ts), its actions through the Scrum Master's MCP tool.
  const watchdog = watchdogService(db, {
    addons: addonFacts,
    notify: (agentId, input) => scheduler.notify(agentId, input),
    nudge: (input) => scheduler.nudge(input),
    raise: (input) => decisionsSvc.raise(input),
    assign: (ticketId, agentId) => work.updateTicket(ticketId, { assigneeAgentId: agentId }),
    restoreState: (ticketId, state) => work.updateTicket(ticketId, { state, overLimit: true }),
    // A trip means the Scrum Master is the problem: it skips that rung and goes to the CEO, and reaches the owner only on escalation (BOS-1015).
    alert: (companyId, question) => alerts.raise({ companyId, kind: "watchdog_trip", question, from: "ceo", why: "the Scrum Master is the one that tripped", dedupeKey: `watchdog-trip:${companyId}:${Math.floor(Date.now() / 3_600_000)}` }),
    alertCeo: (input) => alerts.raise(input),
    // The idle-capacity rules (BOS-659): how many of the company's run slots are busy, and its limit.
    capacity: async (companyId) => {
      const { company } = await scheduler.runLimits(companyId);
      return { busy: company.running, limit: company.limit };
    },
    notifyOwner: (n) => notes.notify({ ...n, agentId: null }),
    remindCard: (decisionId, o) => notes.remindCard(decisionId, o),
    pushReminderSummary: (n) => notes.pushReminderSummary(n),
    holdUpCard: (decisionId, n) => notes.holdUpCard(decisionId, n),
    hosts: () => hostFacts.hosts(),
    ownerAnswerEmbedder: (companyId) => semantic.ownerAnswerEmbedder(companyId),
    serverHost: () => hostFacts.serverHost(),
    localHour: (t) => Number(formatDate("en-GB", t, { hour: "2-digit", hourCycle: "h23", timeZone: OWNER_TZ })),
    now: opts.now,
    log: (m) => app.log.error(m),
  });
  // Workflow retros (docs/19): the leader's timer starts them (main.ts), the retro agent's MCP tools fill them, and decisions apply the changes.
  const retro = retroService(db, { agents: agentsSvc, skills: skillsSvc, skillProposals, watchdog, notify: (agentId, input) => scheduler.notify(agentId, input), now: opts.now, log: (m) => app.log.error(m) });
  decisionsSvc.setRetroHook(retro);
  const workKinds = workKindSettingsService(db, { watchdog, setCeoManagesRisk: (companyId, on) => roadmapPlanning.setCeoManagesRiskForCompany(companyId, on), semantic, secondOpinion, now: opts.now });
  const workKindErrors = (reply: FastifyReply) => (err: unknown) => {
    if (err instanceof WorkKindError || err instanceof WatchdogError) return reply.code(err.status).send({ error: "work_kind", message: err.message });
    throw err;
  };
  const alerts = alertLadder(db, {
    addons: addonFacts,
    notify: (agentId, input) => scheduler.notify(agentId, input),
    answer: (id, answer, extra) => decisionsSvc.answer(id, answer, extra),
    watchdog,
    nudge: (input) => scheduler.nudge(input),
    ceoCanRun: (companyId) => scheduler.ceoCanRun(companyId),
    ceoStartCause: (companyId) => ceoStartCauseOf(companyId),
    hosts: () => hostFacts.hosts(),
    serverHost: () => hostFacts.serverHost(),
    clearExpired: async () => {
      const n = await clearing.check();
      if (n) await notes.syncDecisions();
      // BOS-4653: a card still open says what is true now, without waiting for the runner's next reading.
      await refreshOwnerCards(db, (id) => scheduler.ceoCanRun(id)).catch((err) => app.log.error({ err }, "rewording the stopped Google agents' cards failed"));
      return n;
    },
    now: opts.now,
  });
  // The owner's ChatGPT sign-in (BOS-4885): its card, and what a runner that comes back is asked. A failure is logged, never retried as a bad event.
  const chatgpt = chatgptSigninService(db, {
    runners,
    raise: (a) => alerts.raise(a),
    clear: () => clearing.check(),
    sync: () => notes.syncDecisions(),
    onSignedIn: async (companyId, healthy) => {
      if (healthy) await scheduler.releaseChatgptRenewalWaiters(companyId);
      await scheduler.tick();
    },
  });
  runners.setChatgptSigninHook((companyId, lapsed) => chatgpt.afterReading(companyId, lapsed).catch((err) => app.log.error({ err, companyId }, "ChatGPT sign-in reading failed")));
  runners.onConnect((runnerId) => chatgpt.onConnect(runnerId).catch((err) => app.log.error({ err, runnerId }, "asking a runner about its ChatGPT sign-in failed")));
  // The stuck-work ledger (DR-085, BOS-3245): deadlines from stored rows, one fault card per key on the ladder, the
  // delivering wake's receipt. main.ts runs its pass every minute on the leader.
  // BOS-4499: the live merge phases (review.runningMerges, built below); read lazily since review is built after the ledger.
  let liveMergePhases: () => Promise<Map<string, string>> = async () => new Map();
  const ledger = stuckLedger(db, {
    alerts,
    // BOS-3677: a fault whose fixer's run just ended is closed here if its cause is gone, before it can climb to the CEO.
    closeIfOver: async (card) => {
      const n = await clearing.check([card]);
      if (n) await notes.syncDecisions();
      return n;
    },
    updateWaits: () => currentUpdateWaits(),
    homeCompany: serverCo,
    // BOS-3247: the merge line's kinds read the train's seated tickets (leader memory) and the owner's sign-off facts.
    trainSeats: () => trainSeatList(db),
    mergePhases: () => liveMergePhases(),
    ownerHeld: (companyId, projectId) => ownerSignedOffHeld(db, companyId, projectId, (opts.now?.() ?? new Date())),
    // BOS-3248: the free-capacity kinds count free slots as the scheduler does, and the kinds where Boss Man starts the work
    // itself wake the assignee through the scheduler's own notify (so quiet hours, holds and loop limits apply as to any wake).
    freeSlots: (companyId) => scheduler.freeSlots(companyId),
    slotsBusy: (companyId, infinite) => scheduler.liveSlotsBusy(companyId, infinite),
    wake: (agentId, input) => scheduler.notify(agentId, input),
    // BOS-4225: the daily install test's stored newest result and first-seen time (dailyInstallWatch), for the daily-install-stale fault.
    dailyInstallWatch: (companyId) => dailyInstallWatch(db, companyId),
    log: (m) => app.log.warn(m),
    now: opts.now,
    // BOS-3545: the daily funding readback reads each provider's own figure with the key the source uses.
    fundingReading: (sourceId, at) => funding.readbackReading(sourceId, at),
  });
  // Cost sanity check (BOS-1866): a run whose cost disagrees with its tokens at list price raises one CEO alert, through
  // the ledger's one fault writer (BOS-3249, design 3.2) so it carries a fault key.
  runners.setCostAlertHook((a) => raiseCostAlert((input) => ledger.raiseFault({ kind: "cost_out_of_band", input: input as unknown as Parameters<typeof alerts.raise>[0] }), a));
  // BOS-3383: the first run on a funding source whose model has no list price raises one fault per source and model.
  async function raiseUnpricedFault(finding: UnpricedFinding) {
    const legacyKey = unpricedModelKey(finding.fundingSourceId, finding.model);
    const [legacy] = await db.select({ id: decisions.id }).from(decisions).where(and(
      eq(decisions.companyId, finding.companyId), eq(decisions.dedupeKey, legacyKey), eq(decisions.status, "open"),
    ));
    if (legacy) return;
    await raiseUnpricedAlert((input) => ledger.raiseFault({ kind: "unpriced_model", input: input as unknown as Parameters<typeof alerts.raise>[0] }), finding, true);
  }
  runners.setUnpricedAlertHook(raiseUnpricedFault);
  // BOS-3485: Boss Man reads a model's price from the provider's own list. A price that keeps failing raises BOS-3383's
  // one fault per source and model (with the reason); a price that moved by more than 2x is held with one CEO card.
  const modelPrices = modelPricesService(db, {
    fetchPage: makeFetchPage(opts.fetch),
    now: opts.now,
    log: (m) => app.log.warn(m),
    onFailed: async (f) => {
      const findings = await unpricedFindingsFor(db, f, f.reason);
      const deliveries = await Promise.allSettled(findings.map(raiseUnpricedFault));
      const failed = deliveries.find((delivery) => delivery.status === "rejected");
      if (failed) throw failed.reason;
    },
    onHeld: async (h) => {
      const companyId = await serverCo();
      if (!companyId) return false;
      const card = heldPriceCard(companyId, h);
      const raised = await alerts.raise(card);
      if (raised) return true;
      // A new proposal can arrive before the previous card has been cleared.
      const [updated] = await db.update(decisions).set({
        question: card.question,
        context: sql`jsonb_set(${decisions.context}, '{items}', ${JSON.stringify([{ question: card.question, at: (opts.now?.() ?? new Date()).toISOString() }])}::jsonb)`,
      }).where(and(eq(decisions.companyId, companyId), eq(decisions.dedupeKey, card.dedupeKey), eq(decisions.status, "open")))
        .returning({ id: decisions.id });
      return !!updated;
    },
    onUnread: async (u) => {
      const companyIds = await companiesUsingPrice(db, { provider: u.provider });
      for (const companyId of companyIds) await alerts.raise(unreadPricesCard(companyId, u) as Parameters<typeof alerts.raise>[0]);
      return companyIds.length > 0;
    },
  });
  if (opts.priceLookups) runners.setPriceLookupHook((ev) => modelPrices.beforeRunEvent(ev));
  // BOS-4245: hourly counts of every GitHub call the server makes (90-day retention, 20 MB ceiling and >5 refused/hour CEO alerts).
  const githubCalls = githubCallsService(db, {
    alert: (input) => alerts.raise(input),
    homeCompany: serverCo,
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  githubCallsLate = githubCalls;
  // BOS-4319: per-repository wait when GitHub answers with a rate-limit refusal (both tokens wait until GitHub's named time, CEO alert at first refusal, shown on Health).
  const githubRateLimit = githubRateLimitService({
    db,
    alert: (input) => alerts.raise(input),
    homeCompany: serverCo,
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  githubRateLimitLate = githubRateLimit;
  app.addHook("onClose", async () => githubRateLimit.close());
  // The GitHub watcher (BOS-1393): main.ts runs runDue() on the leader's timer; the owner's routes save the setting and check now.
  const githubWatch = githubWatchService(db, {
    fetch: opts.fetch,
    now: opts.now,
    token: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "github_watch"))[WATCH_TOKEN_ENV],
    feedback,
    notify: (agentId, input) => scheduler.notify(agentId, input),
    alert: (input) => alerts.raise(input),
    clearCard: (key, summary) => clearOwnerTodo(db, key, summary),
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    closeTicket: (ticketId, note) => work.updateTicket(ticketId, { state: "done", outcome: "completed", stateNote: note }),
    onCall: (event) => githubCalls.record(event),
    rateLimit: githubRateLimit,
    log: (m) => app.log.warn(m),
  });
  // Offline runners and the post-deploy "every runner is back" check (BOS-467).
  const runnerWatch = runnerWatchService(db, { isConnected: (id) => runners.isConnected(id), holdOn: async () => !!(await getHold(db)), wantedCompanies: () => launch.wantedCompanies(), guardFault: async (companyId) => ((await launch.status(companyId))?.container?.guardReason ?? null), notify: (n) => notes.notify(n), alert: (input) => alerts.raise(input), now: opts.now, log: (m) => app.log.warn(m) });
  // Server-health alerts (BOS-640): memory to the CEO, freezes to the owner. main.ts runs check() on the leader.
  health = serverHealthService({
    now: opts.now ? () => opts.now!().getTime() : undefined,
    stallsSince: (sinceMs) => stalls.since(sinceMs),
    ...opts.serverHealth,
    homeCompany: serverCo,
    openUpdateCard: async () =>
      (
        await db
          .select({ id: decisions.id, question: decisions.question })
          .from(decisions)
          .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'self_deploy'`, sql`${decisions.context}->>'target' = 'server'`))
          .orderBy(desc(decisions.createdAt))
          .limit(1)
      )[0] ?? null,
    isOpen: async (dedupeKey) => (await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, dedupeKey), eq(decisions.status, "open"))).limit(1)).length > 0,
    raise: async (input) => {
      // DR-085 (BOS-3249): the host warning's card is a detector fault; the owner notice (host_warning_owner) stays on the ladder.
      const asFault = (input as { kind?: string }).kind === "host_warning";
      const r = asFault ? await ledger.raiseFault({ kind: "host_warning", input: input as unknown as Parameters<typeof alerts.raise>[0] }) : await alerts.raise(input as Parameters<typeof alerts.raise>[0]);
      if (r) await notes.syncDecisions();
      return r;
    },
    log: (m) => app.log.warn(m),
  });
  const serverHealth = health;
  // The daily database backup (BOS-2176): the status line in Settings → Server and the one overdue alert. main.ts runs check() on the leader.
  const dailyBackup = dailyBackupService(db, {
    now: opts.now ?? (() => new Date()),
    homeCompany: serverCo,
    isOpen: async (dedupeKey) => (await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, dedupeKey), eq(decisions.status, "open"))).limit(1)).length > 0,
    raise: async (input) => {
      const r = await ledger.raiseFault({ kind: "daily_backup_stale", input: input as unknown as Parameters<typeof alerts.raise>[0] });
      if (r) await notes.syncDecisions();
      return r;
    },
    composeCmd: () => hostFacts.value("compose.cmd"),
    imageInstall: () => process.env.BOSSMAN_IMAGE_INSTALL === "1",
    appProject: () => trueNasProject(process.env),
    log: (m) => app.log.warn(m),
  });
  // BOS-2825: a git or Claude token whose own end date is a week away gets one owner card, raised by main.ts's leader timer.
  const tokenExpiry = tokenExpiryService(db, {
    now: opts.now ?? (() => new Date()),
    homeCompany: serverCo,
    isOpen: async (dedupeKey) => (await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, dedupeKey), eq(decisions.status, "open"))).limit(1)).length > 0,
    raise: async (input) => {
      const r = await alerts.raise(input as Parameters<typeof alerts.raise>[0]);
      if (r) await notes.syncDecisions();
      return r;
    },
    log: (m) => app.log.warn(m),
  });
  // BOS-2674: a host warning seen in 2 reports in a row tells the CEO; the panel reads what is being done about each one.
  const hostWarnings = hostWarningService(db, {
    now: opts.now ?? (() => new Date()),
    facts: () => hostFacts.sync(),
    homeCompany: serverCo,
    isOpen: async (dedupeKey) => (await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, dedupeKey), eq(decisions.status, "open"))).limit(1)).length > 0,
    card: async (dedupeKey) => (await db.select({ id: decisions.id, status: decisions.status, tier: decisions.tier, createdAt: decisions.createdAt, answer: decisions.answer }).from(decisions).where(eq(decisions.dedupeKey, dedupeKey)).orderBy(desc(decisions.createdAt)).limit(1))[0] ?? null,
    // BOS-3369: the streak's own card by id (answering frees the key), the receipt and the re-wake.
    cardById: async (id) => (await db.select({ id: decisions.id, status: decisions.status, tier: decisions.tier, createdAt: decisions.createdAt, answer: decisions.answer }).from(decisions).where(eq(decisions.id, id)).limit(1))[0] ?? null,
    ceoRanSince: async (companyId, since) =>
      (await db.select({ id: runsTable.id }).from(runsTable).innerJoin(agents, eq(agents.id, runsTable.agentId)).where(and(eq(runsTable.companyId, companyId), eq(agents.role, "ceo"), eq(runsTable.origin, HOST_WARNING_REASON), gte(runsTable.startedAt, since))).limit(1)).length > 0,
    wakeCeo: async (companyId, note) => {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
      if (ceo) await scheduler.notify(ceo.id, { reason: HOST_WARNING_REASON, ticketId: null, priority: 4, note });
    },
    // BOS-2737 / BOS-3397: the open ticket that names the key, with its assignee and first work run (owner-follow-up.ts).
    ticketFor: (key, companyId) => openTicketNaming(db, key, companyId),
    raise: async (input) => {
      const r = await alerts.raise(input as Parameters<typeof alerts.raise>[0]);
      if (r) await notes.syncDecisions();
      return r;
    },
    log: (m) => app.log.warn(m),
  });
  // BOS-4241 / BOS-4318: one write limiter shared by gitHosts (re-runs, cancels, API deletes, PR merges), the merge gate, pre-flight CI pushes/deletes, adoptMerge and deploy tags.
  // Enforces both the per-token rolling 1-hour CI write cap (seeded at boot from `github_call_counts`) and the per-repository 4-pushes-per-minute cap across all tokens.
  const defaultPushWindowMs = (globalThis as { __bossmanDefaultGithubPushWindowMs?: number }).__bossmanDefaultGithubPushWindowMs;
  const githubWrites = githubWriteLimiter({ capForProject: projectCapReader(db), capForCompany: companyCapReader(db), now: opts.now ? () => opts.now!().getTime() : undefined, pushWindowMs: opts.githubPushWindowMs ?? defaultPushWindowMs, log: (m) => app.log.warn(m) });
  githubWritesLate = githubWrites;
  await githubWrites.seedFromDb(db).catch((err) => app.log.warn(`github write limiter boot seed failed: ${String(err)}`));
  app.addHook("onClose", async () => githubWrites.close());
  const gitHosts = gitHostService({ fetch: opts.fetch, onCall: (event) => githubCalls.record(event), rateLimit: githubRateLimit, writeLimiter: githubWrites, now: opts.now });
  const gitTokenProbe = gitTokenActionsProbe({ db, gitHosts, gitToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "pull_request")).GIT_TOKEN, now: opts.now });
  const setup = setupService(db, { isConnected: (id) => runners.isConnected(id), hire: (companyId, input, hireOpts) => agentsSvc.hire(companyId, input, null, hireOpts), requireRunnerProof: opts.requireRunnerProof, now: opts.now, packFault: packFaultFor, launcherOn: () => launch.enabled, runnerSupportsPackWatch: (id) => runners.can(id, CLAUDE_PACK_WATCH_FEATURE) });
  const ceoStartCauses = ceoStartCauseService(db, {
    ceoRunBlock: (companyId) => scheduler.ceoRunBlock(companyId),
    startBlock: (companyId) => setup.startBlock(companyId),
    launcherOn: () => launch.enabled,
    launcherStatus: (companyId) => launch.status(companyId),
    now: opts.now,
  });
  ceoStartCauseOf = (companyId) => ceoStartCauses.forCompany(companyId);
  const startHoldDeps = () => ({ isConnected: (id: string) => runners.isConnected(id), requireProof: !!opts.requireRunnerProof, now: opts.now?.() ?? new Date() });
  const review = reviewService(db, {
    runners,
    work,
    loops,
    gitHosts,
    githubWrites,
    gitToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "pull_request")).GIT_TOKEN,
    gitCiToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "pull_request")).GIT_CI_TOKEN,
    notes,
    // BOS-3211: a merge that changed CHANGELOG.md may be the docs-check record: read main now, before the ticket moves on
    // and its held tickets are released, so a workflow-file merge right behind it is already held.
    releaseWindow: async (ticketId) => {
      const [m] = await db.select({ projectId: tickets.projectId, files: tickets.diffFiles }).from(tickets).where(eq(tickets.id, ticketId)).catch(() => []);
      if (m && (!m.files.length || m.files.includes(CHANGELOG_PATH))) await releaseWindow.run(m.projectId).catch(() => undefined);
    },
    // BOS-4612: the quick one-off merge steps (clash clear, until-done wake) run before any held ticket is released.
    onMerged: async (ticketId) => scheduler.onTicketMerged(ticketId, undefined, { deferReleases: true }),
    // BOS-4612: the releases run last, each guarded, so a failed release never fails the landing.
    releaseAfterMerge: (ticketId, causedByRunId) => scheduler.releaseDependents(ticketId, causedByRunId),
    scanList: () => privateDetails.forRunner(),
    scanListWarning,
    isLeader: () => leader.isLeader(),
    ciTiming: opts.ciTiming,
    cancelCheck: (jobId, reason) => checks.cancel(jobId, reason),
    // BOS-1602: train seats count only slots that can run a merge check.
    checkCapacity: (companyId) => checks.mergeCapacity(companyId),
    // BOS-3247: the merge line's faults (repeated failed merges, a line holder sent back, one failing check on several tickets).
    fault: (kind, f) => ledger.found(kind, f),
    faultOpen: (companyId, key) => ledger.openFault(companyId, key),
    ownerHeld: (companyId, projectId) => ownerSignedOffHeld(db, companyId, projectId, new Date()),
    // BOS-2686: when a merge goes live, the features its ticket delivers get their release rule worked out again.
    onLive: (ticketId) => feedback.syncFeaturesOf([ticketId]),
    recordGithubCall: (event) => githubCalls.record(event),
    githubRateLimit,
    alert: (input) => alerts.raise(input),
    preflightActive: (ticketId) => ciPreflightLate?.isRunning(ticketId) ?? false,
    // BOS-4575: the move-to-review hook may have died (a restart or a failed open) before a resubmitted ticket's round opened.
    openReviewRound: (ticketId) => scheduler.onTicketReview(ticketId, null),
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  runners.setBranchHead(opts.branchHead ?? ((ticketId) => review.head(ticketId)));
  review.setWakeHook((agentId, w) => scheduler.notify(agentId, w));
  // BOS-4580: unblocked wakes compare a change request's head with the branch's current head.
  decisionsSvc.setHeadHook((ticketId) => (opts.branchHead ? opts.branchHead(ticketId) : review.head(ticketId)));
  // BOS-4499: the merge phase words for a running slot's fault (the same holderPhase wording server_status and the Merges tab use).
  liveMergePhases = async () =>
    new Map(
      await Promise.all(review.runningMerges().map(async (r) => [r.ticketId, (await review.seatPhase(r.ticketId)).phase] as const)),
    );
  // The main-CI watcher (BOS-1072): a ticket for each distinct failing step of GitHub CI on main.
  const mainCi = mainCiService(db, {
    gitHosts,
    gitToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "pull_request")).GIT_TOKEN,
    gitCiToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "pull_request")).GIT_CI_TOKEN,
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    // BOS-3247: main failing at the same workflow, job and step as an open shared-check fault joins that fault.
    joinFault: (p) => joinMainCiFailure(db, { fault: (kind, f) => ledger.found(kind, f) }, p),
    notify: (agentId, input) => scheduler.notify(agentId, input),
    log: (m) => app.log.warn(m),
  });
  // The release window (BOS-3211): from the docs-check record on main until a Release run releases or is refused (skipped green runs leave it open), workflow-file merges wait.
  const releaseWindow = releaseWindowService(db, {
    gitHosts,
    gitToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "pull_request")).GIT_TOKEN,
    onClosed: () => review.releaseHolds(),
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  // BOS-4228: a release's install-result.json appearing on the public releases list wakes the Release Manager once, so the website is republished within the hour with no deploy near it.
  const releaseResultWatch = releaseResultWatchService(db, {
    gitHosts,
    gitToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "pull_request")).GIT_TOKEN,
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    notify: (agentId, input) => scheduler.notify(agentId, input),
    alert: (input) => alerts.raise(input),
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  // The nightly whole-repo secrets pass (BOS-1932): one ticket per key-shaped match on main, for the security reviewer.
  const secretScan = secretScanService(db, {
    runners,
    createTicket: (projectId, input) => work.createTicket(projectId, { ...input, createdBySystem: true }),
    notify: (agentId, input) => scheduler.notify(agentId, input),
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  checkWake = (agentId, w) => scheduler.notify(agentId, w);
  // BOS-1906: a held ticket ("Being checked") opens its reviews on a pass, or goes back to its agent on a failure; no agent run on a pass.
  checkHold = checkHoldService(db, {
    openReviews: async (ticketId) => ((await review.keptRound(ticketId).catch(() => false)) ? undefined : scheduler.onTicketReview(ticketId, null)),
    wake: (agentId, w) => scheduler.notify(agentId, w),
    now: opts.now,
    log: (m) => app.log.warn(m),
    branchHead: opts.branchHead ?? ((ticketId) => review.head(ticketId)), // BOS-3150: cheap head read
    // BOS-2303: a ticket approved while this check ran merges (or goes back) as soon as the check ends.
    releaseHolds: (ticketId) => review.releaseHolds(ticketId),
    // BOS-2880: the hold also waits for GitHub's CI before review (built below), so a ticket is not opened for review ahead of it.
    ci: (ticketId, head) => ciPreflightLate!.holdState(ticketId, head),
    // BOS-3247: a failed quick check is recorded for the stuck-work ledger's shared-check-failure (the ticket still goes back).
    checkFailed: async (ticketId, job) => {
      const key = logFailureKey(job.logTail ?? "", job.id);
      const [t] = key ? await db.select().from(tickets).where(eq(tickets.id, ticketId)) : [];
      if (!key || !t) return;
      // BOS-3567: settle calls this before judging main's fault, and a held ticket is settled again every sweep: once per job.
      if (await failureRecorded(db, ticketId, job.id)) return;
      // Evidence only (judge: false): the pre-review bounce sends the ticket back and wakes its author, so a fault raised from here
      // would say "held, not sent back" while it was. Holding these tickets is a follow-up; a later gate failure still counts them.
      await noteCheckFailure(db, {}, t, { ...key, source: "pre_review", jobId: job.id, judge: false });
    },
    // BOS-3567 rule C: a failed quick check whose only failing tests are main's (main red on them, or a re-run of them on main
    // still to report) is not sent back; the ticket keeps its place and is checked again once main is fixed.
    mainFault: async (ticketId, job) => {
      const [t] = await db.select({ id: tickets.id, companyId: tickets.companyId, projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId));
      return t ? mainFaultFor(db, t, job) : null;
    },
  });
  releaseGoLive = (companyId) => review.releaseGoLiveWaiters(companyId);
  // The owner's read-only merge queue screen (BOS-587): what runs, what waits, how the last ones ended.
  // In server mode (BOS-316, BOS-597) it reports the server-owned check queue's own mode, slots, and
  // running and waiting counts for the company, so the screen can show "waiting for a check slot".
  // The counts read only the live states, through check_jobs_state_queued: check_jobs has no company
  // index, so a company-only filter would read the whole table.
  const checkQueueSvc = checkQueue(db);
  const mergeQueue = mergeQueueService(db, {
    runningMerges: () => review.runningMerges(),
    restartCapHeld: (ticketId) => sweeps.heldByRestartCapSince(ticketId),
    limit: () => checkGate(db).limit(),
    // BOS-1942: where each running check runs, and where a finished merge check ran (read from the job records).
    runningChecks: (companyId) => runningCheckJobs(db, companyId),
    mergeRoom: (companyId, now, withinMs) => checks.mergeRoom(companyId, now, withinMs),
    endedMergePlaces: (companyId, ticketIds) => endedMergePlaces(db, companyId, ticketIds),
    serverHost: () => hostFacts.serverHost(),
    // BOS-1942: which machine holds how many of the check slots (the server, then each ready worker), so the page can say what the total is made of.
    slotSplit: async (companyId) => {
      const ms = await checks.machines(companyId);
      const ids = ms.map((m) => m.workerId).filter((x): x is string => !!x);
      const names = ids.length ? await db.select({ id: checkWorkers.id, name: checkWorkers.name }).from(checkWorkers).where(inArray(checkWorkers.id, ids)) : [];
      return ms.map((m) => ({ ranOn: m.workerId ? (names.find((n) => n.id === m.workerId)?.name ?? "a check worker") : "company runner", slots: m.limit }));
    },
    queueStatus: async (companyId) => {
      const [live] = (await db
        .select({
          running: sql<number>`(count(*) filter (where ${checkJobs.state} = 'running'))::int`.mapWith(Number),
          waiting: sql<number>`(count(*) filter (where ${checkJobs.state} = 'queued'))::int`.mapWith(Number),
        })
        .from(checkJobs)
        .where(and(eq(checkJobs.companyId, companyId), inArray(checkJobs.state, ["queued", "running"])))) as [{ running: number; waiting: number }];
      // BOS-1435: slots across the runner and ready check workers (the slots setting when there are none).
      return { slots: await checks.capacity(companyId), running: live?.running ?? 0, waiting: live?.waiting ?? 0 };
    },
    // BOS-1803: seat waiters (no check-queue place yet) come along too, for their train-seat place and lane.
    places: async (companyId) => new Map((await checkQueueSvc.list(companyId)).rows.filter((r) => r.kind === "merge" && r.state === "waiting" && (r.position || r.heldBySeat)).map((r) => [r.ticketId, { place: r.position, why: r.why, seatPlace: r.seatPlace, lane: r.lane }])),
    // BOS-2508: the train's own list of tickets waiting for a seat (a member that is not seated has no check job yet).
    seatPlaces: async (companyId) => {
      const out = new Map<string, number>();
      for (const p of await db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, companyId))) (trainFacts(p.id)?.waiting ?? []).forEach((id, i) => out.set(id, i + 1));
      return out;
    },
    // BOS-4217: why a ticket waits for a place: its newest merge-line seat hold, or worked out now when it has none yet.
    seatWaitReason: async (ticketId) => {
      const a = await seatWaitReasonFor(db, ticketId).catch(() => null);
      return a ? { reason: a.why, detail: a.detail } : null;
    },
    // BOS-1486: the live reasons a merge waits, so the screen never says "waiting for a slot" for another cause.
    runnerConnected: async (companyId) => {
      const [r] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, companyId));
      return !!r && runners.isConnected(r.id);
    },
    runnerUpdateOn: async () => {
      const h = await getHold(db);
      return !!h && h.kind !== "wrapup";
    },
    // BOS-2786: a wrap-up holds new checks too (drainPending above), so a waiting merge names it, not "a slot".
    wrapUpOn: async () => (await getHold(db))?.kind === "wrapup",
    launcherOn: () => launch.enabled,
    // BOS-2359: the landing turns and the usual GitHub wait, for the holder's line and the estimates.
    landingTurns: (companyId) => review.landingTurnStatus(companyId),
    usualCiWait: (companyId) => usualCiWait(db, companyId, (opts.now ?? (() => new Date()))()),
    // BOS-2505: the banner's "last one expected by" uses the usual check time with the same GitHub wait.
    usualMergeCheck: (companyId) => usualMergeCheck(db, companyId, (opts.now ?? (() => new Date()))()),
    estimates: (companyId) => mergeEstimates.read(companyId),
    // BOS-1594: the stuck/over-capacity verdict's two live facts: an empty train seat (the restart seed wait excluded), and a check worker.
    emptySeatSince: async (companyId) => {
      const since = (await mergeTrainStatus(db, companyId).catch(() => [])).filter((p) => !p.seeding && p.emptySeatSince).map((p) => new Date(p.emptySeatSince!).getTime());
      return since.length ? Math.min(...since) : null;
    },
    workerReady: async (companyId) => (await checkWorkersSvc.list()).some((w) => w.enabled && w.connected && w.companies.some((c) => c.id === companyId && c.ready)),
    queueDetail: async (companyId) => {
      const q = await checkQueueSvc.list(companyId);
      const fix = q.rows.find((r) => r.fixesMain);
      return {
        slots: q.slots,
        busy: q.rows.filter((r) => r.state === "running").map((r) => ({ ref: r.ref, title: r.title, kind: r.kind === "merge" ? "merge check" : r.kind === "full" ? "full check" : "quick check" })),
        mainRed: q.rows.some((r) => r.heldByMain),
        fixRef: fix ? (fix.ref ?? fix.title) : null,
        seatWait: q.rows.filter((r) => r.heldBySeat).map((r) => r.ticketId),
        // BOS-1515: tickets the train holds to land on main alone, with the clash.
        heldAlone: (await mergeTrainStatus(db, companyId).catch(() => [])).flatMap((p) => p.heldAlone),
      };
    },
    now: opts.now,
  });
  mergeLineForDeploy = async (companyId) => {
    const view = await mergeQueue.get(companyId);
    const line = view.line;
    const heldByFix = line && line.state === "held_behind_fix" ? new Map(line.fixes.map((f) => [f.ticketId, line.held])) : new Map<string, number>();
    return { count: view.lineCount, heldByFix };
  };
  // BOS-1489: the start hold's two counts. Merges: the Merge queue page's own figure. Quick checks: queued jobs that aren't a
  // merge or a full check, through check_jobs_state_queued (state first), counted for the company.
  // BOS-2196: cards that need the owner, the Dashboard's Needs you figure (queueTally().open), only when that limit is on.
  setStartHoldCounts(async (companyId, want) => {
    const [q] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(checkJobs)
      .where(and(eq(checkJobs.state, "queued"), eq(checkJobs.companyId, companyId), eq(checkJobs.scope, "quick"), ne(checkJobs.kind, "merge")));
    return { merges: await mergeQueue.waitingCount(companyId), quickChecks: q?.n ?? 0, ...(want?.owner ? { ownerWaiting: (await decisionsSvc.queueTally({ companyId })).open } : {}) };
  });
  // BOS-4386: the CEO's brief carries the banner the owner sees on Decisions, from the Merge queue's one verdict (same words).
  // The same text goes to server_status (mergeLineBanner), declared where server_status is built.
  setMergeLineBanner(mergeLineBannerOf);
  // BOS-2058: every update wait that is on, for the owner's screens and the CEO's server_status (one list, update-waits.ts).
  const currentUpdateWaits = async () => {
    const landing = await review.landingWaitFacts().catch(() => ({ since: null, ids: [] as string[], names: [] as string[], endsAt: null }));
    // BOS-2479: what the drain still waits on, from the same reads as the drain (runner checks only), and the worker's
    // checks it lets run and does not wait for. A failed read leaves the line as it was (no counts), never a wrong count.
    const at = new Date();
    const drain = await Promise.all([runnerBusy(db, true, at), runnerChecks(db, at), workerChecks(db)])
      .then(([busy, onRunner, onWorker]) => ({ runs: busy.runsTotal, runnerChecks: onRunner, workerChecks: onWorker }))
      .catch(() => undefined);
    return activeWaits(db, { landingSince: landing.since, landingNames: landing.names, ...(drain ? { drain } : {}) });
  };
  // An approved server update waits for a quiet machine (BOS-420): enough free memory, no merge check in flight,
  // few runs. Its soft hold parks new checks and caps runs until the standby window ends. main.ts steps it.
  const deployWait = deployWaitService(db, {
    headroom: () => selfDeploy.headroom(),
    checksRunning: async () => {
      // BOS-2058: only checks the hold itself stops from starting (not a worker's quick checks, which it lets through).
      return review.gateState().running + (await serverWaitChecks(db));
    },
    // BOS-3116: merges waiting on GitHub CI, shown beside the running checks; they use no machine, so they never hold the update.
    ciWaiting: async () => await review.ciWaitCount(),
    openRuns: async () => {
      // BOS-2088: the one "an update waits for it" rule (runner-busy.ts updateWaitCountsRun). It also leaves out the CEO's
      // reply lane, which this count alone used to include, so an "update alert" run no longer held the wait it reports on.
      const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(runsTable).where(and(isNull(runsTable.endedAt), updateWaitCountsRun()))) as [{ n: number }];
      return n;
    },
    send: (ctx, id, o) => selfDeploy.send(ctx, id, o),
    takeBack: (id) => selfDeploy.takeBack(id),
    requestWaiting: (id) => selfDeploy.requestWaiting(id),
    status: () => selfDeploy.status(),
    replay: () => selfDeploy.lastReplay(),
    serverHasCommit: (commit) => selfDeploy.serverHasCommit(commit),
    // BOS-3038: the wait's "the hand update has reached the server" test reads what runs, not the checkout a hand card's step 1 pins.
    available: () => selfDeploy.availableAsRunning(),
    trialUntil: () => selfDeploy.trialUntil(),
    runnerCardOpen: () => selfDeploy.runnerCardOpen(),
    drainOn: async () => !!(await getHold(db)),
    notify: (n) => notes.notify(n),
    tellCeo: (note, ownerCard) => selfDeploy.tellCeo(note, undefined, ownerCard),
    // BOS-2058: through the CEO's reply lane, which an update's hold never holds and no wait counts (wake-classes.ts PASSES_UPDATE_HOLD).
    wakeCeo: async (note, owner) => {
      const ceo = await serverCeo(db, { notify: (n) => notes.notify(n) });
      if (ceo) {
        await scheduler.notify(ceo.id, {
          reason: UPDATE_ALERT_REASON,
          ticketId: null,
          priority: 4,
          note,
          ownerCard: async () =>
            !!(await raiseStraightCard(db, {
              companyId: ceo.companyId,
              ...(owner?.dedupeKey ? { dedupeKey: owner.dedupeKey } : {}),
              question: owner?.question ?? `${note}\n\nNo agent checked this first because “Update and host alerts” is set to “Straight to me”.`,
            })),
        });
      }
    },
    released: async () => {
      await review.gatePump();
      await checks.sweep();
      await scheduler.tick();
    },
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  decisionsSvc.setDeployWaitHook(deployWait);
  // The merge line jam alert (BOS-766): the same view the Merge queue screen reads, and the owner's own
  // notification service, so quiet hours and caps apply as for every other notification.
  const mergeJam = mergeJamService(db, {
    view: (companyId) => mergeQueue.get(companyId),
    observeEstimate: (companyId, o) => mergeEstimates.observe(companyId, o),
    notify: (input) => notes.notify(input),
    // A card holding an approved merge that looks stale goes to the CEO once (BOS-1078).
    tellCeo: async ({ companyId, ticketId, note, reason }) => {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
      if (ceo) await scheduler.notify(ceo.id, { reason: reason ?? "merge held by a stale card", ticketId, priority: 2, note });
    },
    now: opts.now,
  });
  // Priority watch (BOS-1514): the CEO is woken on a wake that is never dropped; the owner gets one notification per stop.
  const priorityWatch = priorityWatchService(db, {
    tellCeo: async ({ companyId, ticketId, note }) => {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
      return ceo ? scheduler.notify(ceo.id, { reason: PRIORITY_WATCH_REASON, ticketId, priority: 2, note }) : null;
    },
    // BOS-4404: "nothing is under way" wakes the ticket's own assignee first; the CEO is woken at most every 30 minutes.
    wakeAssignee: ({ agentId, ticketId, note }) => scheduler.notify(agentId, { reason: PRIORITY_WATCH_REASON, ticketId, priority: 2, note }),
    ceoEveryMs: CEO_EVERY_MS,
    branchHead: opts.branchHead ?? ((ticketId) => review.head(ticketId)),
    notify: (input) => notes.notify(input),
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  // BOS-2359: one CEO alert when a landing turn has been held for over twice the usual GitHub wait; it closes itself when the turn ends.
  const landingTurnAlert = landingTurnAlertSweep({
    companies: async () => (await db.select({ id: companies.id }).from(companies).where(eq(companies.paused, false))).map((c) => c.id),
    held: async (companyId) => {
      const ci = new Map(review.runningMerges().map((m) => [m.ticketId, m.ci]));
      return (await review.landingTurnStatus(companyId)).flatMap((s) => (s.holder ? [{ projectId: s.projectId, ticketId: s.holder.ticketId, ref: s.holder.ref, title: s.holder.title, sinceMs: Date.parse(s.holder.since), waitingFor: ci.get(s.holder.ticketId) ? `its GitHub run (started ${new Date(ci.get(s.holder.ticketId)!.since).toISOString().slice(11, 16)} UTC)` : "its check or merge" }] : []));
    },
    usual: (companyId) => usualCiWait(db, companyId, (opts.now ?? (() => new Date()))()),
    fault: ({ companyId, ticketId, words, heldMin, usualMin }) => ledger.found("landing-turn-late", { companyId, subject: ticketId, ticketId, ref: { words, heldMin, usualMin }, once: true }),
    now: opts.now ?? (() => new Date()),
  });
  // Merge stall alarm (BOS-1515): an empty train seat or a restack loop while tickets wait, raised as a ledger fault (BOS-3247).
  const mergeStall = mergeStallService(db, {
    fault: ({ companyId, projectId, ticketId, cause, words }) => ledger.found("merge-line-stalled", { companyId, subject: projectId, ticketId, ref: { projectId, cause, words }, once: true }),
    now: opts.now,
    log: (m) => app.log.warn(m),
    // BOS-1841: no empty-seat or no-landing alarm while new checks are paused on purpose for a server update.
    paused: async () => (await softHold(db, opts.now?.())).on,
    // BOS-3192: nor while the project's main is red: merges are held back for the fix on purpose.
    mainRed: async (projectId) => (await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, projectId)))[0]?.s === "red",
  });
  // Idle check capacity (R46, BOS-1814): the CEO after 5 minutes, the owner after 30, once per machine and job.
  const checkIdle = checkIdleService({
    slots: () => checks.idleSlots(),
    // The slot kept for merges is expected while a merge check is queued or running, or an approved ticket is in the merge line (waiting on GitHub CI included).
    mergeActive: async (companyId) => {
      const [j] = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"]))).limit(1);
      return !!j || (await mergeQueue.lineSize(companyId)) > 0;
    },
    // BOS-3247: a stuck-work fault to the infra engineer (the CEO if it doesn't act), closed when the queued check is taken.
    fault: ({ companyId, ticketId, machine, jobId, words }) => ledger.found("idle-check-slot", { companyId, subject: jobId, ticketId, ref: { machine, words }, once: true }),
    now: opts.now,
    log: (m) => app.log.warn(m),
  });
  decisionsSvc.setLoopHooks({
    sendBack: (ticketId, text, reviewer) => review.sendBack(ticketId, text, reviewer),
    // A sign-off card for older code is replaced before the press is taken, with the reason (BOS-734).
    signoffStale: (ticketId, cardHead) => review.signoffStale(ticketId, cardHead),
    // A stalled-review card's actions (BOS-404, BOS-426): take it, hand it to another reviewer, send it back, or leave it.
    reviewStall: (ctx, answer, byAgentId) => review.reviewStall(ctx, answer, byAgentId),
    // Answering "Approve and merge" on the sign-off card starts a tracked landing without holding the
    // answer open: the check can take 10+ minutes, so the card closes at once and the ticket page and
    // Decisions show "Checking and merging" while it runs (including lock retries) (BOS-559). The merge
    // result arrives in the feed as it does today: a failed landing is recorded on the ticket and raised
    // as a card by land()/startLanding(), so the owner is still told and can approve it again.
    land: (ticketId, reviewer, merge) =>
      (merge?.markDone
        ? // Nothing to merge (no repo, or a no-code ticket): the owner's own sign-off finishes it in the same press (BOS-471).
          work.updateTicket(ticketId, { state: "done", outcome: "completed", overLimit: true, stateNote: "The owner approved and signed it off; there was nothing to merge." })
        : review.startLanding(ticketId, reviewer)
      ).catch(async (err) => {
        // Waiting on the sign-off, or another merge already running, is a wait, not a failed merge: no card.
        if (isSignoffPending(err) || err instanceof ReviewHeldError) return;
        if (err instanceof ReviewError && /already being checked and merged/i.test(err.message)) return;
        // A landing that couldn't start has already left a trail and a card (startLanding), so raise nothing
        // more, so a single failed press never leaves two cards saying the same thing; log it in case an
        // unexpected error got this far without one.
        app.log.warn(`the sign-off answer started no merge for ${ticketId}: ${(err as Error).message}`);
      }),
    // An answer that arrives after the ticket moved on is told to the owner, not thrown back at them.
    landAgain: (ticketId, skipChecks) =>
      review.startLanding(ticketId, "the owner", null, { skipChecks }).catch(async (err) => {
        const [t] = await db.select({ companyId: tickets.companyId, title: tickets.title }).from(tickets).where(eq(tickets.id, ticketId));
        if (t) await decisionsSvc.raise({ companyId: t.companyId, agentId: null, question: `"${t.title}" couldn't be merged: ${(err as Error).message} Approve it again from the ticket once that's fixed.`, options: ["Got it"], recommended: "Got it", steps: ["Fix what stopped the merge, then open the ticket and approve the merge again."] });
      }),
    stopTicket: async (ticketId) => {
      const stopped = await db.update(wakes).set({ status: "dropped", statusReason: "work stopped by the owner" }).where(and(eq(wakes.ticketId, ticketId), inArray(wakes.status, ["queued", "deferred"]))).returning({ id: wakes.id });
      // BOS-2356: a nudge dropped here is never silent: its sender is told.
      await scheduler.nudgesDropped(stopped.map((w) => w.id), "the owner stopped work on the ticket it was about");
      await work.updateTicket(ticketId, { state: "done", outcome: "cancelled", overLimit: true });
    },
    moveAfterMerge: (ticketId, criteria) => review.moveAfterMerge(ticketId, criteria),
    raiseCap: async (ticketId) => {
      const [t] = await db.select({ cap: tickets.costCapMicros, projectCap: projects.ticketCostCapMicros }).from(tickets).innerJoin(projects, eq(projects.id, tickets.projectId)).where(eq(tickets.id, ticketId));
      const cap = t?.cap ?? t?.projectCap;
      if (cap) await db.update(tickets).set({ costCapMicros: Math.ceil(cap * 1.5) }).where(eq(tickets.id, ticketId));
      // Waiting work for the ticket can go again.
      await db.update(wakes).set({ status: "queued", statusReason: null, notBefore: null }).where(and(eq(wakes.ticketId, ticketId), eq(wakes.status, "deferred")));
    },
  });
  // BOS-1664: GitHub's own jobs before review, for a branch that changes CI or image files (GitHub projects with a readable token only).
  const preflightScanList = scanListReader({ read: () => privateDetails.forRunner(), ...scanListWarning });
  const ciPreflight = ciPreflightService(db, {
    hosts: gitHosts,
    timing: { ...CI_PUBLISH_TIMING, ...opts.ciTiming },
    log: (m) => app.log.warn(m),
    wake: (agentId, w) => scheduler.notify(agentId, w),
    // BOS-2880: a finished run settles the ticket held as "Being checked" (opens the reviews or sends it back) instead of waking its agent.
    settleHold: async (ticketId) => (await checkHold?.settle(ticketId)) ?? "none",
    // BOS-3118: an approval that came while the run went was held; the run's end starts that merge.
    releaseHolds: (ticketId) => review.releaseHolds(ticketId),
    // BOS-4231: no GitHub run while a merge-check fix is open; the run starts by itself once it is merged and live.
    fixes: (ticketId) => openMergeFixRefs(db, ticketId),
    // BOS-4231: a refused push still holding a ticket after two hours wakes the CEO once, with the host's own words.
    wakeCeo: async (t, note) => {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt))).limit(1);
      if (!ceo) return false;
      await scheduler.notify(ceo.id, { reason: "decision", ticketId: t.id, priority: 3, note });
      return true;
    },
    // BOS-4243: the context (and the project's GitHub CI setting it reads first) lives in ci-preflight-context.ts, where a test drives it.
    // BOS-4245: it also counts each push and branch delete per hour and per token name.
    // BOS-4319: and waits while GitHub's rate-limit refusal for the repository is active.
    // BOS-4241: and sends every push and branch delete through the hourly GitHub write limiter.
    context: homeCompanyOnly(db, preflightContext({ db, runners, env: (companyId) => secretsSvc.resolveCompanyEnv(companyId, "pull_request"), githubCalls, scanList: () => preflightScanList.forScan(), scanListIsSet: () => privateDetails.isSet(), mergeWaitMs: MERGE_WAIT_MS, githubRateLimit, githubWrites, now: opts.now })),
  });
  ciPreflightLate = ciPreflight;
  // BOS-3262: the project's own check, else the repo's script when the branch has it, else none. The runner says "There's
  // no <path>" only when the branch lacks the file; any other failure keeps the script, as before.
  const branchHas = (runnerId: string, t: { id: string; projectId: string }) => (file: string) =>
    runners.request(runnerId, (requestId) => ({ type: "workspace.file", requestId, projectId: t.projectId, ticketId: t.id, path: file })).then(() => true, (err: Error) => !/^There's no /.test(err?.message ?? ""));
  const checkRequests = checkRequestService(db, { preflight: ciPreflight, command: (scope, t, runnerId) => projectCheckCommand(db, scope, t.projectId, branchHas(runnerId, t)), diff: async (runnerId, projectId, ticketId) => {
    // BOS-2984: measured from the merge-base with the default branch, like the review diff. From the recorded start, a branch
    // moved onto a newer main counted main's CI and image files as its own and got GitHub's CI run before review for them.
    const [p] = await db.select({ defaultBranch: projects.defaultBranch }).from(projects).where(eq(projects.id, projectId));
    return runners.request<WorkspaceDiff>(runnerId, (requestId) => ({ type: "workspace.diff", requestId, projectId, ticketId, ...(p?.defaultBranch ? { baseRef: p.defaultBranch } : {}) }), RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS);
  } });
  // A restart loses the in-memory GitHub-CI pre-flight runs; start those again once runners have had time to reconnect.
  // Runners may come back later than 60 s after an update, so tickets skipped for want of one are retried every 2 minutes for 30 minutes.
  const stopPreflightRecover = ciPreflight.recoverRepeatedly({ firstMs: 60_000, everyMs: 120_000, forMs: 30 * 60_000 });
  app.addHook("onClose", async () => stopPreflightRecover());
  // BOS-2663: an install from the published images looks for a newer release at least daily and tells the owner once per version.
  // Without the three BOSSMAN_ values the updater hands each server colour (a source install), the service is off and offers nothing.
  // BOS-4040: also syncs the owner's saved ntfy route to the updater watchman and reports recorded outage incidents to the feed & CEO.
  const readNtfyRoute = buildNtfyRouteReader({
    getSettings: () => notes.getSettings(),
    revealSecret: (id) => secretsSvc.reveal(id),
  });
  const releaseWatch = releaseWatchService(db, {
    fetch: opts.fetch,
    now: opts.now,
    notify: (n) => notes.notify(n),
    hasNtfy: async () => !!(await notes.getSettings()).ntfy,
    isLeader: () => leader.isLeader(),
    log: (m) => app.log.warn(m),
    readNtfyRoute,
    wakeCeo: async (note, reason, ownerCard) => {
      const ceo = await serverCeo(db, { notify: (n) => notes.notify(n) });
      if (!ceo) return;
      await scheduler.notify(ceo.id, { reason, note, ...(ownerCard ? { ownerCard } : {}) });
    },
    onContainers: async () => {
      await hostFacts.sync();
    },
    watchTokenSecret: {
      save: async (existingId, token) => {
        if (existingId) {
          const rotated = await secretsSvc.rotate(existingId, token, { acceptUnusualFormat: true });
          if (rotated) return existingId;
        }
        return (await secretsSvc.create({ name: "watch ntfy alert token", kind: "generic", value: token, acceptUnusualFormat: true })).secret.id;
      },
      reveal: (id) => secretsSvc.reveal(id),
      remove: (id) => secretsSvc.remove(id),
    },
  });
  imageContainersLate = () => releaseWatch.containerReadings();
  imageContainersLastAtLate = () => releaseWatch.lastContainerReadingsAt();
  const stopReleaseWatch = releaseWatch.start();
  app.addHook("onClose", async () => stopReleaseWatch());
  // BOS-4235: about 15 minutes after the owner presses "Done" on a go-live setup card whose step names a fact Boss Man can read
  // (the launcher's envMemoryCap is the first), the fact is read; if it still shows the old state the card comes back with the reading.
  const setupReadback = setupReadbackService(db, { sources: { launcherChecks: () => launch.checks() }, now: opts.now, isLeader: () => leader.isLeader(), log: (m) => app.log.warn(m), wake: (w) => scheduler.notify(w.agentId, w) });
  const stopSetupReadback = setupReadback.start();
  app.addHook("onClose", async () => stopSetupReadback());
  // BOS-1749: bossman-ci/* branches the gate's own cleanup missed (a restart mid-check, a refused delete) are deleted from GitHub.
  // BOS-4242/BOS-4308: through the one throttled pass (at most 5 deletes per 30-minute pass, <= 10/hour, routed through BOS-4241's
  // hourly write limiter, raising a CEO alert card if > 25 branches or > 5 consecutive delete failures are seen). This idle timer
  // stays the 30-minute leftover schedule: first 5 minutes after start, then every 30 minutes; branches under 6 hours old with no
  // ticket, active CI waits or pre-review runs, and branches of tickets still open, stay.
  const sweepCi = () => void review.ciBranchIdle()?.catch(() => undefined);
  const ciSweepFirst = setTimeout(sweepCi, 5 * 60_000);
  const ciSweepEvery = setInterval(sweepCi, 30 * 60_000);
  ciSweepFirst.unref();
  ciSweepEvery.unref();
  app.addHook("onClose", async () => { clearTimeout(ciSweepFirst); clearInterval(ciSweepEvery); });
  // BOS-2627: the roadmap tool lists each milestone's status and CEO plan as the page shows them, so it gets the roadmap's own service.
  await mcpRoutes(app, db, { decisions: decisionsSvc, engagements: engagementsSvc, deploys: deploysSvc, runs: runsSvc, review, notes, chapters, work, planning: planningService(db, planningHooks), feedback, ticketChat, wiki, skills: skillsSvc, skillProposals, agents: agentsSvc, pa, images, watchdog, alerts, retro, serverStatus, launcher: launch, funding, now: opts.now, hostFacts, deviceProfiles, addons: addonFacts, selfDeployCards: () => selfDeploy.cardFacts(), afterHoldRelease: (h) => selfDeploy.afterHoldRelease(h), checkRequests, githubWatch, ownerAnswerEmbedder: (companyId) => semantic.ownerAnswerEmbedder(companyId), ticketEmbedder: (companyId) => semantic.ticketEmbedder(companyId), gitTokenProbe, modelPrices }, { onTicketDone: (ticketId, runId) => Promise.all([scheduler.onTicketDone(ticketId, runId), decisionsSvc.withdrawMergeCardsForTicket(ticketId)]), onTicketReview: async (ticketId, agentId, runId) => ((await review.keptRound(ticketId).catch(() => false)) ? undefined : scheduler.onTicketReview(ticketId, agentId, runId)), nudge: (i) => scheduler.nudge(i), wake: (agentId, i) => scheduler.notify(agentId, i), onRunTicket: (ticketId, runId) => work.attachRun(ticketId, runId), reconsiderPriorityHold: (ticketId) => scheduler.reconsiderPriorityHold(ticketId) });
  // The feedback portal's public API, on this listener too, so the owner can try it here.
  await portalRoutes(app, { feedback, secureCookies: opts.secureCookies ?? true, limits: opts.portalLimits, now: opts.now ? () => opts.now!().getTime() : undefined, mailer, portalUrl: opts.portalUrl });

  app.setErrorHandler((err, req, reply) => {
    // `message` is what the web app shows, so it names the first problem and its field in words (BOS-3641).
    if (err instanceof ZodError) return reply.code(400).send({ error: "invalid_request", message: refusedInputMessage(err.issues[0]), issues: err.issues });
    if (err instanceof SecretRejected) return reply.code(422).send({ error: "secret_rejected", problems: err.problems });
    if (err instanceof WorkError || err instanceof FeedbackError) return reply.code(err.status).send({ error: err instanceof WorkError && err.field ? "conflict" : "rejected", message: err.message, ...(err instanceof WorkError && err.field ? { field: err.field } : {}) });
    const code = pgCode(err);
    if (code === "23505") return reply.code(409).send({ error: "already_exists" });
    if (code === "23503") return reply.code(422).send({ error: "unknown_reference" });
    if (code === "23514") return reply.code(422).send({ error: "constraint_violated" });
    // A route's time limit (BOS-3416): a plain 503, not an internal error; the slow line is logged by owner-route-timing.
    if (isHandlerTimeout(err)) return reply.code(503).send(timeoutReply(req.routeOptions.handlerTimeout || ownerTiming.limitMs));
    if ((err as { statusCode?: number }).statusCode && (err as { statusCode: number }).statusCode < 500) return reply.send(err);
    app.log.error(err);
    return reply.code(500).send({ error: "internal_error" });
  });

  /** Secure flag for one request: see AppOptions.secureCookies. */
  const cookieSecure = (req: FastifyRequest) => (opts.secureCookies === "auto" ? req.protocol === "https" : opts.secureCookies ?? true);

  async function startSession(req: FastifyRequest, reply: FastifyReply, ownerId: string) {
    const token = newSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
    await db.insert(sessions).values({ tokenHash: hashToken(token), ownerId, expiresAt });
    reply.setCookie(SESSION_COOKIE, token, {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: cookieSecure(req),
      expires: expiresAt,
    });
  }

  /** The signed-in owner's username, for the log. */
  async function ownerName(req: FastifyRequest) {
    const token = req.cookies[SESSION_COOKIE];
    const [row] = token ? await db.select({ username: owners.username }).from(sessions).innerJoin(owners, eq(owners.id, sessions.ownerId)).where(eq(sessions.tokenHash, hashToken(token))) : [];
    return row?.username ?? "the owner";
  }

  /** The signed-in owner's id, for rows kept per owner (device profiles). Only valid behind requireOwner. */
  async function currentOwnerId(req: FastifyRequest): Promise<string | null> {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return null;
    const [s] = await db.select({ ownerId: sessions.ownerId }).from(sessions).where(and(eq(sessions.tokenHash, hashToken(token)), gt(sessions.expiresAt, new Date())));
    return s?.ownerId ?? null;
  }

  async function requireOwner(req: FastifyRequest, reply: FastifyReply) {
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const [s] = await db
        .select({ ownerId: sessions.ownerId })
        .from(sessions)
        .where(and(eq(sessions.tokenHash, hashToken(token)), gt(sessions.expiresAt, new Date())));
      if (s) return;
    }
    return reply.code(401).send({ error: "not_signed_in" });
  }

  // ---------- Public ----------

  // Public and cheap: no DB. Build facts only, nothing secret. The image HEALTHCHECK and the deploy script read `ok`.
  const build = () => ({ version: SERVER_VERSION, commit: process.env.BOSSMAN_COMMIT || "dev", role: leader.role(), colour: colour(), startedAt: STARTED_AT, standbyReason: leader.standbyReason() });
  app.get("/api/health", async () => ({ ok: true, ...build() }));
  // Readiness: also proves the database answers.
  app.get("/api/ready", async (_req, reply) => {
    try {
      await db.execute(sql`select 1`);
      return { ok: true, db: true, ...build() };
    } catch {
      return reply.code(503).send({ ok: false, db: false, ...build() });
    }
  });

  app.get("/api/setup", async () => {
    const [row] = await db.select({ n: count() }).from(owners);
    return { needsSetup: (row?.n ?? 0) === 0 };
  });

  /** First run only: create the single owner account. */
  // Never cleared after sign-up: the owner count above already refuses, and a second request in flight must still meet the check.
  const activeSetupCode = opts.setupCode?.trim() || undefined;
  const setupAttempts = loginLimiter(opts.loginLimits, () => (opts.now ? opts.now().getTime() : Date.now()));
  app.post("/api/setup", async (req, reply) => {
    const [row] = await db.select({ n: count() }).from(owners);
    if ((row?.n ?? 0) > 0) return reply.code(409).send({ error: "already_set_up", message: "This Boss Man already has an owner account. Sign in instead." });
    if (activeSetupCode) {
      // Per-IP only (passing req.ip for both slots) so a scanner from one address cannot lock out the real owner.
      const wait = setupAttempts.retryAfter(req.ip, req.ip);
      if (wait > 0) {
        const minutes = Math.ceil(wait / 60_000);
        return reply
          .code(429)
          .header("retry-after", String(Math.ceil(wait / 1000)))
          .send({ error: "too_many_attempts", message: `Too many wrong setup codes. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` });
      }
      const rawCode = typeof (req.body as { setupCode?: unknown } | null)?.setupCode === "string" ? (req.body as { setupCode: string }).setupCode : "";
      if (!rawCode.trim()) {
        setupAttempts.failed(req.ip, req.ip);
        return reply.code(403).send({ error: "setup_code_required", message: `Enter the one-time setup code printed when Boss Man installed. "Can't find the code?" shows how to print it again.` });
      }
      if (!setupCodesMatch(activeSetupCode, rawCode)) {
        setupAttempts.failed(req.ip, req.ip);
        return reply.code(403).send({ error: "invalid_setup_code", message: `That setup code does not match. "Can't find the code?" shows how to print it again.` });
      }
    }
    const body = SetupCredentials.parse(req.body);
    const [owner] = await db.insert(owners).values({ username: body.username, passwordHash: await hashPassword(body.password) }).returning();
    setupAttempts.succeeded(req.ip, req.ip);
    await clearStoredSetupCode(db);
    await startSession(req, reply, owner!.id);
    return reply.code(201).send({ username: owner!.username });
  });

  // BOS-2177: the first time sign-in locks, tell the owner once (an alert and one activity line, on the oldest
  // company, as sign-in belongs to no company). The text carries the address only: never a guessed name or password.
  // BOS-2207: at most 3 notices an hour across all addresses; the ones held back are counted in the next notice.
  const lockoutGate = lockoutNoticeGate(3, 60 * 60_000, () => (opts.now ? opts.now().getTime() : Date.now()));
  const logins = loginLimiter(opts.loginLimits, () => (opts.now ? opts.now().getTime() : Date.now()), (e) => {
    const gate = lockoutGate.take();
    if (!gate.send) {
      if (gate.summaryInMs !== undefined) {
        // One summary when the window frees up: "N more locks", so the owner sees the size of a burst.
        setTimeout(() => {
          const n = lockoutGate.flush();
          if (n === 0) return;
          notes
            .notify({ companyId: null, agentId: null, level: "flag", title: `${n} more sign-in lock${n === 1 ? "" : "s"} (addresses or usernames) in the last hour were not announced one by one`, body: "If this wasn't you, change your password in Settings → Account.", link: "#/settings" })
            .catch((err) => app.log.warn({ err }, "sign-in lockout summary failed"));
        }, gate.summaryInMs).unref();
      }
      return;
    }
    const more = gate.held > 0 ? ` (${gate.held} more lock${gate.held === 1 ? "" : "s"} in the last hour were not announced)` : "";
    const limits = opts.loginLimits ?? DEFAULT_LOGIN_LIMITS;
    const address = e.ip.replace(/[^0-9a-fA-F.:%]/g, "").slice(0, 64) || "an unknown address";
    const at = new Date(e.at);
    void (async () => {
      const homeId = await serverCo();
      const home = homeId ? { id: homeId } : null;
      await notes.notify({
        companyId: null,
        agentId: null,
        level: "flag",
        title: e.byAddress
          ? `Sign-in was locked after ${limits.maxFailures} wrong passwords from ${address}${more}`
          : `Sign-in for ${e.ownerUsername ? "the owner's username" : "a username"} was locked after ${limits.maxFailures} wrong passwords from several addresses, the latest ${address}${more}`,
        body: "If this wasn't you, change your password in Settings → Account.",
        link: "#/settings",
      });
      if (home) await record(db, { companyId: home.id, kind: "security", summary: `Sign-in locked after ${limits.maxFailures} failed attempts from ${address} at ${at.toISOString()}`, detail: { address, at: at.toISOString(), byAddress: e.byAddress, byUsername: e.byUsername, held: gate.held }, at });
    })().catch((err) => app.log.warn({ err }, "sign-in lockout alert failed"));
  });
  // shortcut: lost on restart, harmless because a restart already clears the in-memory login limiter above (BOS-4985).
  let lastResetClearedAt = 0;
  app.post("/api/login", async (req, reply) => {
    const body = Credentials.parse(req.body);
    let wait = logins.retryAfter(req.ip, body.username);
    if (wait > 0) {
      // BOS-4985: a host-side password reset writes its timestamp to settings so a locked-out owner can sign in
      // straight away without restarting the server; failures after that timestamp still lock out.
      const [resetRow] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, OWNER_PASSWORD_RESET_KEY));
      const resetAt = (resetRow?.value as { at?: unknown } | undefined)?.at;
      const resetMs = typeof resetAt === "string" ? Date.parse(resetAt) : Number.NaN;
      if (Number.isFinite(resetMs) && resetMs > lastResetClearedAt) {
        lastResetClearedAt = resetMs;
        logins.clearBefore(resetMs);
        wait = logins.retryAfter(req.ip, body.username);
      }
    }
    if (wait > 0) {
      const minutes = Math.ceil(wait / 60_000);
      return reply
        .code(429)
        .header("retry-after", String(Math.ceil(wait / 1000)))
        .send({ error: "too_many_attempts", message: `Too many failed logins. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` });
    }
    const [owner] = await db.select().from(owners).where(eq(owners.username, body.username));
    if (!owner || !(await verifyPassword(body.password, owner.passwordHash))) {
      logins.failed(req.ip, body.username, !!owner);
      return reply.code(401).send({ error: "wrong_username_or_password", message: "That username and password don't match. Try again." });
    }
    logins.succeeded(req.ip, body.username);
    await startSession(req, reply, owner.id);
    return { username: owner.username };
  });

  // Phone Approve (BOS-243 rules 3, 4, 8): its own scope, parsers and error handler, kept in
  // routes/devices-notifications.ts.
  await phoneApproveRoutes(app, { notes, phoneApprove });

  app.post("/api/logout", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token)));
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  // ---------- Owner only ----------

  await app.register(async (owner) => {
    owner.addHook("preHandler", requireOwner);
    ownerTiming.register(owner);
    /** Blue/green at a glance: each colour's own /api/health over the compose network, or down when it doesn't answer. */
    owner.get("/api/bluegreen", async () => probeColours(colour(), build));
    /** The daily database backup (BOS-2176): when the newest automatic backup was saved, for Settings → Server. */
    owner.get("/api/daily-backup", async () => dailyBackup.status());

    owner.get("/api/me", async () => {
      const [o] = await db.select({ username: owners.username }).from(owners);
      return o;
    });

    // Account (BOS-2159): the owner changes their password and ends every other login. Only valid behind requireOwner.
    /** Ends every login of this owner except the one in this request's cookie; returns how many it ended. */
    async function endOtherSessions(req: FastifyRequest, ownerId: string) {
      const keep = hashToken(req.cookies[SESSION_COOKIE] ?? "");
      const gone = await db.delete(sessions).where(and(eq(sessions.ownerId, ownerId), ne(sessions.tokenHash, keep))).returning({ h: sessions.tokenHash });
      return gone.length;
    }
    owner.post("/api/account/password", async (req, reply) => {
      const body = z.object({ currentPassword: z.string().min(1).max(256), newPassword: Credentials.shape.password }).parse(req.body);
      const ownerId = await currentOwnerId(req);
      const [me] = ownerId ? await db.select().from(owners).where(eq(owners.id, ownerId)) : [];
      if (!me) return reply.code(401).send({ error: "not_signed_in" });
      // A guess at the current password is a login guess: same limiter as /api/login.
      const wait = logins.retryAfter(req.ip, me.username);
      if (wait > 0) {
        const minutes = Math.ceil(wait / 60_000);
        return reply.code(429).header("retry-after", String(Math.ceil(wait / 1000))).send({ error: "too_many_attempts", message: `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` });
      }
      if (!(await verifyPassword(body.currentPassword, me.passwordHash))) {
        logins.failed(req.ip, me.username);
        return reply.code(403).send({ error: "wrong_current_password", message: "The current password is not right." });
      }
      if (body.newPassword === body.currentPassword) return reply.code(400).send({ error: "same_password", message: "Choose a password different from the current one." });
      await db.update(owners).set({ passwordHash: await hashPassword(body.newPassword) }).where(eq(owners.id, me.id));
      logins.succeeded(req.ip, me.username);
      return { ok: true, signedOut: await endOtherSessions(req, me.id) };
    });
    owner.post("/api/account/sign-out-others", async (req, reply) => {
      const ownerId = await currentOwnerId(req);
      if (!ownerId) return reply.code(401).send({ error: "not_signed_in" });
      return { ok: true, signedOut: await endOtherSessions(req, ownerId) };
    });

    // Device profiles (BOS-641): the owner's browsers report their measured screens.
    deviceRoutes(owner, { deviceProfiles, currentOwnerId });

    // The owner's per-login preferences (BOS-2689, shared with BOS-2669): they follow the login.
    preferenceRoutes(owner, { ownerPreferences, currentOwnerId });

    // Companies: creating one always creates its CEO (R18).
    const CompanyInput = z.object({
      name: z.string().trim().min(1).max(80),
      mission: z.string().max(2000).optional(),
      // BOS-3864: the create-company flow asks for the purpose up front (it can be skipped), so it is stored here the
      // same way PATCH /api/companies stores a later pick.
      purpose: z.enum(PURPOSE_IDS).optional(),
      ceo: z.object({ name: z.string().trim().min(1).max(80).default("CEO"), agentKind: z.string().min(1).default("claude"), model: z.string().optional() }).default({ name: "CEO", agentKind: "claude" }),
    });

    owner.post("/api/companies", async (req, reply) => {
      const body = CompanyInput.parse(req.body);
      const purposePicked = body.purpose ? purposeWrite(body.purpose, await checkQueueSvc.train(), null) : null;
      const result = await db.transaction(async (tx) => {
        // BOS-3666: a new company starts with a run time limit, so its first runaway run has a stop. The owner can
        // change or clear it on the setup step or in Settings; existing companies keep whatever they had (null = none).
        const [company] = await tx.insert(companies).values({ name: body.name, mission: body.mission, ticketPrefix: defaultTicketPrefix(body.name), maxRunMinutes: DEFAULT_MAX_RUN_MINUTES, ...(body.purpose && purposePicked ? { purpose: body.purpose, purposeToggles: purposePicked.purposeToggles } : {}) }).returning();
        const fundingRows = await tx.select().from(fundingSources);
        // BOS-3586 review: only an account this company can use is linked, never another company's.
        const usable = await usableFundingSources(tx, company!.id, fundingRows);
        // BOS-4646/BOS-4794/BOS-4861: with only one funding source the CEO starts on it, but only if its program reads that account's login.
        const singleSourceId = singleSourceLink(usable, [], body.ceo.agentKind);
        const [ceo] = await tx
          .insert(agents)
          .values({ companyId: company!.id, name: body.ceo.name, role: "ceo", agentKind: body.ceo.agentKind, model: body.ceo.model, fundingSourceId: singleSourceId, instructions: CEO_TEMPLATE.instructions })
          .returning();
        // The wiki maintainer starts paused: the owner gives it a model and starts it (R73). It has no model (a blank
        // model is the harness's default), so link it now to a plan that can run it, when one is already connected
        // (BOS-3586 Criterion 4). Without one it stays unpaid until the owner connects a plan, which links it then.
        const wikiFunding = (await fittingSubscriptionForCompany(tx, company!.id, WIKI_MAINTAINER_HARNESS, "", fundingRows))?.id ?? null;
        await tx.insert(agents).values({ companyId: company!.id, name: "Wiki Maintainer", role: "worker", agentKind: WIKI_MAINTAINER_HARNESS, paused: true, duty: "wiki", fundingSourceId: wikiFunding });
        return { company: company!, ceo: ceo! };
      });
      // BOS-5087: a company made after this change starts with neither token step grandfathered.
      await setup.markCompanyNew(result.company.id);
      // BOS-3864: a purpose given on create leaves the same activity record as one picked later.
      if (purposePicked?.change) await record(db, { companyId: result.company.id, kind: "settings", ...purposePicked.change });
      // With the launcher, a new company's runner starts by itself (R55); a failure is the owner's to see.
      if (launch.enabled)
        void launch.start(result.company.id).catch((err) =>
          notes.notify({ companyId: result.company.id, agentId: null, level: "flag", title: `${result.company.name}'s runner didn't start`, body: (err as Error).message, link: "#/settings" }).catch(() => {}),
        );
      return reply.code(201).send(result);
    });

    // BOS-3869: delete a company. The typed name must match exactly; the page never offers the company the owner is in.
    owner.delete("/api/companies/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { name } = z.object({ name: z.string().max(200) }).parse(req.body ?? {});
      try {
        return await companyDelete.remove(id, name);
      } catch (err) {
        if (err instanceof CompanyDeleteError) return reply.code(err.status).send({ error: err.code, message: err.message });
        throw err;
      }
    });
    owner.get("/api/company-deletes", async () => ({ pending: await companyDelete.pending() }));

    owner.patch("/api/companies/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = z.object({ name: z.string().trim().min(1).max(80), mission: z.string().max(2000).nullable(), ownerApprovesEngagements: z.boolean(), goalCheckDays: z.number().int().min(1).max(365),
        // BOS-3256: a purpose stores the company's preset; the screen asks first and sends it only once the owner confirms.
        purpose: z.enum(PURPOSE_IDS),
        // Each toggle can be changed on its own and is kept as the owner left it.
        purposeToggles: z.object(Object.fromEntries(PURPOSE_TOGGLES.map((k) => [k, z.union([z.boolean(), z.array(z.string().max(80)).max(20)]).optional()]))).strict(), nudgesPerHour: z.number().int().min(1).max(1000), adviceTimeoutMinutes: z.number().int().min(5).max(1440), maxRunMinutes: z.number().int().min(1).max(10_080).nullable(), permissionJudge: z.enum(PERMISSION_JUDGE_MODES), autoTempCleanup: z.boolean(), fenceMode: z.enum(FENCE_MODES), diskCapGb: z.number().positive().max(100_000).nullable(), holdStartsMergesWaiting: z.number().int().min(1).max(1000).nullable(), holdStartsQuickChecksQueued: z.number().int().min(1).max(1000).nullable(), holdStartsOwnerWaiting: z.number().int().min(1).max(1000).nullable(), ticketPrefix: z.string().trim().toUpperCase().regex(TICKET_PREFIX, "1 to 10 letters or digits") }).partial().parse(req.body);
      const { diskCapGb, purpose, purposeToggles, ...rest } = b;
      const [before] = await db.select({ name: companies.name, paused: companies.paused, fenceMode: companies.fenceMode, permissionJudge: companies.permissionJudge, maxRunMinutes: companies.maxRunMinutes, purpose: companies.purpose, purposeToggles: companies.purposeToggles }).from(companies).where(eq(companies.id, id));
      if (!before) return reply.code(404).send({ error: "not_found" });
      const renaming = b.name !== undefined && before !== undefined && b.name !== before.name;
      // BOS-3256: a picked purpose fills the whole toggle list from the preset; sending toggles alone changes only those
      // keys. Picking a purpose clears anything the owner set before, which the screen has already shown them.
      // BOS-3864: the same helper stores and records a purpose given on create, with the real merge-train switch (BOS-3941).
      const purposePicked = purpose !== undefined ? purposeWrite(purpose, await checkQueueSvc.train(), before ?? null) : null;
      const purposePatch = purposePicked
        ? { purpose, purposeToggles: purposePicked.purposeToggles }
        : purposeToggles !== undefined
          ? { purposeToggles: mergeToggles(before?.purposeToggles ?? null, purposeToggles) }
          : {};
      // Enforce changes what an agent can do without asking (BOS-325): not selectable until BOS-323 has closed the git gap.
      if (b.fenceMode === "enforce" && !FENCE_ENFORCE_AVAILABLE) return reply.code(400).send({ error: "fence_enforce_locked", message: "Enforce isn't available yet: it waits for the fix that stops a fenced agent running programs outside the fence." });
      // A fence mode sent from Settings is the owner's choice (BOS-940, BOS-5083): pre-validate before cancelPending so a
      // refused request never cancels a pending delete, then apply atomically under lock below.
      const chosenAt = b.fenceMode ? new Date() : null;
      if (b.fenceMode) {
        const [r] = await db.select({ id: runnersTable.id, sandbox: runnersTable.sandbox }).from(runnersTable).where(eq(runnersTable.companyId, id));
        try {
          computeFenceModePatch(r?.sandbox ?? null, b.fenceMode, chosenAt!);
        } catch (err) {
          if (err instanceof SafetyChoiceError) return reply.code(err.status).send({ error: err.code, message: err.message });
          throw err;
        }
      }
      // The act level is built but locked off until its safety gate is recorded (BOS-339). The stored setting could only
      // be "act" from a future unlock, so refusing it here is the first of the two locks (the other reads any stored act as advise).
      if (b.permissionJudge === "act") {
        if (!actLevelAvailable()) return reply.code(400).send({ error: "The \"act\" level is not switched on yet: it waits for two weeks of watch data, a passed blind attack set and the adversarial reviews. Use advise for now." });
        // A company whose fence is on (watch or enforce) has fenced runs, so the rules judge may act alone. One with
        // the fence off is unfenced: act then needs the model second opinion switched on, so both judges must allow.
        const [c] = await db.select({ fenceMode: companies.fenceMode }).from(companies).where(eq(companies.id, id));
        const fenced = c?.fenceMode != null && c.fenceMode !== "off";
        if (!fenced) {
          const modelAllowed = await secondOpinion.enabled(id).catch(() => false);
          if (!modelAllowed) return reply.code(400).send({ error: "On a host without the fence, the \"act\" level needs the model second opinion switched on (so both judges must allow). Turn it on first, or use advise." });
        }
      }
      // BOS-3869: renaming a company cancels a delete that stopped halfway (the stored marker's name no longer matches, and a
      // resumed company must never be deleted later). A rename while the delete is actually running is refused. If the
      // delete paused the company, a rename restores it to unpaused unless it was paused before. Done after every
      // validation above, so a request that is refused with 400 has not cancelled the delete.
      let restoreUnpaused = false;
      let runnerMayBeRemoved = false;
      if (renaming) {
        try {
          const cancelled = await companyDelete.cancelPending(id, async (wasPaused) => {
            if (wasPaused === false) await db.update(companies).set({ paused: false }).where(eq(companies.id, id));
          });
          if (cancelled.cleared && cancelled.wasPaused === false) restoreUnpaused = true;
          runnerMayBeRemoved = cancelled.cleared && cancelled.runnerMayBeRemoved;
        } catch (err) {
          if (err instanceof CompanyDeleteError) return reply.code(err.status).send({ error: err.code, message: err.message });
          throw err;
        }
      }
      const basePatch = { ...rest, ...purposePatch, ...(restoreUnpaused ? { paused: false } : {}), ...(diskCapGb !== undefined ? { diskCapBytes: diskCapGb === null ? null : Math.round(diskCapGb * 1024 ** 3) } : {}) };
      let c: typeof companies.$inferSelect | undefined;
      if (chosenAt && b.fenceMode) {
        try {
          c = (await updateCompanyWithFenceMode(db, id, basePatch, b.fenceMode, chosenAt)) ?? undefined;
        } catch (err) {
          if (err instanceof SafetyChoiceError) return reply.code(err.status).send({ error: err.code, message: err.message });
          throw err;
        }
      } else {
        [c] = await db.update(companies).set(basePatch).where(eq(companies.id, id)).returning();
      }
      if (!c) return reply.code(404).send({ error: "not_found" });
      // A delete that had reached the launcher purge may have removed the runner: start it again so the renamed company works.
      if (runnerMayBeRemoved && launch.enabled) {
        try {
          await launch.start(id);
        } catch (err) {
          await notes
            .notify({
              companyId: id,
              agentId: null,
              level: "flag",
              title: `${c.name}'s runner didn't start`,
              body: `${(err as Error).message} Its delete was cancelled, but the runner wasn't started again. Start it from Settings → Server and runner → Start runner.`,
              link: "#/settings",
            })
            .catch(() => undefined);
        }
      }
      // Picking or changing the purpose fills the toggles, so record the purpose and what it turned on or off.
      if (purposePicked?.change) await record(db, { companyId: id, kind: "settings", ...purposePicked.change });
      // BOS-3264: a company that has just picked its purpose gets the starter regular jobs of the roles it already has.
      if (purpose !== undefined && !before?.purpose) await starterJobs.ensure(id).catch((e) => app.log.warn(`Starter regular jobs for ${id}: ${e instanceof Error ? e.message : String(e)}`));
      if (purposeToggles !== undefined && purpose === undefined) await record(db, { companyId: id, kind: "settings", summary: `Owner changed purpose toggles: ${Object.keys(purposeToggles).join(", ")}`, detail: { purposeToggles } });
      // The disk cap is the owner's own setting (BOS-274): keep a record of who changed it and to what.
      if (diskCapGb !== undefined) {
        const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
        await record(db, { companyId: id, kind: "settings", summary: diskCapGb === null ? "Owner reset the workspace disk cap to the server default (20 GB)" : `Owner set the workspace disk cap to ${gb(Math.round(diskCapGb * 1024 ** 3))}`, detail: { diskCapGb } });
      }
      // The start hold's limits (BOS-1489) change what starts, so keep a record of who set them and to what.
      for (const [key, label, offLabel] of [["holdStartsMergesWaiting", "merges waiting", "merges waiting"], ["holdStartsQuickChecksQueued", "quick checks queued", "quick checks queued"], ["holdStartsOwnerWaiting", "cards need you", "cards that need you"]] as const)
        if (b[key] !== undefined) await record(db, { companyId: id, kind: "settings", summary: b[key] === null ? `Owner turned off holding new starts on ${offLabel}` : `Owner set new starts to be held while ${b[key]} or more ${label}`, detail: { [key]: b[key] } });
      // The agent fence, permission-card advice and the run time limit change what agents may do (BOS-2063): record each one the request changed.
      const FENCE_WORDS = { off: "Off", watch: "Watch", enforce: "Enforce" } as const;
      const JUDGE_WORDS = { off: "Off", watch: "Watch", advise: "Advise", act: "Act" } as const;
      if (b.fenceMode !== undefined && b.fenceMode !== before?.fenceMode) await record(db, { companyId: id, kind: "settings", summary: `Owner set the agent fence to ${FENCE_WORDS[b.fenceMode]}`, detail: { fenceMode: b.fenceMode } });
      if (b.permissionJudge !== undefined && b.permissionJudge !== before?.permissionJudge) await record(db, { companyId: id, kind: "settings", summary: `Owner set permission-card advice to ${JUDGE_WORDS[b.permissionJudge]}`, detail: { permissionJudge: b.permissionJudge } });
      if (b.maxRunMinutes !== undefined && b.maxRunMinutes !== before?.maxRunMinutes) await record(db, { companyId: id, kind: "settings", summary: b.maxRunMinutes === null ? "Owner removed the run time limit" : `Owner set runs to end after ${b.maxRunMinutes} minutes`, detail: { maxRunMinutes: b.maxRunMinutes } });
      return c;
    });

    owner.get("/api/companies", async () => {
      const rows = await db.select().from(companies).orderBy(companies.name);
      // Retired agents (R62) only show on the Agents page, so they can't be given new work. Each company's
      // current agents come from the one shared list (BOS-4237), so every screen reads the same set.
      const teams = await Promise.all(rows.map((c) => currentAgents(db, c.id)));
      const allProjects = await db.select({ id: projects.id, companyId: projects.companyId, name: projects.name, starred: projects.starred }).from(projects).where(isNull(projects.archivedAt)).orderBy(projects.name);
      // BOS-3941: the merge train is one server-wide switch; the Purpose page shows it as the real state of that toggle.
      const mergeTrainOn = await checkQueueSvc.train().catch(() => null);
      return rows.map((c, i) => ({ ...c, mergeTrainOn, agents: teams[i]!, projects: allProjects.filter((p) => p.companyId === c.id) }));
    });

    // What each risk tier means (R61) is served from routes/settings-limits.ts, registered below with the limits.
    // Review routing, standing rules, permission rules and grants: routes/policy.ts, registered below.
    // This binding is shared with routes/projects.ts, which checks a project's own policy against its company's.
    const checkPolicy = (companyId: string, body: unknown) => checkPolicyIn(db, companyId, body);
    // A project's own review policy: routes/projects.ts, registered with the project routes below.

    // Secrets: values go in, never come out over the API.
    const EndsOn = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Give the end date as YYYY-MM-DD").refine((d) => parseEndsOn(d) !== null, "That isn't a real day");
    const SecretInput = z.object({
      name: z.string().trim().min(1).max(80),
      kind: z.enum(SECRET_KINDS),
      value: z.string().min(1).max(20_000),
      /** The day the token stops working, YYYY-MM-DD (BOS-2825); optional, and only for a token kind. */
      endsOn: EndsOn.nullish(),
      acceptUnusualFormat: z.boolean().optional(),
      verify: z.boolean().optional(),
    });

    owner.get("/api/secrets", async () => secretsSvc.list());

    owner.post("/api/secrets", async (req, reply) => {
      const result = await secretsSvc.create(SecretInput.parse(req.body));
      return reply.code(201).send(result);
    });

    // Checks a value without saving it, for the Check button (R58).
    owner.post("/api/secrets/check", async (req) => {
      const { kind, value } = SecretInput.pick({ kind: true, value: true }).parse(req.body);
      return secretsSvc.check(kind, value);
    });

    owner.post("/api/secrets/:id/check", async (req, reply) => {
      const result = await secretsSvc.checkStored(IdParam.parse(req.params).id);
      return result ?? reply.code(404).send({ error: "not_found" });
    });

    owner.put("/api/secrets/:id/value", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const body = SecretInput.pick({ value: true, acceptUnusualFormat: true, verify: true, endsOn: true }).parse(req.body);
      const result = await secretsSvc.rotate(id, body.value, body);
      // A plan's own login may be given to no company, so no grant change says it was replaced (BOS-4727).
      await linkSameLogin();
      return result ?? reply.code(404).send({ error: "not_found" });
    });

    // Changes only a stored secret's end date, leaving its value alone (BOS-4012): the owner can clear it for a token
    // that never expires, or add one they left off. endsOn is required and may be null (clear it, stored as null),
    // which is what unticking the form's "This secret expires" box sends; an empty body is refused, not read as null.
    owner.patch("/api/secrets/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { endsOn } = z.object({ endsOn: EndsOn.nullable() }).parse(req.body);
      const result = await secretsSvc.setEndsOn(id, endsOn);
      return result ?? reply.code(404).send({ error: "not_found" });
    });

    owner.delete("/api/secrets/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const removed = await secretsSvc.remove(id);
      await linkSameLogin();
      return removed ? reply.code(204).send() : reply.code(404).send({ error: "not_found" });
    });

    const GrantInput = z.object({
      companyId: Uuid,
      envName: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "Use an environment variable name like CLAUDE_CODE_OAUTH_TOKEN"),
      /** Only runs carrying out an approved deploy to this target get the secret. */
      deployTargetId: Uuid.optional(),
      /** BOS-4444: who gets it, said by the owner's screen: the named agents (at least one) or `everyAgent: true`, never both. Left out, every agent (older callers). */
      agentIds: z.array(Uuid).max(200).optional(),
      everyAgent: z.boolean().optional(),
    });

    owner.post("/api/secrets/:id/grants", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const body = GrantInput.parse(req.body);
      // A choice that says nothing ("only these agents", none named) or two at once is refused, never read as "every agent".
      if (body.agentIds?.length ? body.everyAgent : !body.everyAgent && (body.everyAgent === false || !!body.agentIds)) {
        return reply.code(422).send({ error: "choose_agents", message: "Name at least one agent, or choose every agent." });
      }
      try {
        const grant = await secretsSvc.grant(id, body.companyId, body.envName, body.deployTargetId, body.everyAgent ? undefined : body.agentIds);
        void modelProbe.onGrant(body.companyId, body.envName).catch((err) => app.log.warn({ err }, "model probe failed"));
        return reply.code(201).send(grant);
      } catch (err) {
        if ((err as Error).message.startsWith("That deploy target")) return reply.code(422).send({ error: "invalid_target", message: (err as Error).message });
        if ((err as Error).message.startsWith("Every agent must belong")) return reply.code(400).send({ error: "invalid_agents", message: (err as Error).message });
        throw err;
      }
    });

    owner.get("/api/secrets/:id/grants", async (req) => secretsSvc.grantsForSecret(IdParam.parse(req.params).id));
    owner.get("/api/secrets/:id/access-log", async (req) => {
      const { id } = IdParam.parse(req.params);
      const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query);
      return secretsSvc.accessLog(id, limit);
    });

    // Notifications (R44): the feed.
    notificationRoutes(owner, { notes });
    // The run and WIP limits and the check-queue and merged-result settings: routes/settings-limits.ts, on this owner scope.
    // Private details the merge-line scan blocks (BOS-979). The list is write-only: reading it back gives a count per kind.
    owner.get("/api/private-details", async () => privateDetails.summary());
    owner.put("/api/private-details", async (req, reply) => {
      const { text } = z.object({ text: z.string().max(60_000) }).parse(req.body);
      try {
        return await privateDetails.save(text);
      } catch (err) {
        if (err instanceof PrivateDetailsRejected) return reply.code(400).send({ error: err.message });
        throw err;
      }
    });
    settingsLimitsRoutes(owner, { db, scheduler, checkQueueSvc, launch, maintenance, checks, review, runners, mainCi, checkWorkers: checkWorkersSvc, dockerDf: () => hostFacts.dockerDf(), containers: () => hostFacts.containers(), containersStatus: () => hostFacts.containersStatus(), imageInstall: () => process.env.BOSSMAN_IMAGE_INSTALL === "1", backupsReport: () => hostFacts.backupsReport(), githubWrites, now: opts.now, screenSpeed: () => ownerTiming.summary().lastDay });

    // BOS-419: Settings → This host. The facts the host reported (with source and any conflict) and the ones only the owner can give.
    owner.get("/api/host-facts", async () => {
      // BOS-2674: what Boss Man knows that decides whether a warning matters: how many runners are connected and how many runs are going.
      const rows = await db.select({ id: runnersTable.id }).from(runnersTable);
      const [live] = await db.select({ n: count() }).from(runsTable).where(and(isNull(runsTable.endedAt), sql`${runsTable.purpose} is distinct from 'chat'`));
      const impact = { runnersTotal: rows.length, runnersConnected: rows.filter((r) => runners.isConnected(r.id)).length, runsGoing: live?.n ?? 0 };
      return { ...(await hostFacts.sync()), ownerFacts: [...OWNER_FACTS], deployerScript: await selfDeploy.deployerScript().catch(() => ({ state: "none" as const })), reportAge: await hostFacts.reportAge().catch(() => null), impact, handling: await hostWarnings.handling().catch(() => ({})) };
    });
    // BOS-770: Settings → Server and runner. The .env network-guard allow entries and which ones Boss Man already covers. Read only.
    owner.get("/api/netguard-allow", async () => ({ report: await netguardAllow().catch(() => null) }));
    owner.put("/api/host-facts", async (req, reply) => {
      const body = z.object({ key: z.string(), value: z.string() }).parse(req.body);
      try {
        return { ...(await hostFacts.confirm(body.key, body.value)), ownerFacts: [...OWNER_FACTS] };
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : "Couldn't save that fact." });
      }
    });
    // Notification settings (R44, BOS-243): what is on, the ntfy server and topic, and a test push.
    const onNtfySaved = (route: { url: string; topic: string; token: string | null } | null) => releaseWatch.syncAlertRoute(route);
    notificationSettingsRoutes(owner, { notes, phoneApprove, secretsSvc, hostFacts, onNtfySaved, phoneLogin: phoneLoginService({ dir: opts.deployerDir, fact: (k) => hostFacts.value(k), now: () => (opts.now ? opts.now().getTime() : Date.now()), saveSetup: ntfySetupSaver({ notes, secretsSvc, onNtfySaved }) }) });
    // BOS-2199: the Notifications page, "Other places to send alerts".
    alertDestinationRoutes(owner, { db, secretsSvc, webhooks, notes });
    // BOS-1387: Settings → Outgoing email.
    emailSettingsRoutes(owner, { mailer, secretsSvc });
    weeklySummaryRoutes(owner, { weekly: weeklySummary, mailer });
    // BOS-1582: Settings → Tools → Penpot, one form for the four Penpot secrets.
    penpotRoutes(owner, { db, secretsSvc });
    netguardExtrasRoutes(owner, { db, launch, lookup: opts.lookup });

    /** Issues the company's runner token. It is shown once; issuing again replaces it. */
    owner.post("/api/companies/:id/runner", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      return reply.code(201).send(await runners.register(id));
    });

    /** Whether the company's runner is registered and connected, and what it last reported. */
    owner.get("/api/companies/:id/runner", async (req) => {
      const { id } = IdParam.parse(req.params);
      const [r] = await db.select().from(runnersTable).where(eq(runnersTable.companyId, id));
      const launcher = await launch.status(id);
      // BOS-1498: what this company's runner is given and why, for the wizard's runner step. BOS-5070: one short message.
      const memory = launcher ? wizardMemoryLine(await launch.checks(), launcher.slug) : null;
      if (!r) return { registered: false, launcher, memoryLine: memory };
      const report = await runnerReport.companyPanel(id);
      // One entry per safety feature for Settings' cards (DR-049 point 1): proven, or the owner chose to run without it on this platform.
      // Before the runner's first report nothing is known to be broken, so there is nothing to choose.
      const [co] = await db.select().from(companies).where(eq(companies.id, id));
      const safety = co && r.sandbox ? { ...featureStates(co, r.sandbox), chatgpt: hasChatgptLogin(r.chatgptSignin) } : null;
      const connection = await connectionSummary(db, r.id);
      // BOS-5077 (review): a runner image older than the pack watcher keeps saying Claude Code is missing after a successful
      // install until it restarts; Settings must keep saying to press Restart below rather than dropping the line.
      const packRestartNeeded = launch.enabled && claudePackMissing(r.harnessVersions) && launcher?.container?.packInstalled === true && !launcher.container.packFault && !launcher.container.packInstalling && !runners.can(r.id, CLAUDE_PACK_WATCH_FEATURE);
      return { registered: true, runnerId: r.id, connected: runners.isConnected(r.id), connection, lastSeenAt: r.lastSeenAt, imageVersion: r.imageVersion, diskUsedBytes: r.diskUsedBytes, diskCheckedAt: r.diskCheckedAt, addons: r.addons, sandbox: r.sandbox, sandboxCheckedAt: r.sandboxCheckedAt, safety, launcher, report, memoryLine: memory, ...(packRestartNeeded ? { packRestartNeeded: true } : {}) };
    });

    // Settings → Server and runner: the two buttons on a safety-feature card (DR-049 point 1, BOS-5083). "run" is "Run agents without ...";
    // false is "Keep agents stopped". The choice is pinned to this runner's machine under lock.
    owner.post("/api/companies/:id/safety-choice", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = z.object({ feature: z.enum(["guard", "fence"]), run: z.boolean() }).parse(req.body);
      const [r] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, id));
      if (!r) return reply.code(404).send({ error: "no_runner", message: "No runner is connected, so this can't be saved yet. Try again once the runner is back." });
      const at = new Date();
      try {
        const res = b.feature === "guard" ? await chooseGuard(db, id, b.run, at) : await chooseFence(db, id, b.run, at);
        return { ok: true, alreadyWorking: res.alreadyWorking };
      } catch (err) {
        if (err instanceof SafetyChoiceError) return reply.code(err.status).send({ error: err.code, message: err.message });
        throw err;
      }
    });

    // The runner's container through the launcher (R55): start or reconnect (a new token), restart, stop.
    const launchErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof LauncherError) return reply.code(err.status).send({ error: "launcher", message: err.message });
      throw err;
    };
    owner.post("/api/companies/:id/runner/launch", async (req, reply) => launch.start(IdParam.parse(req.params).id).catch(launchErrors(reply)));
    // BOS-5077: "Try again" for a failed Claude Code install; runs the installer beside the runner, never recreates it.
    owner.post("/api/companies/:id/runner/pack/retry", async (req, reply) => {
      const id = IdParam.parse(req.params).id;
      let r: Awaited<ReturnType<typeof launch.retryPack>>;
      try {
        r = await launch.retryPack(id);
      } catch (err) {
        return launchErrors(reply)(err);
      }
      if (!r.ok || r.installing) return r;
      // BOS-5077 (review): an older runner image doesn't re-read the pack while running, so say a restart is needed.
      const [row] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, id));
      if (row && !runners.can(row.id, CLAUDE_PACK_WATCH_FEATURE)) return { ...r, restartNeeded: true as const };
      return r;
    });
    owner.post("/api/companies/:id/runner/restart", async (req, reply) => launch.restart(IdParam.parse(req.params).id).catch(launchErrors(reply)));
    owner.delete("/api/companies/:id/runner/launch", async (req, reply) => launch.stop(IdParam.parse(req.params).id).catch(launchErrors(reply)));

    owner.get("/api/companies/:id/grants", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      if (!(await companyExists(db, id))) return reply.code(404).send({ error: "not_found" });
      return secretsSvc.grantsForCompany(id);
    });

    // Extra MCP servers (tool servers). A token is only ever named here (secretEnv); the runner looks it up from the run's granted secrets.
    const McpServerFields = z.object({
      name: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9-]{0,31}$/, "Use lower-case letters, digits and hyphens, starting with a letter (32 characters at most).").refine((n) => n !== "bossman", "That name is Boss Man's own."),
      url: z.string().max(500).refine((u) => { try { return ["http:", "https:"].includes(new URL(u).protocol); } catch { return false; } }, "Use an http:// or https:// address."),
      transport: z.enum(["http", "sse"]),
      // The git login is the daemon's alone: as a tool server's secret it would reach the agent's harness as a header (BOS-373).
      secretEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "Use an environment variable name like SCRAPLING_MCP_TOKEN.").refine((n) => !isDaemonOnlySecret(n), DAEMON_ONLY_SECRET_REFUSAL).nullable().default(null),
      headerName: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/, "Not a valid header name.").default("Authorization"),
      headerValue: z.string().max(200).default("Bearer {secret}"),
    });
    const SECRET_IN_HEADER = { path: ["headerValue"], message: "The header value must contain {secret}." };
    const McpServerInput = McpServerFields.refine((v) => !v.secretEnv || v.headerValue.includes("{secret}"), SECRET_IN_HEADER);
    // Change an existing server: the same field rules, every field optional, the name fixed (agents' tool names come from it).
    const McpServerPatch = McpServerFields.omit({ name: true }).partial().strict();

    owner.get("/api/companies/:id/mcp-servers", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      if (!(await companyExists(db, id))) return reply.code(404).send({ error: "not_found" });
      // Says whether each server's token secret is granted, since a mistyped name silently leaves the server out of every run.
      const granted = new Set((await db.select({ env: secretGrants.envName }).from(secretGrants).where(eq(secretGrants.companyId, id))).map((g) => g.env));
      return (await db.select().from(mcpServers).where(eq(mcpServers.companyId, id)).orderBy(mcpServers.name)).map((m) => ({ ...m, secretGranted: !m.secretEnv || granted.has(m.secretEnv), secretRefused: !!m.secretEnv && isDaemonOnlySecret(m.secretEnv) }));
    });
    owner.post("/api/companies/:id/mcp-servers", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = McpServerInput.parse(req.body);
      const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, id));
      if (!c) return reply.code(404).send({ error: "not_found" });
      // The owner typed this one in, so a private host (or a LAN name) is meant; a public name they add is not trusted,
      // since it could be re-pointed at a private address later (BOS-708).
      const allowPrivate = await allowsPrivate(b.url);
      const [row] = await db.insert(mcpServers).values({ ...b, companyId: id, allowPrivate }).onConflictDoNothing().returning();
      if (row) void launch.syncAllow(id);
      // Name and address only: no header, secret name or value, and no login or query part of the address.
      if (row) await record(db, { companyId: id, kind: "settings", summary: `Owner added tool server ${row.name} (${plainUrl(row.url)})` });
      return row ? reply.code(201).send(row) : reply.code(409).send({ error: "name_taken", message: "This company already has a tool server with that name." });
    });
    owner.patch("/api/mcp-servers/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const parsed = McpServerPatch.parse(req.body);
      // Fields left out stay as they are: the add form's defaults (null secret, Authorization header) must not apply here.
      const sent = new Set(Object.keys((req.body ?? {}) as object));
      const patch = Object.fromEntries(Object.entries(parsed).filter(([k, v]) => sent.has(k) && v !== undefined)) as typeof parsed;
      const [cur] = await db.select().from(mcpServers).where(eq(mcpServers.id, id));
      if (!cur) return reply.code(404).send({ error: "not_found" });
      // The result must pass the add rules whole (including {secret} in the header value).
      McpServerInput.parse({ name: cur.name, url: cur.url, transport: cur.transport, secretEnv: cur.secretEnv, headerName: cur.headerName, headerValue: cur.headerValue, ...patch });
      const set: Partial<typeof mcpServers.$inferInsert> = { ...patch };
      // A new address is judged as on add; an unchanged one keeps its trust.
      if (patch.url !== undefined && patch.url !== cur.url) set.allowPrivate = await allowsPrivate(patch.url);
      let row = cur;
      if (Object.keys(set).length > 0) row = (await db.update(mcpServers).set(set).where(eq(mcpServers.id, id)).returning())[0] ?? cur;
      if (Object.keys(set).length === 0) return cur;
      void launch.syncAllow(cur.companyId);
      // Name and address only: no header, secret name or value, and no login or query part of the address.
      await record(db, { companyId: cur.companyId, kind: "settings", summary: `Owner changed tool server ${row.name} (${plainUrl(row.url)})` });
      return row;
    });
    owner.delete("/api/mcp-servers/:id", async (req, reply) => {
      const [row] = await db.delete(mcpServers).where(eq(mcpServers.id, IdParam.parse(req.params).id)).returning({ id: mcpServers.id, companyId: mcpServers.companyId, name: mcpServers.name });
      if (row) void launch.syncAllow(row.companyId);
      if (row) await record(db, { companyId: row.companyId, kind: "settings", summary: `Owner removed tool server ${row.name}` });
      return row ? reply.code(204).send() : reply.code(404).send({ error: "not_found" });
    });

    // Funding sources, cost and quota (R27–R29).
    const FundingFields = z.object({
      name: z.string().trim().min(1).max(80),
      kind: z.enum(FUNDING_KINDS),
      provider: z.enum(FUNDING_PROVIDERS),
      monthlyGrantUsd: z.number().nonnegative().optional(),
      cycleAnchor: z.coerce.date().optional(),
      /** The key attached to this source (an Ollama source reads its balance with it); null clears it. */
      secretId: Uuid.nullable().optional(),
      /** Place in the owner's ordered list of Claude accounts (1 = first); null takes it out (BOS-383). */
      fallbackRank: z.number().int().min(1).max(10).nullable().optional(),
      /** Hold routine work at this share of a subscription window (BOS-227). */
      quotaHoldAt: z.number().min(0.8).max(1).optional(),
      /** Whether extra usage may be spent: pause (default), urgent only, or all work. */
      quotaOverage: z.enum(["pause", "urgent", "all"]).optional(),
      /** Adapter window names that never trigger the hold. */
      quotaDisabledWindows: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    });
    const FundingInput = FundingFields.superRefine((v, ctx) => {
      const problem = fundingComboError(v.kind, v.provider);
      if (problem) ctx.addIssue({ code: "custom", path: ["provider"], message: problem });
    });

    /** A ranked Claude account must be an Anthropic subscription, and its login a Claude setup-token secret (BOS-383). */
    const rankProblem = async (kind: string, provider: string, rank: number | null | undefined, secretId: string | null | undefined) => {
      if (rank == null) return null;
      if (kind !== "subscription" || provider !== "anthropic") return "Only a Claude subscription can be put in the list of accounts.";
      if (!secretId) return rank > 1 ? "Every account after the first needs its own Claude setup-token as its login." : null;
      const [s] = await db.select({ kind: secretsTable.kind }).from(secretsTable).where(eq(secretsTable.id, secretId));
      return s?.kind === "claude_oauth_token" ? null : "Pick a Claude setup-token secret as this account's login.";
    };

    const googleTaken = (name: string) => `There's already a Google subscription (${name}). Google's terms allow one person's subscription, so Boss Man keeps one.`;

    owner.post("/api/funding-sources", async (req, reply) => {
      const b = FundingInput.parse(req.body);
      const bad = await rankProblem(b.kind, b.provider, b.fallbackRank, b.secretId);
      if (bad) return reply.code(400).send({ error: "invalid_request", message: bad });
      // BOS-3379: one person's Google subscription (Antigravity terms 6(c): no sharing or pooling), so one Google source.
      if (b.provider === "google" && b.quotaOverage && b.quotaOverage !== "pause") return reply.code(400).send({ error: "invalid_request", message: GOOGLE_NO_CREDITS });
      const input = {
        name: b.name,
        kind: b.kind,
        provider: b.provider,
        monthlyGrantMicros: b.monthlyGrantUsd != null ? usdToMicros(b.monthlyGrantUsd) : null,
        cycleAnchor: b.cycleAnchor ?? null,
        secretId: b.secretId ?? null,
        fallbackRank: b.fallbackRank ?? null,
        quotaHoldAt: b.quotaHoldAt ?? 0.95,
        // A Synthetic plan carries on past its weekly allowance by default (BOS-3424): it's tracked by credits %, not dollars.
        quotaOverage: b.quotaOverage ?? defaultQuotaOverage(b.kind, b.provider) ?? "pause",
        quotaDisabledWindows: b.quotaDisabledWindows ?? [],
      };
      if (b.provider !== "google") {
        const row = await funding.create(input);
        // BOS-3586: a plan connected after a company exists links its unpaid default-model agents (the built-in Wiki
        // Maintainer) straight away, without waiting for a restart. Only a subscription is linked; a key never is.
        if (row.kind === "subscription") await linkUnpaidDefaultAgents(db, undefined, (m) => app.log.info(m));
        await linkSameLogin();
        return reply.code(201).send(row);
      }
      // Two saves at once: saveGoogle re-checks under one lock, so the second is refused here, not saved.
      const saved = await funding.saveGoogle({ create: input });
      if ("other" in saved) return reply.code(409).send({ error: "already_exists", message: googleTaken(saved.other) });
      if (saved.row.kind === "subscription") await linkUnpaidDefaultAgents(db, undefined, (m) => app.log.info(m));
      return reply.code(201).send(saved.row);
    });

    // BOS-3485: the model forms' "no price" warning stays quiet for a price already read.
    const withPricedModels = async <T,>(rows: T[]) => {
      const pricedModels = await pricedModelKeys(db);
      return pricedModels.length ? rows.map((s) => ({ ...s, pricedModels })) : rows;
    };
    owner.get("/api/funding-sources", async () => withPricedModels(await funding.list()));
    // BOS-3586 review: the funding sources a company can actually use, for the Agents page's Paid from forms.
    // BOS-4861: each also carries the login env names the account really gives this company.
    owner.get("/api/companies/:id/funding-sources", async (req) => withPricedModels(await companyFundingSources(db, IdParam.parse(req.params).id, await funding.list())));

    /**
     * BOS-3609: a read-only view of the run-source repair, so the owner and Data & Analytics can read which runs were
     * booked to a source that can't serve their model and where they went. Once the repair has run, it answers with the
     * report kept on the guard row (the runs it moved, the ones it left, and before/after counts per source). Before
     * that (or on an install where it has not started yet) it answers with the same list computed live, as a preview,
     * with the current counts; nothing is written.
     */
    owner.get("/api/run-source-repair", async () => {
      const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUN_SOURCE_REPAIR_DONE));
      if (done) return { applied: true, ...(done.value as Record<string, unknown>) };
      const { rows, stranded } = await findMisBookedRuns(db);
      return { applied: false, preview: true, moved: rows.length, stranded: stranded.length, runs: rows, left: stranded, before: await sourceCounts(db) };
    });

    // Cost events keep their amounts, but readers use the source's current kind, so a kind change also recounts past spend.
    owner.patch("/api/funding-sources/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = FundingFields.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change.").parse(req.body);
      const [cur] = await db.select().from(fundingSources).where(eq(fundingSources.id, id));
      if (!cur) return reply.code(404).send({ error: "not_found" });
      const [clash] = b.name && b.name !== cur.name ? await db.select({ id: fundingSources.id }).from(fundingSources).where(eq(fundingSources.name, b.name)) : [];
      if (clash) return reply.code(409).send({ error: "already_exists", message: `There's already a funding source called ${b.name}.` });
      const problem = fundingComboError(b.kind ?? cur.kind, b.provider ?? cur.provider);
      if (problem) return reply.code(400).send({ error: "invalid_request", message: problem });
      const signedIn = (b.kind ?? cur.kind) !== cur.kind || (b.provider ?? cur.provider) !== cur.provider ? await chatgpt.inUse(id) : null;
      if (signedIn) return reply.code(409).send({ error: "chatgpt_signin", message: signedIn });
      // BOS-4260: a key attached for one provider belongs to that provider, so a provider change without a new key
      // clears it instead of sending the old provider's key to the new one.
      const providerChanged = b.provider !== undefined && b.provider !== cur.provider;
      const secretId = b.secretId !== undefined ? b.secretId : providerChanged ? null : undefined;
      const badRank = await rankProblem(
        b.kind ?? cur.kind,
        b.provider ?? cur.provider,
        b.fallbackRank === undefined ? cur.fallbackRank : b.fallbackRank,
        secretId === undefined ? cur.secretId : secretId,
      );
      if (badRank) return reply.code(400).send({ error: "invalid_request", message: badRank });
      // BOS-3379: one Google source, and it never runs past its allowance (no Google AI credits), whatever the edit.
      const google = (b.provider ?? cur.provider) === "google";
      if (google && b.quotaOverage && b.quotaOverage !== "pause") return reply.code(400).send({ error: "invalid_request", message: GOOGLE_NO_CREDITS });
      const patch = {
        name: b.name,
        kind: b.kind,
        provider: b.provider,
        monthlyGrantMicros: b.monthlyGrantUsd != null ? usdToMicros(b.monthlyGrantUsd) : undefined,
        cycleAnchor: b.cycleAnchor,
        secretId,
        fallbackRank: b.fallbackRank,
        quotaHoldAt: b.quotaHoldAt,
        quotaOverage: google ? ("pause" as const) : b.quotaOverage,
        quotaDisabledWindows: b.quotaDisabledWindows,
      };
      // An edit that makes a source Google re-checks under the one-Google lock, like a create.
      let row;
      if (google && cur.provider !== "google") {
        const saved = await funding.saveGoogle({ id, patch });
        if ("other" in saved) return reply.code(409).send({ error: "already_exists", message: googleTaken(saved.other) });
        row = saved.row;
      } else row = await funding.update(id, patch);
      models.forget(id);
      await linkSameLogin();
      return row;
    });

    owner.delete("/api/funding-sources/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const [before] = await db.select({ provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, id));
      const chatgptRunners = await chatgpt.signedInFor(id);
      const r = await funding.remove(id);
      if (!r) return reply.code(404).send({ error: "not_found" });
      if (r === "has_history") return reply.code(409).send({ error: "has_history", message: "This source has recorded spend or quota readings, and deleting it would erase them. Edit it instead, or move its agents to another source." });
      models.forget(id);
      // BOS-3379 (Freddy's round 3 note): with the Google source gone the card and its Sign out button are gone too, so
      // the owner's Google sign-in would stay on the runners with no way to remove it. Deleting the source signs agy out
      // on every connected runner that can run it, through agy's own sign-out; a runner that can't be reached is named.
      if (before?.provider === "google") {
        const rows = await db.select({ id: runnersTable.id }).from(runnersTable);
        const able = rows.filter((row) => runners.isConnected(row.id) && runners.can(row.id, ANTIGRAVITY_FEATURE));
        const results = await Promise.allSettled(able.map((row) => runners.request<{ signedIn: boolean | "unknown" }>(row.id, (requestId) => ({ type: "antigravity.signout", requestId }), 60_000)));
        const signedOut = results.filter((x) => x.status === "fulfilled" && x.value.signedIn === false).length;
        const notSignedOut = results.length - signedOut;
        // A connected runner too old for agy never had a sign-in; one that is offline might.
        const offline = rows.filter((row) => !runners.isConnected(row.id)).length;
        return {
          ...r,
          googleSignOut: {
            signedOut,
            notSignedOut: notSignedOut + offline,
            ...(notSignedOut + offline > 0
              ? { message: "Google's sign-in may still be on a runner that was offline or did not answer. To remove it, add the Google subscription again once that runner is connected and press Sign out on its card." }
              : {}),
          },
        };
      }
      return chatgptRunners.length ? { ...r, chatgptSignOut: await chatgpt.signOutAll(chatgptRunners) } : r;
    });

    owner.get("/api/funding-sources/:id/status", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      // Days follow the server's own zone (TZ), the same on every screen; the page says which (BOS-3385). `tz` is an override for tests and scripts only.
      const { tz } = z.object({ tz: z.string().max(64).optional() }).parse(req.query);
      const status = await funding.status(id, new Date(), timeZoneOr(tz, OWNER_TZ));
      if (!status) return reply.code(404).send({ error: "not_found" });
      // BOS-3485: the prices Boss Man read from this provider's own list, each with where and when ("Prices used"). Left out when there are none.
      const prices = await modelPrices.view(status.source.provider);
      return prices.prices.length ? { ...status, prices } : status;
    });

    // BOS-3536: what each kind of work outside tickets cost, per funding source, over the last `days` days (at most 14, as runs history).
    owner.get("/api/companies/:id/work-kinds", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { days } = z.object({ days: z.coerce.number().int().min(1).max(14).default(14) }).parse(req.query);
      if (!(await companyExists(db, id))) return reply.code(404).send({ error: "not_found" });
      const to = new Date();
      return workKindSpendFor(db, id, new Date(to.getTime() - days * 86_400_000), to);
    });

    /**
     * BOS-3379: signing in to Google's agy on a company's runner. Start asks the runner to start agy's own sign-in and
     * answers with Google's link; Code passes the owner's one-time code straight to that waiting agy and is never stored,
     * logged or put in an answer; Sign out uses agy's own sign-out; Check takes a reading now. The company defaults to
     * the oldest one whose runner is connected and can run agy. The sign-in itself never leaves the runner.
     */
    const GoogleBody = z.object({ companyId: Uuid.optional() });
    // Each company has its own runner and so its own agy sign-in. With no company named, a sign-in goes to the oldest
    // company whose runner isn't signed in yet (pressing it again signs in the next company's), anything else to the oldest.
    const googleRunner = async (id: string, companyId: string | undefined, preferSignedOut = false): Promise<{ runnerId: string; companyId: string } | { error: string; status: number }> => {
      const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, id));
      if (!source) return { error: "No funding source with that id.", status: 404 };
      if (source.provider !== "google") return { error: "Only a Google subscription signs in on the runner.", status: 400 };
      const rows = await db.select({ id: runnersTable.id, companyId: runnersTable.companyId, state: runnersTable.agySigninState }).from(runnersTable).innerJoin(companies, eq(companies.id, runnersTable.companyId)).where(companyId ? eq(runnersTable.companyId, companyId) : sql`true`).orderBy(companies.createdAt);
      const able = rows.filter((r) => runners.isConnected(r.id) && runners.can(r.id, ANTIGRAVITY_FEATURE));
      const ok = (preferSignedOut ? able.find((r) => r.state !== "signed_in") : undefined) ?? able[0];
      if (ok) return { runnerId: ok.id, companyId: ok.companyId };
      return rows.some((r) => runners.isConnected(r.id))
        ? { error: "The runner is too old for Google's agy tool: update it from Settings → Server and runner → Updates → Build and update runners.", status: 409 }
        : { error: "The runner is offline, so it can't start Google's sign-in. Try again once it is connected.", status: 409 };
    };
    const googleAsk = async <T,>(reply: FastifyReply, id: string, body: unknown, build: (requestId: string) => RunnerCommand, timeoutMs: number, preferSignedOut = false) => {
      const b = GoogleBody.parse(body ?? {});
      const r = await googleRunner(id, b.companyId, preferSignedOut);
      if ("error" in r) return reply.code(r.status).send({ error: "google_signin", message: r.error });
      try {
        return { companyId: r.companyId, ...(await runners.request<T>(r.runnerId, build, timeoutMs)) };
      } catch (err) {
        return reply.code(502).send({ error: "google_signin", message: String((err as Error)?.message ?? err).slice(0, 300) });
      }
    };
    owner.post("/api/funding-sources/:id/google/signin", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      // The first sign-in downloads agy (about 100 MB) before Google's link shows.
      return googleAsk<{ url: string; expiresAt: string }>(reply, id, req.body, (requestId) => ({ type: "antigravity.signin.start", requestId }), 5 * 60_000, true);
    });
    owner.post("/api/funding-sources/:id/google/code", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const parsed = z.object({ code: z.string().trim().min(1).max(AGY_CODE_MAX), companyId: Uuid.optional() }).safeParse(req.body);
      // The zod error would echo the value; say what is wrong without it.
      if (!parsed.success) return reply.code(400).send({ error: "invalid_request", message: "Paste the code Google showed you (it can't be empty)." });
      const { code, companyId } = parsed.data;
      const out = await googleAsk<{ signedIn: boolean | "unknown" }>(reply, id, { companyId }, (requestId) => ({ type: "antigravity.signin.code", requestId, code }), 3 * 60_000, true);
      if (out && typeof out === "object" && "signedIn" in out && out.signedIn === true) void googleSignin(out.companyId, { signedIn: true }).catch(() => {});
      return out;
    });
    owner.post("/api/funding-sources/:id/google/signout", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      // Sign out means out everywhere: with no company named, every company's runner that is signed in signs out.
      const b = GoogleBody.parse(req.body ?? {});
      if (!b.companyId) {
        const signedIn = await db.select({ companyId: runnersTable.companyId }).from(runnersTable).where(eq(runnersTable.agySigninState, "signed_in"));
        let out: unknown;
        // One at a time; the first that fails has already sent its error, so stop there. Otherwise answer with the last.
        for (const r of signedIn) {
          out = await googleAsk<{ signedIn: boolean | "unknown" }>(reply, id, { companyId: r.companyId }, (requestId) => ({ type: "antigravity.signout", requestId }), 60_000);
          if (reply.sent) return out;
        }
        if (signedIn.length) return out;
      }
      return googleAsk<{ signedIn: boolean | "unknown" }>(reply, id, req.body, (requestId) => ({ type: "antigravity.signout", requestId }), 60_000);
    });
    owner.post("/api/funding-sources/:id/google/check", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      return googleAsk<{ signedIn: boolean | "unknown" }>(reply, id, req.body, (requestId) => ({ type: "antigravity.usage", requestId }), 90_000);
    });

    // Runners will post these; until the runner protocol lands the owner session is required.
    const CostInput = z.object({
      fundingSourceId: Uuid,
      companyId: Uuid,
      projectId: Uuid.optional(),
      agentId: Uuid.optional(),
      runId: Uuid.optional(),
      engagementId: Uuid.optional(),
      chargedCompanyId: Uuid.optional(),
      chargedProjectId: Uuid.optional(),
      model: z.string().optional(),
      costUsd: z.number().nonnegative(),
      basis: z.enum(["list_estimate", "billed"]).default("list_estimate"),
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      occurredAt: z.coerce.date().optional(),
    });

    owner.post("/api/cost-events", async (req, reply) => {
      const { costUsd, ...rest } = CostInput.parse(req.body);
      return reply.code(201).send(await funding.recordCost({ ...rest, costMicros: usdToMicros(costUsd) }));
    });

    const QuotaInput = z.object({ fundingSourceId: Uuid, runId: Uuid.optional(), claudeMeta: z.unknown().optional(), codexRateLimits: z.unknown().optional() });

    owner.post("/api/quota-samples", async (req, reply) => {
      const b = QuotaInput.parse(req.body);
      const [run] = b.runId ? await db.select({ startedAt: runsTable.startedAt }).from(runsTable).where(eq(runsTable.id, b.runId)) : [];
      const rows = await funding.recordQuotaFromAdapter(b.fundingSourceId, b, db, run?.startedAt);
      return reply.code(201).send(rows);
    });

    const PolicyInput = z.object({
      scopeKind: z.enum(["company", "project", "agent", "instance"]),
      /** Not needed for an instance-wide cap (R53). */
      scopeId: Uuid.optional(),
      fundingSourceId: Uuid.optional(),
      windowKind: z.enum(["lifetime", "calendar_month", "billing_cycle", "rolling_days"]),
      rollingDays: z.number().int().positive().optional(),
      limitUsd: z.number().nonnegative(),
      onLimit: z.enum(["ask", "pause"]),
      warnAt: z.number().gt(0).lte(1).optional(),
    });

    owner.post("/api/budget-policies", async (req, reply) => {
      const { limitUsd, scopeId, ...rest } = PolicyInput.parse(req.body);
      if (rest.scopeKind !== "instance" && !scopeId) return reply.code(400).send({ error: "scope_id_required", message: "Choose the agent or project this budget is for." });
      return reply.code(201).send(await funding.createPolicy({ ...rest, scopeId: rest.scopeKind === "instance" ? NIL_UUID : scopeId!, limitMicros: usdToMicros(limitUsd) }));
    });

    owner.get("/api/budgets", async () => funding.budgetStatuses());

    // Work: projects, boards, tickets, dependencies, objectives (R16–R18, R25).
    const State = z.enum(SYSTEM_STATES);
    const TicketFields = z.object({
      title: z.string().trim().min(1).max(200),
      // The description is an owner message box too: a pasted log goes in whole (BOS-502).
      body: z.string().max(OWNER_MESSAGE_MAX).nullable(),
      columnId: Uuid,
      state: State,
      outcome: z.enum(["completed", "cancelled"]),
      assigneeAgentId: Uuid.nullable(),
      assignedToOwner: z.boolean(),
      milestoneId: Uuid.nullable(),
      keyResultId: Uuid.nullable(),
      dueDate: DateStr.nullable(),
      customFields: z.record(z.string(), z.unknown()),
      acceptanceCriteria: acceptanceCriteriaSchema,
      ownerSetup: z.string().max(4000).nullable(),
      ownerSetupWhy: z.string().max(240).nullable(),
      ownerSetupIfSkipped: z.string().max(240).nullable(),
      noCode: z.boolean(),
      urgent: z.boolean(),
      recurring: z.boolean(),
      risk: z.enum(RISK_TIERS).nullable(),
      size: z.number().refine(isTaskSize, `Size is one of ${SIZE_SCALE}.`).nullable(),
      planFirst: z.boolean(),
      featureId: Uuid.nullable(),
      overLimit: z.boolean(),
      // What the page loaded for a text field it is saving, so a change landing since is refused, not overwritten (BOS-905).
      titleLoaded: z.string().max(200).nullable(),
      bodyLoaded: z.string().max(OWNER_MESSAGE_MAX).nullable(),
      acceptanceCriteriaLoaded: acceptanceCriteriaSchema,
    });

    // New scope from the owner: noted for the CEO's next run, which checks the team covers it (docs/13).
    // shortcut: read-modify-write of one settings row; two owner adds in the same instant could drop one line.
    const teamCheck = async (companyId: string, what: string) => {
      const key = `team-scope:${companyId}`;
      const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
      const value = [...((row?.value as string[] | undefined) ?? []), what].slice(-10);
      await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    };

    // Projects, their review policy, spend, checks and brief, and the setup wizard: routes/projects.ts, on this owner scope.
    projectRoutes(owner, db, { recommended: recommendedSetupService(db, { setup, agents: agentsSvc, starterJobs }), work, launch, gitHosts, setup, runners, secretsSvc, checkPolicy, teamCheck, githubWatch, githubCi: { releasePreflight: (projectId, reason) => ciPreflight.releaseProject(projectId, reason), startCiWaiters: (projectId) => review.startCiWaiters(projectId), releaseHolds: () => review.releaseHolds(), notify: (n) => notes.notify(n) }, githubWrites, now: opts.now });

    chatgptSigninRoutes(owner, chatgpt);

    // The Spend page's read (BOS-2194): routes/spend-report.ts.
    spendReportRoutes(owner, db, { now: opts.now, onSharesSaved: linkSameLogin });

    // The permission judge's agreement report (BOS-3001): routes/judge-report.ts, read-only.
    judgeReportRoutes(owner, db, { now: opts.now });

    owner.get("/api/projects/:id/board", async (req) => {
      const board = await work.board(IdParam.parse(req.params).id, { doneAll: (req.query as { done?: string }).done === "all", withText: (req.query as { text?: string }).text === "1" });
      // BOS-5074: the shared "can this start, and if not, why?" answer for each assigned task that has not started yet.
      // Only read the company start facts when such a task is actually on the board (BOS-5074 review).
      const rows = board.columns.flatMap((c) => c.tickets);
      const candidates = rows.filter((t) => (t.systemState === "backlog" || t.systemState === "ready") && t.assigneeAgentId);
      if (candidates.length) {
        const companyId = board.project.companyId;
        const block = await setup.startBlock(companyId);
        if (block) {
          const holds = await ticketStartHolds(db, companyId, candidates.map((t) => ({ ...t, projectName: board.project.name })), block, startHoldDeps());
          for (const t of rows) {
            const h = holds.get(t.id);
            if (h) (t as typeof t & { startHold?: typeof h }).startHold = h;
          }
        }
      }
      return board;
    });

    owner.post("/api/projects/:id/tickets", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const body = TicketFields.partial().required({ title: true }).parse(req.body);
      // BOS-4466: the owner's own urgent or live-fix mark may take a kept place past the work-in-hand limit.
      return reply.code(201).send(await work.createTicket(id, { ...body, markedByOwner: true }));
    });

    /** One ticket with its project and assignee, for the ticket page. */
    owner.get("/api/tickets/:id", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const [row] = await db
        .select({ t: tickets, project: projects.name, repoUrl: projects.repoUrl, defaultBranch: projects.defaultBranch, landing: projects.landing, verifyCommand: projects.verifyCommand, assignee: agents.name, prefix: companies.ticketPrefix })
        .from(tickets)
        .innerJoin(projects, eq(projects.id, tickets.projectId))
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
        .where(eq(tickets.id, id));
      if (!row) return reply.code(404).send({ error: "not_found" });
      // A ticket in review, waiting for the owner or finished has no next step for its agent, so the quota
      // hold is not about it and the page must not say routine work is paused for it (BOS-471).
      const needsAgent = row.t.systemState === "ready" || row.t.systemState === "in_progress";
      // The ticket's own held wake, or, when its wake was merged into another ticket's, the one
      // its assignee is held by (BOS-253): the page still offers Run now and says why it's held.
      const heldBy = (own: boolean) =>
        db
          .select({ until: wakes.notBefore, reason: wakes.statusReason })
          .from(wakes)
          .where(and(own ? eq(wakes.ticketId, id) : eq(wakes.agentId, row.t.assigneeAgentId!), eq(wakes.status, "deferred"), sql`${wakes.statusReason} like 'subscription %'`))
          .limit(1);
      let [held] = needsAgent ? await heldBy(true) : [];
      const heldByAgent = !held;
      if (!held && needsAgent && row.t.assigneeAgentId) [held] = await heldBy(false);
      // Plain words for the banner (BOS-471): the agent, the account it is paid from, and, when another
      // ticket really holds it, which one. Never a claim that it is "held by other work" on a guess.
      let heldSource: string | null = null;
      let heldOther: { ref: string; title: string } | null = null;
      if (held && row.t.assigneeAgentId) {
        const [src] = await db
          .select({ name: fundingSources.name })
          .from(agents)
          .innerJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId))
          .where(eq(agents.id, row.t.assigneeAgentId));
        heldSource = src?.name ?? null;
        if (heldByAgent) {
          const [other] = await db
            .select({ number: tickets.number, title: tickets.title, prefix: companies.ticketPrefix })
            .from(wakes)
            .innerJoin(tickets, eq(tickets.id, wakes.ticketId))
            .innerJoin(projects, eq(projects.id, tickets.projectId))
            .innerJoin(companies, eq(companies.id, projects.companyId))
            .where(and(eq(wakes.agentId, row.t.assigneeAgentId), eq(wakes.status, "deferred"), sql`${wakes.statusReason} like 'subscription %'`, ne(wakes.ticketId, id)))
            .limit(1);
          if (other) heldOther = { ref: ticketRef(other.prefix ?? row.prefix, other.number) ?? "", title: other.title };
        }
      }
      // Where it stands on the owner's sign-off, in one word for the page (BOS-503), so nobody guesses from a state note.
      const signoffNow = (await signoffState(db, row.t)).state;
      // signoffWaiting keeps its BOS-471 meaning: a card is open for the button to settle.
      const signoff = !!(await openSignoffCard(db, row.t.id));
      // BOS-3711: the ticket page reads its stage from the same server lane rule as the Board and Dashboard, so a review
      // with no reviewer, held work, or signed-off merging reads the same word on the page as in its lane and on the Dashboard.
      const lane = (await ticketLaneFacts(db, [row.t])).get(row.t.id);
      const liveNote = row.t.systemState !== "done" && row.t.goLiveWait ? goLiveNote(row.t.goLiveWait as GoLiveWait, await openUpdateCards(db, row.t.companyId)) : null;
      const workingHoursNote = needsAgent || row.t.systemState === "backlog" ? ((await workingHoursNotes(db, [{ id: row.t.id, assigneeAgentId: row.t.assigneeAgentId }], opts.now?.() ?? new Date())).get(row.t.id) ?? null) : null;
      // BOS-4626: the same criteria-aware watch end (and default flag) the Board uses, so the ticket page can't show another date.
      const watchEnd = row.t.systemState === "watching" ? ((await watchEndsFor(db, [row.t])).get(row.t.id) ?? { endsAt: null, explicit: false }) : null;
      // BOS-5074: the shared answer for an assigned task not started yet (null for any other ticket; no start read for done ones).
      const needsStart = (row.t.systemState === "backlog" || row.t.systemState === "ready") && !!row.t.assigneeAgentId;
      const startBlock = needsStart ? await setup.startBlock(row.t.companyId) : null;
      const startHold = startBlock ? ((await ticketStartHolds(db, row.t.companyId, [{ ...row.t, projectName: row.project }], startBlock, startHoldDeps())).get(row.t.id) ?? null) : null;
      // BOS-3953: the CEO's plan is shown read against the live cards and tickets it names ("Out of date: card … closed …").
      return { ...row.t, ceoPlan: await planShown(db, row.t.companyId, row.t.ceoPlan), workingHoursNote, goLiveNote: liveNote, watchEndsAt: watchEnd?.endsAt?.toISOString() ?? null, watchEndDefault: !!(watchEnd?.endsAt && !watchEnd.explicit), watchStartedAt: (row.t.liveAt ?? row.t.mergedAt)?.toISOString() ?? null, ref: ticketRef(row.prefix, row.t.number), project: row.project, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, landing: row.landing, verifyCommand: row.verifyCommand, ownerSignoff: ruleFor(await effectivePolicy(db, row.t), row.t.risk).ownerSignoff, assignee: row.assignee, quotaHeldUntil: held?.until?.toISOString() ?? null, quotaHeldReason: held?.reason ?? null, quotaHeldAgent: heldByAgent, quotaHeldSource: heldSource, quotaHeldOther: heldOther, signoffWaiting: signoff, signoff: signoffNow === "none" ? null : signoffNow, reviewStage: lane?.reviewStage ?? null, waitingOnOwner: lane?.waitingOnOwner ?? false, hold: row.t.systemState === "review" ? await holdView(db, id) : null, githubBudgetWait: row.t.systemState === "review" || row.t.systemState === "in_progress" ? ciPreflight.budgetWait(id) : null, checkDeferred: row.t.systemState === "review" && row.t.checkHoldAt ? ((await activeDeferredFor(db, [id])).get(id) ?? null) : null, branchOverlaps: await branchOverlapView(db, row.t).catch(() => []), startHold };
    });

    // Images attached to a ticket (screenshots), oldest first; the bytes are served one at a time.
    owner.get("/api/tickets/:id/images", async (req) => images.list(IdParam.parse(req.params).id));
    // The owner pastes or picks an image or file (a task's description, a ticket message, a chat); it's put in the text as Markdown.
    owner.post("/api/companies/:id/images", { bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = z.object({ data: z.string().min(1), name: z.string().max(200).optional(), ticketId: Uuid.optional() }).parse(req.body);
      try {
        return reply.code(201).send(await images.upload(id, { ticketId: b.ticketId, name: b.name, base64: b.data }));
      } catch (err) {
        if (err instanceof TicketImageError) return reply.code(422).send({ error: "rejected", message: err.message });
        throw err;
      }
    });
    owner.get("/api/ticket-images/:id", async (req, reply) => {
      const img = await images.get(IdParam.parse(req.params).id);
      if (!img) return reply.code(404).send({ error: "not_found" });
      if (img.type.startsWith("image/")) return sendLogo(reply, img);
      // Anything else is only ever downloaded, never shown in the page, so an uploaded HTML or SVG file can't run here.
      const safe = img.name.replace(/[^\w.\- ]/g, "_");
      return reply.type("application/octet-stream").header("x-content-type-options", "nosniff").header("content-disposition", `attachment; filename="${safe}"`).header("cache-control", "private, no-cache").send(img.bytes);
    });

    // The reviews a ticket needs, every round, newest first (review kinds).
    owner.get("/api/tickets/:id/reviews", async (req) => listReviews(db, IdParam.parse(req.params).id));

    // The newest 200 runs on a ticket, oldest first, for its activity feed (R76).
    owner.get("/api/tickets/:id/runs", async (req) => {
      const { id } = IdParam.parse(req.params);
      const newest = await db
        .select({ id: runsTable.id, agent: agents.name, agentId: runsTable.agentId, startedAt: runsTable.startedAt, endedAt: runsTable.endedAt, outcome: runsTable.outcome, purpose: runsTable.purpose })
        .from(runsTable)
        .leftJoin(agents, eq(agents.id, runsTable.agentId))
        .where(eq(runsTable.ticketId, id))
        .orderBy(desc(runsTable.startedAt))
        .limit(200);
      return newest.reverse();
    });

    // A ticket's conversation with the agents working it (R65).
    const ticketChatErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof TicketChatError) return reply.code(err.status).send({ error: "ticket_chat", message: err.message });
      throw err;
    };
    owner.get("/api/tickets/:id/messages", async (req, reply) => {
      const { before } = z.object({ before: z.string().max(100).optional() }).parse(req.query);
      return ticketChat.list(IdParam.parse(req.params).id, { before }).catch(ticketChatErrors(reply));
    });
    owner.post("/api/tickets/:id/messages", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { text, interrupt, agentId } = z.object({ text: z.string().trim().min(1).max(OWNER_MESSAGE_MAX), interrupt: z.boolean().optional(), agentId: z.string().uuid().optional() }).parse(req.body);
      return ticketChat
        .ownerSays(id, text, { interrupt, agentId })
        .then((m) => reply.code(201).send(m))
        .catch(ticketChatErrors(reply));
    });

    // Skills and packs (R71): routes/skills.ts, on this owner scope.
    skillRoutes(owner, db, { skillsSvc, skillProposals });

    // Permission and policy routes (review routing, standing rules, decision rules and grants):
    // routes/policy.ts, on this owner scope.
    policyRoutes(owner, db, { scheduler, secretsSvc, rules });

    // The company as one file (docs/11): set-up always; wiki and tickets when asked. Read-only.
    // A whole-company zip (wiki and every ticket) can honestly take over a minute, so it gets 5 minutes, not the owner GET 60 s (BOS-3416).
    owner.get("/api/companies/:id/export", { handlerTimeout: 300_000 }, async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const q = z.object({ wiki: z.enum(["0", "1"]).optional(), tickets: z.enum(["none", "open", "all"]).optional() }).parse(req.query);
      const out = await exportCompany(db, id, { wiki: q.wiki === "1", tickets: q.tickets ?? "none" });
      if (!out) return reply.code(404).send({ error: "not_found" });
      return reply.header("content-type", "application/zip").header("content-disposition", `attachment; filename="${out.name}"`).send(Buffer.from(out.bytes));
    });

    // Import (docs/11, step 2): a package becomes a new company. Preview writes nothing.
    const ImportBody = z.object({ zip: z.string().min(1), name: z.string().trim().min(1).max(80).optional(), fundingSourceId: Uuid.nullable().optional(), allowStackServices: z.boolean().optional(), templates: z.record(z.string().max(80), z.string().max(64)).optional() });
    const importErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof ImportError) return reply.code(err.status).send({ error: "import", message: err.message });
      throw err;
    };
    owner.post("/api/companies/import/preview", { bodyLimit: 66 * 1024 * 1024 }, async (req, reply) => {
      const b = ImportBody.parse(req.body);
      try {
        return await previewPackage(db, readPackage(new Uint8Array(Buffer.from(b.zip, "base64"))), b.name);
      } catch (err) {
        return importErrors(reply)(err);
      }
    });
    owner.post("/api/companies/import", { bodyLimit: 66 * 1024 * 1024 }, async (req, reply) => {
      const b = ImportBody.parse(req.body);
      let done;
      try {
        const pkg = readPackage(new Uint8Array(Buffer.from(b.zip, "base64")));
        // BOS-3613: check cheap DB preconditions (duplicate name, bad funding source) before making external GitHub calls.
        await checkImportPreconditions(db, pkg, { name: b.name, fundingSourceId: b.fundingSourceId });
        // BOS-3613: skills the package holds only as a pointer to their source are read from it, never stored empty,
        // and routed through skillProposals after the company is created so no agent gets them before review and approval.
        await fetchPointedSkills(pkg, skillsSvc);
        done = await applyPackage(db, pkg, { name: b.name, fundingSourceId: b.fundingSourceId, allowStackServices: b.allowStackServices, templates: b.templates });
      } catch (err) {
        return importErrors(reply)(err);
      }
      if (done.fetchedSkills.length) {
        const inReview: string[] = [];
        const awaitingOwner: string[] = [];
        for (const s of done.fetchedSkills) {
          try {
            const p = await skillProposals.proposeImported({
              companyId: done.companyId,
              name: s.name,
              sourceUrl: s.sourceUrl,
              pinnedRef: s.sourceRef,
              files: s.files,
              agentIds: s.agentIds,
              why: `Imported from a pointer in the company package (${s.sourceUrl}).`,
            });
            if (p.status === "in_review") inReview.push(s.name);
            else awaitingOwner.push(s.name);
          } catch (err) {
            const why = err instanceof SkillError ? err.message : "proposing it for review failed.";
            done.checklist.push(`The skill ${s.name} was left out: skills/${s.folder}/SKILL.md pointed to ${s.sourceUrl}, and ${why} Add it from that link on the Skills page.`);
          }
        }
        if (inReview.length)
          done.checklist.push(`${inReview.length} skill${inReview.length === 1 ? " was" : "s were"} fetched from ${inReview.length === 1 ? "its" : "their"} source pointer${inReview.length === 1 ? "" : "s"} and sent for security review before any agent gets ${inReview.length === 1 ? "it" : "them"}: ${inReview.join(", ")}.`);
        if (awaitingOwner.length)
          done.checklist.push(`${awaitingOwner.length} skill${awaitingOwner.length === 1 ? " was" : "s were"} fetched from ${awaitingOwner.length === 1 ? "its" : "their"} source pointer${awaitingOwner.length === 1 ? "" : "s"} and ${awaitingOwner.length === 1 ? "is" : "are"} waiting for your decision before any agent gets ${awaitingOwner.length === 1 ? "it" : "them"}: ${awaitingOwner.join(", ")}.`);
      }
      // BOS-3614: the imported library may hold skills that need attention (for example nobody has them).
      await skillsAttention.refresh(done.companyId).catch((err) => app.log.warn({ err }, "skills needs-attention refresh after import failed"));
      for (const pageId of done.wikiPageIds) semantic.enqueue(done.companyId, pageId);
      // BOS-3269: the import no longer raises a separate "Left to do" card. The one ordered "Finish moving in" list on
      // the company page replaces it: it ticks each step from live facts (services/import-checklist.ts). Nothing here
      // can fail the import, and the company id is what the caller needs.
      if (launch.enabled)
        void launch.start(done.companyId).catch((err) =>
          notes.notify({ companyId: done.companyId, agentId: null, level: "flag", title: `${done.name}'s runner didn't start`, body: (err as Error).message, link: "#/settings" }).catch(() => {}),
        );
      return reply.code(201).send({ companyId: done.companyId, name: done.name, checklist: done.checklist, notesCame: done.notesCame, notesSkipped: done.notesSkipped });
    });

    // The home screen (R74).
    owner.get("/api/companies/:id/dashboard", async (req) => dashboard.get(IdParam.parse(req.params).id));

    // The merge queue, read-only (BOS-587): what is running now, what waits and how the last ones ended.
    // BOS-2861: while an update drains, which of the company's running checks it waits for, from the waits' own reads
    // (runner-busy.ts updateCheckMarks). Absent when no such wait is on; a failed read leaves the rows unmarked, never wrong.
    const updateWaitMarks = async (companyId: string) => {
      const waits = await checkCountingWaits(db);
      if (!waits.runner && !waits.server) return {};
      const checks = await updateCheckMarks(db, companyId, waits);
      return { updateWait: { update: waits.runner ? ("runner" as const) : ("server" as const), checks } };
    };
    owner.get("/api/companies/:id/merge-queue", async (req) => {
      const id = IdParam.parse(req.params).id;
      const [view, marks] = await Promise.all([mergeQueue.get(id), updateWaitMarks(id).catch(() => ({}))]);
      return { ...view, ...marks };
    });
    // The live check queue, for the Merge queue page's "Queued checks" tab (BOS-1174). Read-only.
    owner.get("/api/companies/:id/check-queue", async (req) => {
      const id = IdParam.parse(req.params).id;
      const queue = await checkQueueSvc.list(id, new Date(), await checks.capacity(id), await checks.machines(id));
      // R46: "free, not taking X because …" for every machine with a free slot that declined a job it could take.
      // BOS-1942: the server's own host name, so "Running on this server (name)" reads the same as on the Merges tab.
      return { ...queue, serverHost: await hostFacts.serverHost().catch(() => null), idleSlots: (await checkIdle.view(id)).map(idleView), ...(await updateWaitMarks(id).catch(() => ({}))) };
    });
    // BOS-1517: one ticket's status line for its page; null when it isn't in the merge pipeline.
    owner.get("/api/companies/:id/merge-queue/:ticketId/status", async (req) => {
      const { id, ticketId } = z.object({ id: z.string().uuid(), ticketId: z.string().uuid() }).parse(req.params);
      return { statusLine: await mergeQueue.statusLineFor(id, ticketId) };
    });
    // BOS-1384: the owner puts a waiting merge next in line. Only the order changes: the merge still runs its whole check.
    owner.post("/api/companies/:id/merge-queue/:ticketId/front", async (req, reply) => {
      const { id, ticketId } = z.object({ id: z.string().uuid(), ticketId: z.string().uuid() }).parse(req.params);
      const by = await ownerName(req);
      const job = await checkQueueSvc.moveToFront(id, ticketId, by, "owner chose Move to front");
      // BOS-1516: a ticket still waiting for a train seat has no job to mark: move it on the train instead.
      const seat = await checkQueueSvc.moveSeatWaiter(id, ticketId, by, "owner chose Move to front");
      if (!job && !seat) return reply.code(409).send({ error: "That merge isn't waiting for a check slot or a place in the merge queue, so there is nothing to move." });
      return { ok: true };
    });

    // The workflow scorecard: how work moves between roles, and where features wait on their last tasks.
    owner.get("/api/companies/:id/workflow", async (req) => {
      const q = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }).parse(req.query);
      return workflow.scorecardWithPrevious(IdParam.parse(req.params).id, q.days);
    });

    // Workflow retros (docs/19 parts 2 and 3): who runs them, the latest findings and changes, and a run on demand.
    const retroErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof RetroError) return reply.code(err.status).send({ error: "retro", message: err.message });
      throw err;
    };
    owner.get("/api/companies/:id/retro-settings", async (req) => retro.status(IdParam.parse(req.params).id));
    owner.put("/api/companies/:id/retro-settings", async (req, reply) => {
      const b = z.object({ agentId: Uuid.nullable() }).parse(req.body);
      return retro.setAgent(IdParam.parse(req.params).id, b.agentId).catch(retroErrors(reply));
    });
    owner.get("/api/companies/:id/retros/latest", async (req) => retro.latest(IdParam.parse(req.params).id));
    owner.post("/api/companies/:id/retro", async (req, reply) => {
      const r = await retro.start(IdParam.parse(req.params).id, { force: true }).catch(retroErrors(reply));
      return r && !r.started ? reply.code(409).send({ error: "retro", message: r.reason }) : reply.code(201).send(r);
    });

    // The CEO-style brief, built when asked and never stored as a page (R84).
    owner.get("/api/companies/:id/brief", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, id));
      if (!c) return reply.code(404).send({ error: "not_found" });
      return { markdown: await buildBrief(db, { companyId: id, agentId: null, role: "ceo", since: null, now: opts.now?.() ?? new Date(), plain: true }) };
    });
    // The company wiki, semantic search settings and what each ticket produced (R69): routes/wiki.ts.
    wikiRoutes(owner, {
      wiki,
      semantic,
      companyLessons: (companyId) => companyLessonEntries(db, companyId),
      removeCompanyLesson: (companyId, text) => removeCompanyLesson(db, companyId, text),
      ownerAnswersNow: () => ownerAnswerEmbeds.run(),
      ticketMeaningNow: () => ticketMeaningEmbeds.run(),
    });
    // The model second opinion on permission cards (BOS-338). The key is picked from Secrets, never sent back.
    owner.get("/api/companies/:id/second-opinion", async (req) => secondOpinion.settings(IdParam.parse(req.params).id));
    owner.put("/api/companies/:id/second-opinion", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = SecondOpinionSettings.parse(req.body);
      if (b.enabled && (!b.model || !b.baseUrl)) return reply.code(400).send({ error: "invalid_request", message: "Set the provider address and the model first." });
      return secondOpinion.setSettings(id, b);
    });
    // BOS-1052: how often the model answered vs fell back to the rules judge in the last 24 h.
    owner.get("/api/companies/:id/second-opinion/stats", async (req) => secondOpinion.stats(IdParam.parse(req.params).id));
    owner.post("/api/companies/:id/second-opinion/test", async (req) => {
      IdParam.parse(req.params);
      return secondOpinion.test(SecondOpinionSettings.parse(req.body));
    });

    // A held wake can be run now: it gets high priority, which passes the quota hold, and starts on the next pass.
    owner.post("/api/tickets/:id/run-now", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const [t] = await db.select({ companyId: tickets.companyId, title: tickets.title, assigneeAgentId: tickets.assigneeAgentId, systemState: tickets.systemState }).from(tickets).where(eq(tickets.id, id));
      if (!t) return reply.code(404).send({ error: "not_found" });
      const release = { status: "queued" as const, statusReason: null, notBefore: null, priority: sql`greatest(${wakes.priority}, ${OWNER_OVERRIDE_PRIORITY})` };
      const released = await db
        .update(wakes)
        .set(release)
        .where(and(eq(wakes.ticketId, id), eq(wakes.status, "deferred"), sql`${wakes.statusReason} like 'subscription %'`))
        .returning({ id: wakes.id });
      // The ticket's wake can be merged into another of its assignee's held wakes (BOS-253): with
      // none of its own, give it one now, so Run now starts this ticket rather than that other work.
      const canStart = t.assigneeAgentId && (t.systemState === "ready" || t.systemState === "in_progress");
      if (!released.length && canStart) {
        const [waiting] = await db
          .select({ id: wakes.id, priority: wakes.priority })
          .from(wakes)
          .where(and(eq(wakes.ticketId, id), inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId)))
          .limit(1);
        if (waiting) await db.update(wakes).set(release).where(eq(wakes.id, waiting.id));
        else await scheduler.wake({ agentId: t.assigneeAgentId!, ticketId: id, reason: "woken by owner", priority: OWNER_OVERRIDE_PRIORITY, note: "The owner ran this ticket now, past the quota hold." });
        released.push({ id: waiting?.id ?? id });
      }
      if (released.length) await scheduler.tick();
      await record(db, { companyId: t.companyId, ticketId: id, kind: "quota", summary: `Owner ran it now past the quota hold (${released.length} wake${released.length === 1 ? "" : "s"})`, at: new Date() });
      return { released: released.length };
    });

    owner.patch("/api/tickets/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      // BOS-3263: a regular job's schedule and its pause switch; the schedule is checked by parseRecurSchedule, not by zod.
      const { costCapUsd, recurSchedule: scheduleIn, ...rest } = TicketFields.extend({ costCapUsd: z.number().positive().nullable(), recurSchedule: z.unknown().nullable(), recurPaused: z.boolean() }).partial().parse(req.body);
      const parsedSchedule = scheduleIn === undefined || scheduleIn === null ? null : parseRecurSchedule(scheduleIn);
      if (parsedSchedule && !parsedSchedule.ok) throw new WorkError(422, parsedSchedule.error);
      const fields = { ...rest, ...(scheduleIn === null ? { recurSchedule: null } : parsedSchedule?.ok ? { recurSchedule: parsedSchedule.schedule } : {}) };
      // DR-080: a Board drag into Blocked or Watching follows the same rule as set_ticket_state.
      if (fields.state || fields.columnId) {
        const refused = await ownerMoveRefusal(db, id, { state: fields.state, columnId: fields.columnId });
        if (refused) throw new WorkError(422, refused);
      }
      // A per-ticket spend ceiling across all its runs (R53); null falls back to the project's default.
      if (costCapUsd !== undefined) await db.update(tickets).set({ costCapMicros: costCapUsd === null ? null : usdToMicros(costCapUsd) }).where(eq(tickets.id, id));
      // BOS-1516: the owner's urgent switch is "Priority 1": it records that the owner set it, and a ticket already waiting for a
      // merge train seat moves up now (the landing's wait loop would also notice within a poll).
      const updated = await work.updateTicket(id, { ...(fields.urgent === undefined ? fields : { ...fields, urgentByOwner: fields.urgent }), markedByOwner: true });
      if (fields.urgent) retierWaiting(updated.projectId, id, 0);
      return updated;
    });

    // BOS-1516: the owner's "Priority 1" switch on a feature: every open ticket of it carries the owner's urgent mark (new ones
    // too, see createTicket). Turning it off clears only the marks the owner set; done and cancelled tickets are left alone.
    owner.put("/api/features/:id/priority-one", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { on } = z.object({ on: z.boolean() }).parse(req.body);
      const [f] = await db.select({ id: featuresTable.id, companyId: featuresTable.companyId, title: featuresTable.title }).from(featuresTable).where(eq(featuresTable.id, id));
      if (!f) return reply.code(404).send({ error: "not_found" });
      await db.update(featuresTable).set({ priorityOne: on }).where(eq(featuresTable.id, id));
      const open = and(eq(tickets.featureId, id), ne(tickets.systemState, "done"));
      const returning = { id: tickets.id, projectId: tickets.projectId, systemState: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt };
      const changed = on
        ? await db.update(tickets).set({ urgent: true, urgentByOwner: true, keptMarkBy: "owner", keptMarkAt: new Date(), version: sql`${tickets.version} + 1` }).where(and(open, or(eq(tickets.urgent, false), eq(tickets.urgentByOwner, false)))).returning(returning)
        : await db.update(tickets).set({ urgent: false, urgentByOwner: false, version: sql`${tickets.version} + 1` }).where(and(open, eq(tickets.urgentByOwner, true))).returning(returning);
      if (on) for (const c of changed) retierWaiting(c.projectId, c.id, 0);
      // BOS-4743: a held ticket the switch just marked urgent is re-checked at once (this route writes the mark directly).
      // Only held tickets are tried, sharing one bounded trial budget so a slow runner can't stall the owner's request N times.
      if (on) {
        const trial = trialWithin(runners, TRIAL_STEP_BUDGET_MS);
        for (const c of changed) {
          if (c.systemState === "review" && c.reviewHeldAt) await scheduler.reconsiderPriorityHold(c.id, trial).catch(() => undefined);
        }
      }
      // BOS-2090: urgent tasks get past the usage hold, so each task the switch changed leaves a line saying when and why.
      const at = new Date();
      const summary = on ? `Owner turned on Priority 1 for feature "${f.title}": this task now goes first` : `Owner turned off Priority 1 for feature "${f.title}"`;
      for (const c of changed) await record(db, { companyId: f.companyId, ticketId: c.id, kind: "quota", summary, at });
      return { ok: true, priorityOne: on, tickets: changed.length };
    });

    // What follows an owner's hand move, for the single route and the bulk one (BOS-2193).
    const afterOwnerMove = async (id: string, state: string, label: string, moved: { assigneeAgentId: string | null }) => {
      // Nobody should start work on a ticket the owner has parked or closed.
      if (state === "done" || state === "backlog" || state === "blocked") {
        const dropped = await db.update(wakes).set({ status: "dropped", statusReason: `The owner moved the ticket to ${label}.` }).where(and(eq(wakes.ticketId, id), inArray(wakes.status, ["queued", "deferred"]))).returning({ id: wakes.id });
        // BOS-2356: a nudge dropped here is never silent: its sender is told.
        await scheduler.nudgesDropped(dropped.map((w) => w.id), `the owner moved the ticket it was about to ${label}`);
      }
      if ((state === "in_progress" || state === "ready") && moved.assigneeAgentId) await scheduler.notify(moved.assigneeAgentId, { ticketId: id, reason: "woken by owner", note: `The owner moved this ticket to ${label}.` });
    };

    // The owner moves a ticket by hand (e.g. to unstick it). Done skips the merge: it is the owner's call.
    owner.post("/api/tickets/:id/state", async (req) => {
      const { id } = IdParam.parse(req.params);
      const { state, blockedUntil, blockedUntilReason } = z.object({ state: State, blockedUntil: z.string().datetime({ offset: true }).optional(), blockedUntilReason: z.string().trim().max(BLOCKED_UNTIL_REASON_MAX).regex(/^[^\r\n]*$/, "One line, please.").optional() }).parse(req.body);
      if ((blockedUntil || blockedUntilReason) && state !== "blocked") throw new WorkError(422, "A blocked-until time only goes with the Blocked status.");
      if (blockedUntilReason && !blockedUntil) throw new WorkError(422, "Give the date and time you are waiting for along with the reason.");
      if (blockedUntil && new Date(blockedUntil).getTime() <= Date.now()) throw new WorkError(422, "The blocked-until time must be in the future.");
      if (blockedUntil && new Date(blockedUntil).getTime() > Date.now() + BLOCKED_UNTIL_MAX_MS) throw new WorkError(422, `The blocked-until time can be at most ${BLOCKED_UNTIL_MAX_DAYS} days ahead.`);
      const refused = await ownerMoveRefusal(db, id, { state });
      if (refused) throw new WorkError(422, refused);
      const label = stateWords(state);
      // One move, one history line, and a review round only on a real move into review (DR-010, DR-047): moveTicket does all three.
      const moved = await work.updateTicket(id, { state, moveReason: `Owner moved it to ${label}`, reviewRound: "new", ...(state === "blocked" ? { blockedUntil: blockedUntil ? new Date(blockedUntil) : null, blockedUntilReason: blockedUntil ? blockedUntilReason || null : null } : {}) });
      await afterOwnerMove(id, state, label, moved);
      return moved;
    });

    // BOS-2193: the owner's Board "Select" bar applies one action to up to 100 tickets. Each ticket goes through the same code as the
    // single-ticket routes, one after another, so anything one ticket refuses is refused for that ticket only. Moves to In progress,
    // Review or Done are not offered here: those need the agent's own checks.
    owner.post("/api/tickets/bulk", async (req) => {
      const body = z.object({
        ids: z.array(Uuid).min(1).max(BULK_TICKET_MAX),
        action: z.discriminatedUnion("type", [
          z.object({ type: z.literal("move"), state: z.enum(["backlog", "ready", "blocked"]) }),
          z.object({ type: z.literal("assign"), assigneeAgentId: Uuid.nullable() }),
          z.object({ type: z.literal("priority"), on: z.boolean() }),
        ]),
      }).parse(req.body);
      const done: { id: string; ref: string | null }[] = [];
      const refused: { id: string; ref: string | null; reason: string }[] = [];
      const priorityTrial = body.action.type === "priority" && body.action.on ? trialWithin(runners, TRIAL_STEP_BUDGET_MS) : undefined;
      for (const id of [...new Set(body.ids)]) {
        const [row] = await db.select({ number: tickets.number, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, id));
        const ref = row ? ticketRef(row.prefix, row.number) : null;
        try {
          if (!row) throw new WorkError(404, "No such ticket.");
          const a = body.action;
          if (a.type === "move") {
            const refused = await ownerMoveRefusal(db, id, { state: a.state });
            if (refused) throw new WorkError(422, refused);
            const label = stateWords(a.state);
            const moved = await work.updateTicket(id, { state: a.state, moveReason: `Owner moved it to ${label}`, reviewRound: "new", ...(a.state === "blocked" ? { blockedUntil: null, blockedUntilReason: null } : {}) });
            await afterOwnerMove(id, a.state, label, moved);
          } else if (a.type === "assign") {
            await work.updateTicket(id, { assigneeAgentId: a.assigneeAgentId });
          } else {
            const updated = await work.updateTicket(id, { urgent: a.on, urgentByOwner: a.on, markedByOwner: true }, { priorityTrial });
            if (a.on) retierWaiting(updated.projectId, id, 0);
          }
          done.push({ id, ref });
        } catch (err) {
          if (!(err instanceof WorkError)) throw err;
          refused.push({ id, ref, reason: err.message });
        }
      }
      return { done, refused };
    });

    // A watcher agent that reports the ticket's progress every so often (R80); agentId null turns it off.
    owner.put("/api/tickets/:id/watcher", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = z.object({ agentId: Uuid.nullable(), everyMinutes: z.number().int().min(10).max(7 * 24 * 60).optional() }).parse(req.body);
      return work.setWatcher(id, b);
    });

    // The monitor (wake the assignee to re-check something): no `at` means check now.
    owner.put("/api/tickets/:id/monitor", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = z.object({ at: z.string().datetime({ offset: true }).optional(), note: z.string().min(1).max(500), maxChecks: z.number().int().min(1).max(20).optional() }).parse(req.body);
      return work.setMonitor(id, { at: b.at ? new Date(b.at) : new Date(), note: b.note, maxChecks: b.maxChecks });
    });
    owner.delete("/api/tickets/:id/monitor", async (req) => work.clearMonitor(IdParam.parse(req.params).id));

    owner.post("/api/tickets/:id/dependencies", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const body = z.object({ ticketId: Uuid.optional(), engagementId: Uuid.optional(), until: z.enum(["merged", "done"]).optional(), untilReason: z.string().trim().min(1).max(240).optional() }).parse(req.body);
      return reply.code(201).send(await work.addDependency(id, body));
    });

    // Objectives: routes/roadmap.ts, on this owner scope.
    objectiveRoutes(owner, db, { work, teamCheck });

    // Feature requests, feedback and the portal's owner settings: routes/features.ts, on this owner scope.
    featureRoutes(owner, db, { feedback, work, portalUrl: opts.portalUrl, mailer });

    // Agents, their lasting notes and runs: routes/agents-runs.ts, on this owner scope.
    agentRunsRoutes(owner, db, { agentsSvc, notesSvc, runsSvc, scheduler, log: app.log });
    ticketRecordRoutes(owner, db, { changedPaths: (tid) => review.diff(tid).then((d) => d.files.map((f) => f.path)) });

    // The owner chat (v1.1, R70): the CEO or any agent, in plain language; tickets and links out.
    const chatErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof ChatError) return reply.code(err.status).send({ error: "rejected", message: err.message });
      throw err;
    };
    owner.get("/api/companies/:id/chat/threads", async (req) => chat.threads(IdParam.parse(req.params).id));
    owner.get("/api/companies/:id/chat", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { agentId, before } = z.object({ agentId: Uuid.optional(), before: Uuid.optional() }).parse(req.query);
      return chat.list(id, agentId, before).catch(chatErrors(reply));
    });
    owner.post("/api/companies/:id/chat", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { text, agentId } = z.object({ text: z.string().trim().min(1).max(OWNER_MESSAGE_MAX), agentId: Uuid.optional() }).parse(req.body);
      return chat.send(id, text, agentId).then((m) => reply.code(201).send(m), chatErrors(reply));
    });

    // "Let the CEO question me first": the Board's add form sends its draft here instead of creating it.
    owner.post("/api/companies/:id/chat/grill", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = z.object({ kind: z.enum(["task", "feature"]), title: z.string().trim().min(1).max(200), description: z.string().trim().max(OWNER_MESSAGE_MAX).nullable().optional(), projectId: Uuid.optional() }).parse(req.body);
      return chat.grill(id, b).then((r) => reply.code(201).send(r), chatErrors(reply));
    });

    // CEO continuity: the CEO's chapters, and asking for a new one.
    owner.get("/api/companies/:id/chapters", async (req) => chapters.list(IdParam.parse(req.params).id));
    owner.post("/api/companies/:id/chapters/roll", async (req, reply) => {
      const c = await chapters.requestRoll(IdParam.parse(req.params).id);
      return c ? { number: c.number, rollRequestedAt: c.rollRequestedAt } : reply.code(409).send({ error: "no_chapter", message: "The CEO hasn't started a chapter yet. One starts at its next run." });
    });

    // The roadmap and plan views: routes/roadmap.ts, on this owner scope.
    roadmapRoutes(owner, db, { feedback, now: opts.now, planning: planningService(db, planningHooks) });
    // The search box (BOS-2192): routes/search.ts, on this owner scope.
    searchRoutes(owner, db);

    // Agents (R62): hire from a template, and undo any change (the other agent routes are in routes/agents-runs.ts).
    const agentErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof AgentError) return reply.code(err.status).send({ error: "agent", message: err.message });
      throw err;
    };
    const Instructions = z.string().trim().max(20_000).nullable();
    owner.get("/api/agent-templates", async () => agentsSvc.templates());
    // Model lists for the picker (R60); refresh=1 asks API providers again.
    owner.get("/api/companies/:id/models", async (req) => models.forCompany(IdParam.parse(req.params).id, { refresh: z.object({ refresh: z.string().optional() }).parse(req.query).refresh === "1" }));
    // "Refresh models": asks the company's runner for each kind's model list, then answers with what happened.
    owner.post("/api/companies/:id/models/refresh", async (req) => ({ probed: await modelProbe.probe(IdParam.parse(req.params).id, { force: true }) }));
    // What the CEO may change about the team without asking (R62).
    owner.get("/api/companies/:id/agent-approvals", async (req) => ({ approvals: await agentsSvc.approvals(IdParam.parse(req.params).id) }));
    owner.put("/api/companies/:id/agent-approvals", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { approvals } = z.object({ approvals: z.enum(AGENT_APPROVALS) }).parse(req.body);
      const saved = await agentsSvc.setApprovals(id, approvals);
      return saved === null ? reply.code(404).send({ error: "not_found" }) : { approvals: saved };
    });
    // BOS-3726: a model per wake kind (default: the agent's own model). Lists each kind with its look-only share and cost
    // over the last 7 days from BOS-3705's record, and saves one kind's model after checking a funding source can pay for it.
    owner.get("/api/companies/:id/wake-models", async (req) => {
      const { id } = IdParam.parse(req.params);
      const to = new Date();
      const from = new Date(to.getTime() - 7 * 86_400_000);
      const [options, liveAgents] = await Promise.all([agentsSvc.modelOptions(id), currentAgents(db, id)]);
      // The harnesses the company's live agents run on: a stepped-down model is only ever used by an agent whose harness fits it.
      const harnessesInUse = [...new Set(liveAgents.map((a) => a.agentKind))];
      const kinds = await wakeModelOverview(db, id, from, to, harnessesInUse);
      return {
        from: from.toISOString(),
        to: to.toISOString(),
        harnessesInUse,
        kinds,
        // The model choices, named as model_options names them, so the panel and the CEO pick real values.
        harnesses: options.harnesses,
        fundingSources: options.fundingSources,
        models: { runner: options.models.runner, byFundingSource: options.models.byFundingSource },
      };
    });
    owner.put("/api/companies/:id/wake-models", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const body = z
        .object({
          kind: z.string().min(1).max(80),
          // null clears the kind back to the agent's own model.
          choice: z.object({ model: z.string().min(1).max(200), provider: z.string().min(1).max(40), fundingSourceId: z.string().uuid() }).nullable(),
        })
        .parse(req.body);
      const to = new Date();
      const from = new Date(to.getTime() - 7 * 86_400_000);
      const harnesses = [...new Set((await currentAgents(db, id)).map((a) => a.agentKind))];
      try {
        if (body.choice) {
          const options = await agentsSvc.modelOptions(id);
          const checked = await checkWakeModel(db, harnesses, body.choice, { runner: options.models.runner, api: options.models.byFundingSource });
          await writeWakeModelKind(db, id, body.kind, checked);
        } else {
          await writeWakeModelKind(db, id, body.kind, null);
        }
      } catch (err) {
        if (err instanceof WakeModelError) return reply.code(422).send({ error: "wake_model", message: err.message });
        throw err;
      }
      return { kinds: await wakeModelOverview(db, id, from, to, harnesses) };
    });
    // BOS-3538: how far each kind of work outside tickets is turned down. The words for each position are in the shared list.
    // (/work-kinds above is what each kind cost.)
    owner.get("/api/companies/:id/work-kind-positions", async (req, reply) => workKinds.overview(IdParam.parse(req.params).id).catch(workKindErrors(reply)));
    owner.put("/api/companies/:id/work-kind-positions", async (req, reply) => {
      const body = z.object({ kind: z.string().min(1).max(80), position: z.string().min(1).max(80), agentId: z.string().uuid().nullish() }).parse(req.body);
      return workKinds.set(IdParam.parse(req.params).id, body).catch(workKindErrors(reply));
    });
    owner.get("/api/companies/:id/agents", async (req) => agentsSvc.list(IdParam.parse(req.params).id));
    owner.post("/api/companies/:id/agents", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = z
        .object({
          name: z.string().trim().min(1).max(80),
          template: z.string().max(40).optional(),
          title: z.string().trim().max(80).nullable().optional(),
          instructions: Instructions.optional(),
          role: z.enum(["manager", "worker"]).optional(),
          agentKind: z.string().min(1).optional(),
          model: z.string().nullable().optional(),
          thinking: z.enum(THINKING_LEVELS).nullable().optional(),
          fundingSourceId: Uuid.nullable().optional(),
          reportsTo: Uuid.optional(),
        })
        .parse(req.body);
      return agentsSvc.hire(id, b).then((a) => reply.code(201).send(a), agentErrors(reply));
    });

    owner.post("/api/agent-changes/:id/undo", async (req, reply) => agentsSvc.undo(IdParam.parse(req.params).id).catch(agentErrors(reply)));

    // The Scrum Master watchdog (BOS-58): settings and health, its flags and action log (read by the activity view and daily summary), and undo.
    const watchdogErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof WatchdogError) return reply.code(err.status).send({ error: "watchdog", message: err.message });
      if (err instanceof z.ZodError) return reply.code(422).send({ error: "watchdog", message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      throw err;
    };
    owner.get("/api/companies/:id/watchdog", async (req, reply) => watchdog.status(IdParam.parse(req.params).id).catch(watchdogErrors(reply)));
    owner.patch("/api/companies/:id/watchdog", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = WatchdogSettings.partial().extend({ scrumMasterAgentId: Uuid.nullable().optional() }).strict().parse(req.body ?? {});
      return watchdog.update(id, b).catch(watchdogErrors(reply));
    });
    owner.get("/api/companies/:id/watchdog/issues", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      return watchdog.issues(id).catch(watchdogErrors(reply));
    });
    owner.get("/api/companies/:id/watchdog/flags", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const q = z.object({ status: z.enum(["open", "closed"]).optional(), ticketId: Uuid.optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query);
      return watchdog.flags(id, q).catch(watchdogErrors(reply));
    });
    owner.get("/api/companies/:id/watchdog/actions", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const q = z.object({ ticketId: Uuid.optional(), since: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(500).optional(), excludeKind: z.string().max(40).optional() }).parse(req.query);
      return watchdog.actions(id, q).catch(watchdogErrors(reply));
    });
    owner.get("/api/companies/:id/watchdog/backtest", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const q = z.object({ days: z.coerce.number().int().min(1).max(60).default(14) }).parse(req.query);
      return watchdog.backtest(id, q.days).catch(watchdogErrors(reply));
    });
    owner.post("/api/watchdog-actions/:id/undo", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const [a] = await db.select({ companyId: watchdogActions.companyId }).from(watchdogActions).where(eq(watchdogActions.id, id));
      if (!a) return reply.code(404).send({ error: "not_found" });
      const b = z.object({ reason: z.string().max(400).optional() }).parse(req.body ?? {});
      return watchdog.undo(a.companyId, id, b).catch(watchdogErrors(reply));
    });

    // Scheduling and kill switches, the runner update hold, self-deploy, restart and deploy targets (R30, R14, R15).
    serverAdminRoutes(owner, { db, scheduler, maintenance, runnerReport, launch, companyDelete, selfDeploy, deployWait, deploysSvc, cancelRun: (runId) => runsSvc.cancel(runId), notify: (n) => notes.notify({ companyId: n.companyId, agentId: null, level: "flag", title: n.title, body: n.body, link: n.link }), activeWaits: () => currentUpdateWaits(), updateImpact: (companyId) => updateImpact.recent(companyId), releaseWatch, approveRunnerCard: async (id, req) => decisionsSvc.answer(id, UPDATE_RUNNERS, { by: await ownerName(req), via: "approved by owner via Updates panel" }) });

    // The decision queue (R20), ranked, with what each row holds up.
    owner.get("/api/decisions", async () => decisionsSvc.queue());
    // The number for the menu badge (BOS-969): how many cards need the owner now, and how many are
    // folded into "Waiting, nothing to do yet", from the same rows and rule as the queue above.
    // (BOS-996) The page heading reads the same figures; it no longer sends its own, and any open or
    // waiting figures in the query are ignored, so the server's tally is the only source.
    owner.get("/api/decisions/tally", async (req) => {
      const q = z
        .object({ companyId: z.string().uuid().optional(), includeAll: z.string().optional() })
        .parse(req.query ?? {});
      return decisionsSvc.queueTally({
        ...(q.companyId ? { companyId: q.companyId } : {}),
        ...(q.includeAll ? { includeAll: true } : {}),
      });
    });
    // Boss Man's alerts still with the Scrum Master or the CEO (BOS-64), for a collapsed line under the queue.
    owner.get("/api/decisions/with-team", async () => decisionsSvc.withTeam());
    // (BOS-2187) Past answers, newest first, 50 at a time: pass the last page's `next` as `cursor`.
    owner.get("/api/decisions/answered", async (req) => {
      const q = z
        .object({ cursor: z.string().max(100).optional(), q: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(100).optional(), companyId: z.string().uuid().optional(), id: z.string().uuid().optional(), by: z.enum(["owner", "ceo", "auto", "withdrawn"]).optional(), kind: z.string().max(60).optional(), weeks: z.coerce.number().int().min(1).max(8).optional() })
        .parse(req.query ?? {});
      return decisionsSvc.answeredList({ ...(q.by ? { by: q.by } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.weeks ? { weeks: q.weeks } : {}), ...(q.cursor ? { cursor: q.cursor } : {}), ...(q.q ? { q: q.q } : {}), ...(q.limit ? { limit: q.limit } : {}), ...(q.companyId ? { companyId: q.companyId } : {}), ...(q.id ? { id: q.id } : {}) });
    });
    // (BOS-3513) The answered question cards the owner can still take back (answered by them in the last 30 minutes).
    owner.get("/api/decisions/can-take-back", async (req) => {
      const q = z.object({ companyId: z.string().uuid() }).parse(req.query ?? {});
      return decisionsSvc.takeBackable(q.companyId);
    });
    // (BOS-3513) The owner takes back an answer they gave by mistake: the card returns to their queue, unanswered.
    owner.post("/api/decisions/:id/take-back", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const q = z.object({ companyId: z.string().uuid() }).parse(req.body ?? {});
      try {
        return await decisionsSvc.takeBackAnswer(id, { companyId: q.companyId });
      } catch (err) {
        if (err instanceof AnswerError) return reply.code(422).send({ error: "cannot_take_back", message: err.message });
        throw err;
      }
    });

    // "Ask the CEO for advice": the decision stays open while the CEO looks at it (it returns to the owner after the company's time limit).
    owner.post("/api/decisions/:id/ask-advice", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { note } = z.object({ note: z.string().trim().max(500).optional() }).parse(req.body ?? {});
      try {
        const r = await decisionsSvc.askAdvice(id, note || undefined);
        return r ?? reply.code(404).send({ error: "not_open" });
      } catch (err) {
        if (err instanceof AnswerError) return reply.code(422).send({ error: "invalid_answer", message: err.message });
        throw err;
      }
    });
    owner.get("/api/decisions/advised", async () => decisionsSvc.recentlyAdvised());
    // Cards Boss Man closed by itself in the last couple of hours, with the notice and steps they showed
    // (BOS-739): Decisions puts them where the card was, so an owner part-way through the steps knows why.
    owner.get("/api/decisions/closed-notices", async () => recentClosedNotices(db));
    // The owner opened a card's steps (BOS-739): a later system close then also tells their feed.
    owner.post("/api/decisions/:id/opened", async (req) => {
      const { id } = IdParam.parse(req.params);
      return { ok: await markOwnerOpened(db, id) };
    });

    owner.post("/api/decisions/:id/answer", { bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { answer, assigneeAgentId, note: givenNote, reasonLink, custom, picks, modelConfig, alwaysScope, alwaysTtl, company } = z
        .object({
          answer: z.string().trim().min(1).max(OWNER_MESSAGE_MAX),
          assigneeAgentId: Uuid.optional(),
          // BOS-3462: the lesson card's "Every project in this company" tick.
          company: z.boolean().optional(),
          // BOS-2798: a note can carry pasted command output, which the raiser's wake gets whole; 2000 refused most logs.
          // What reads it for a short field (a lesson, a change reason) caps or checks it there.
          // BOS-2874: one over NOTE_KEEP_MAX is never refused; the whole text is attached and the note keeps its start and end.
          note: z.string().trim().max(NOTE_PASTE_MAX).optional(),
          reasonLink: z.string().trim().max(400).optional(),
          custom: z.boolean().optional(),
          alwaysScope: z.enum(["agent", "company"]).optional(),
          alwaysTtl: z.enum(["hour", "midnight", "always"]).optional(),
          picks: z.array(z.number().int().min(0)).max(20).optional(),
          modelConfig: z
            .object({ harness: z.string().trim().min(1).max(40), provider: z.string().trim().min(1).max(40), model: z.string().trim().min(1).max(200), fundingSourceId: Uuid })
            .optional(),
        })
        .parse(req.body);
      let note = givenNote;
      if (note && note.length > NOTE_KEEP_MAX) {
        const [card] = await db.select({ companyId: decisions.companyId }).from(decisions).where(eq(decisions.id, id));
        if (!card) return reply.code(404).send({ error: "not_open" });
        const file = await images.upload(card.companyId, { name: "owner-note.txt", base64: Buffer.from(note, "utf8").toString("base64") });
        note = shrinkNote(note, file.markdown) ?? note;
      }
      try {
        const result = await decisionsSvc.answer(id, answer, { assigneeAgentId, note, reasonLink, custom, picks, modelConfig, alwaysScope, alwaysTtl, company, by: await ownerName(req) });
        return result ?? reply.code(404).send({ error: "not_open" });
      } catch (err) {
        if (err instanceof AnswerError) return reply.code(422).send({ error: "invalid_answer", message: err.message });
        throw err;
      }
    });

    // Engagements (R23–R26). The owner can act for either side.
    const Terms = {
      scope: z.string().min(1).max(5000),
      deliverables: z.string().max(2000).optional(),
      acceptanceCriteria: z.array(z.string().min(1)).min(1).max(10),
      budgetCapUsd: z.number().positive().optional(),
    };
    const engagementErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof EngagementError) return reply.code(err.status).send({ error: "engagement", message: err.message });
      throw err;
    };
    // ?status= is one engagement status or "open" (not yet signed off or declined); anything else is a 400.
    const EngagementListQuery = PageQuery.extend({ status: z.enum(["open", "requested", "countered", "accepted", "rejected", "in_progress", "delivered", "signed_off"]).optional(), q: z.string().max(200).optional() });
    owner.get("/api/engagements", async (req) => engagementsSvc.list(undefined, EngagementListQuery.parse(req.query)));
    owner.get("/api/engagements/:id", async (req, reply) => engagementsSvc.view(IdParam.parse(req.params).id, undefined, true).catch(engagementErrors(reply)));
    owner.post("/api/engagements", async (req, reply) => {
      const b = z
        .object({ requesterCompanyId: Uuid, providerCompanyId: Uuid, requesterProjectId: Uuid.optional(), title: z.string().trim().min(1).max(200), ...Terms })
        .parse(req.body);
      return engagementsSvc
        .request({ companyId: b.requesterCompanyId, agentId: null }, b)
        .then((e) => reply.code(201).send(e))
        .catch(engagementErrors(reply));
    });
    owner.post("/api/engagements/:id/actions", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const Msg = z.string().min(1).max(5000);
      const b = z
        .object({ as: z.enum(["requester", "provider"]) })
        .and(
          z.discriminatedUnion("action", [
            z.object({ action: z.literal("accept") }),
            z.object({ action: z.literal("reject"), message: Msg.optional() }),
            z.object({ action: z.literal("counter"), message: Msg, ...z.object(Terms).partial().shape }),
            z.object({ action: z.literal("accept_counter") }),
            z.object({ action: z.literal("withdraw"), message: Msg.optional() }),
            z.object({ action: z.literal("message"), message: Msg }),
            z.object({ action: z.literal("deliver"), summary: Msg, refs: z.array(z.string().max(500)).max(20).optional() }),
            z.object({ action: z.literal("sign_off"), message: Msg.optional() }),
            z.object({ action: z.literal("request_revision"), message: Msg }),
            z.object({ action: z.literal("quiet"), quietUntil: z.string().min(1).max(40), message: Msg.optional() }),
          ]),
        )
        .parse(req.body);
      const [e] = await db.select().from(engagements).where(eq(engagements.id, id));
      if (!e) return reply.code(404).send({ error: "not_found" });
      const { as, ...action } = b;
      return engagementsSvc.act(id, { companyId: as === "requester" ? e.requesterCompanyId : e.providerCompanyId, agentId: null }, action).catch(engagementErrors(reply));
    });

    // Review (R39): diffs, line comments back to the agent, and commit / PR prompts.
    const reviewErrors = (reply: import("fastify").FastifyReply) => (err: unknown) => {
      if (err instanceof ReviewError) return reply.code(err.status).send({ error: "review", message: err.message });
      throw err;
    };
    const ReviewComment = z.object({ path: z.string().min(1).max(500), line: z.number().int().positive(), body: z.string().trim().min(1).max(5000), code: z.string().max(2000).optional() });
    owner.get("/api/tickets/:id/diff", async (req, reply) => {
      // range=last_turn: what the agent's last turn that changed anything did (R39).
      const { range } = z.object({ range: z.enum(["base", "last_turn"]).optional() }).parse(req.query);
      return review.diff(IdParam.parse(req.params).id, undefined, range).catch(reviewErrors(reply));
    });
    owner.post("/api/tickets/:id/review", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const b = z
        .object({ verdict: z.enum(["approved", "changes_requested"]), comments: z.array(ReviewComment).max(100).optional(), summary: z.string().max(5000).optional(), lesson: z.string().max(10_000).optional() })
        .parse(req.body);
      // Approval lands in the background (the check can outlast a proxy or browser timeout); the page polls /landing.
      const r = await review.submit(id, { ...b, reviewer: "the owner", background: true }).catch(reviewErrors(reply));
      if ((r as { outcome?: string } | undefined)?.outcome === "landing") reply.code(202);
      return r;
    });
    owner.get("/api/tickets/:id/landing", async (req) => ({ landing: await review.landing(IdParam.parse(req.params).id) }));
    // The host's build result on the ticket's branch head (BOS-1418); null when there's nothing to show. Cached 30 s so page polls don't hammer the host.
    const ciCache = new Map<string, { at: number; value: unknown }>();
    owner.get("/api/tickets/:id/ci", async (req) => {
      const { id } = IdParam.parse(req.params);
      const hit = ciCache.get(id);
      if (hit && Date.now() - hit.at < 30_000) return { ci: hit.value };
      const r = await review.branchChecks(id);
      // A host that reported no checks ("none") has nothing to show either: the page renders nothing for null (BOS-1418).
      const value = r && r.state !== "none" ? { state: r.state, failing: r.failing, total: r.total ?? null, url: r.url ?? null, sha: r.sha } : null;
      ciCache.delete(id);
      ciCache.set(id, { at: Date.now(), value });
      // Bounded: past 200 tickets the oldest answer goes (Map keeps insertion order).
      if (ciCache.size > 200) ciCache.delete(ciCache.keys().next().value as string);
      return { ci: value };
    });
    // A reviewer's hold on the merge (BOS-808): the owner can release it (the normal approval and merge follow) or cancel it (the pass is withdrawn).
    owner.get("/api/tickets/:id/hold", async (req) => ({ hold: await holdView(db, IdParam.parse(req.params).id) }));
    owner.post("/api/tickets/:id/hold/release", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const body = z.object({ reason: z.string().max(2000).optional() }).nullish().parse(req.body ?? undefined);
      const r = await review.releaseHold(id, { name: await ownerName(req) }, { background: true, reason: body?.reason }).catch(reviewErrors(reply));
      if ((r as { approval?: { outcome?: string } } | undefined)?.approval?.outcome === "landing") reply.code(202);
      return r;
    });
    owner.post("/api/tickets/:id/hold/cancel", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      return review.cancelHold(id, { name: await ownerName(req) }).catch(reviewErrors(reply));
    });
    /**
     * "Approve and merge" on the ticket page (BOS-471): when the owner's sign-off card is open, this answers
     * it exactly as Decisions does (same answer path, so the sign-off is settled and any stale merge-retry
     * card is cleared) and then starts the tracked merge in the background, so the press returns at once
     * (BOS-559). Without a card it is the plain approval. On a ticket with no repo it marks it done, as before.
     */
    owner.post("/api/tickets/:id/approve-merge", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const [t] = await db.select({ companyId: tickets.companyId, title: tickets.title, systemState: tickets.systemState }).from(tickets).where(eq(tickets.id, id));
      if (!t) return reply.code(404).send({ error: "not_found" });
      if (t.systemState !== "review") return reply.code(409).send({ error: "review", message: "This ticket isn't in review, so there's nothing to approve." });
      const [signoff] = await db
        .select({ id: decisions.id, question: decisions.question, options: decisions.options })
        .from(decisions)
        .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${id}`))
        .limit(1);
      let signoffAnswered = false;
      if (signoff) {
        // The same path as answering it in Decisions: the card closes, its hold lifts, and the merge starts.
        // markDone when there is nothing to merge (no repo, or no code), so it finishes in the same press.
        const [row] = await db.select({ noCode: tickets.noCode, repoUrl: projects.repoUrl }).from(tickets).innerJoin(projects, eq(projects.id, tickets.projectId)).where(eq(tickets.id, id));
        const markDone = !row?.repoUrl || !!row?.noCode;
        // BOS-4017: a project with no code repo has "Approve", not "Approve and merge"; send whichever the card offers.
        const approve = (signoff.options as string[]).includes(APPROVE_MERGE) ? APPROVE_MERGE : APPROVE_WORK;
        try {
          const r = await decisionsSvc.answer(signoff.id, approve, { by: await ownerName(req), merge: { markDone } });
          // null means another press or the CEO settled it first: the merge below still runs once, safely.
          signoffAnswered = r !== null;
        } catch (err) {
          if (err instanceof AnswerError) return reply.code(409).send({ error: "review", message: err.message });
          throw err;
        }
        try {
          // The answer's own hook (setLoopHooks.land above) now starts the merge in the background and
          // returns at once, so the card closes before the check finishes (BOS-559). It started a landing
          // only when it settled the sign-off, so hand that running landing back for the page to poll;
          // start nothing more, or it would merge twice (BOS-471). A press that found the sign-off already
          // settled (r === null) started no landing, so start one now.
          const landing = signoffAnswered ? await review.landing(id) : await review.startLanding(id, "the owner");
          return { outcome: "landing" as const, signoffAnswered, landing };
        } catch (err) {
          // A sign-off still open here is the owner's next answer, not a failed merge: say so, and raise no card.
          if (err instanceof ReviewError) return reply.code(err.status).send({ error: "review", message: err.message });
          throw err;
        }
      }
      // No sign-off card yet: the plain approval. With a repo, an approval that needs the owner's sign-off
      // raises that card (outcome owner_review) and nothing merges, so no retry card is raised for it (BOS-471).
      const r = (await review.submit(id, { verdict: "approved", reviewer: "the owner", background: true }).catch(reviewErrors(reply))) as
        | { outcome?: string; landing?: unknown }
        | undefined;
      if (!r) return r;
      if (r.outcome === "landing") reply.code(202);
      const landing = "landing" in r ? r.landing : r.outcome === "owner_review" ? null : await review.landing(id);
      return { ...r, signoffAnswered: r.outcome === "owner_review", landing };
    });
    // BOS-3542: stop a merge attempt that waits too long (a train seat, a check slot, GitHub CI), so its place in line is free.
    // The ticket stays approved and in review; the merge button starts a fresh attempt. It never skips a check.
    owner.post("/api/tickets/:id/merge/cancel", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const [t] = await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, id));
      if (!t) return reply.code(404).send({ error: "not_found" });
      let result: Awaited<ReturnType<typeof review.cancelMerge>>;
      try {
        result = await review.cancelMerge(id, { by: `the owner (${await ownerName(req)})`, companyId: t.companyId });
      } catch (err) {
        return reviewErrors(reply)(err);
      }
      return { stopped: true, stoppedChecks: result.stoppedChecks, message: `The merge attempt is being stopped: it gives up its place in the merge queue within about 30 seconds. ${stoppedChecksNote(result.stoppedChecks)} The ticket stays approved and in review.` };
    });
    // Try the ticket's pull request again now, rather than waiting for the sync (R59).
    owner.post("/api/tickets/:id/pull-request/merge", async (req, reply) => review.mergePullRequest(IdParam.parse(req.params).id).catch(reviewErrors(reply)));
    owner.post("/api/tickets/:id/git-action", async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { action } = z.object({ action: z.enum(["commit", "pr"]) }).parse(req.body);
      return review.gitAction(id, action).catch(reviewErrors(reply));
    });
    owner.get("/api/companies/:id/git-templates", async (req) => review.templates(IdParam.parse(req.params).id));
    owner.put("/api/companies/:id/git-templates", async (req) => {
      const { id } = IdParam.parse(req.params);
      return review.setTemplates(id, z.object({ commit: z.string().min(1).max(5000), pr: z.string().min(1).max(5000) }).partial().parse(req.body));
    });

    // Stale-blocker, stalled-run and missed-work sweeps (R21, R32, R82); also run on a timer.
    owner.post("/api/sweep", async () => sweeps.run());
  });

  if (opts.webDir) await serveWeb(app, opts.webDir);

  const briefUpkeep = () => refreshBriefs(db, { work, gitHosts, gitToken: async (companyId) => (await secretsSvc.resolveCompanyEnv(companyId, "check")).GIT_TOKEN, log: (m) => app.log.warn(m) });
  /** BOS-2159: removes login rows past their expiry (they are refused already; this stops the table growing). Returns how many. */
  const sweepExpiredSessions = async () => (await db.delete(sessions).where(lte(sessions.expiresAt, new Date())).returning({ h: sessions.tokenHash })).length;
  return { app, modelPrices, webhooks, linkSameLogin, sweepExpiredSessions, mailer, weeklySummary, ciPreflight, launcher: launch, companyDelete, setupReadback, githubWatch, githubCalls, githubWrites, githubRateLimit, memory, serverHealth, dailyBackup, tokenExpiry, hostWarnings, checks, releaseLog, mainCi, releaseWindow, releaseResultWatch, secretScan, runnerWatch, briefUpkeep, retro, secrets: secretsSvc, funding, refreshSyntheticQuota, runners, decisions: decisionsSvc, selfDeploy, deployWait, maintenance, runnerReport, scheduler, serverStatus, work, sweeps, planning: roadmapPlanning, watchdog, engagements: engagementsSvc, deploys: deploysSvc, runs: runsSvc, recovery, review, loops, alerts, usedUp, disk, rules, notes, chatPush, chapters, feedback, wiki, semantic, bossCosts, ownerAnswerEmbeds, ticketMeaningEmbeds, skills: skillsSvc, skillProposals, skillsAttention, ticketChat, ownerReplies, mergeQueue, ledger, errors: errorBuffer, syncFeatures: (ids: Array<string | null | undefined>) => feedback.syncFeaturesOf(ids) };
}
