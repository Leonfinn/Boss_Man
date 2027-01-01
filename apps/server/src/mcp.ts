// Boss Man's MCP server: the one way agents act on Boss Man (R11). Every call carries a
// per-run bearer token that pins it to one company and agent, so an agent can only see and
// change its own company's work. The tool set is kept small (R36); descriptions say when
// to use each tool so Claude Code's tool search finds them.
import { checkRequestService, CheckRequestError } from "./services/check-request.js";
import { checkQueue } from "./services/check-queue.js";
import { failureSignatureFor, KNOWN_FAILURE_TEXT_MAX, KNOWN_FAILURES_MAX, recordKnownFailure, refOf, seenBeforeLine } from "./services/known-failures.js";
import { toolCallsOfRun } from "./services/run-trace.js";
import { setKeyResultValue } from "./services/key-result-readings.js";
import { failedChecksText } from "./services/check-failures.js";
import { GUARD_REFUSAL_RULE, HOW_TO_RUN_CHECK, changedWorkflowFiles, workflowWarningLine, FULL_LOG_RETENTION_DAYS, PLAN_REAL_USE_REFUSAL, planRecommendedWhy, planSummaryCheck, realUseWalkthrough, usabilityGated, settledFactRefusal } from "@boss-man/shared";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { OTHER_CARD_HELD, otherTicketCardsNamed, ticketHasOpenCard } from "./services/owner-todo.js";
import { mirrorLaterReply, noteResultReported } from "./services/owner-result.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { goLiveWaitWords, type GoLiveWait, FEATURE_STATUSES, HORIZONS, IMPORTANCE, featureHorizon, planFirstByDefault, portalVerdict, RISK_TIERS, BLOCKED_UNTIL_MAX_DAYS, BLOCKED_UNTIL_MAX_MS, BLOCKED_UNTIL_REASON_MAX, stateNoteLine, cleanRecommendedWhy, untrusted, UNTRUSTED_NOTE, isTaskSize, SIZE_SCALE, type TaskSize } from "@boss-man/shared";
import { watchEndsFor } from "./services/watch-end.js";
import { hashToken } from "./auth.js";
import type { Db } from "./db/client.js";
import { agents, companies, costEvents, decisions as decisionsTable, engagements as engagementsTable, features, keyResults, milestones, objectives, projects, runs as runsTable, runTokens, ticketDependencies, ticketImages, tickets, wakes, workflowColumns } from "./db/schema.js";
import { record } from "./services/activity.js";
import { wipQueuedNote } from "./services/agent-wip.js";
import { goLiveLine, goLiveWaitOf, liveClaimWarning, otherProducts, projectNames } from "./services/go-live-wait.js";
import { buildBrief } from "./services/brief.js";
import { GO_LIVE_UNMARKED, goLiveProofRefusal, releasedCommitOf, rollbackLine, rollbackRefusal, sayGoLive } from "./services/go-live-card.js";
import { imageMarkdown, seenImageDates, TicketImageError, type ticketImagesService } from "./services/ticket-images.js";
import { screenMismatchSites } from "./services/outside-site-mismatch.js";
import { openWorkflowReds } from "./services/ci-red-cards.js";
import { readZip, ZipReadError } from "./services/attachment-zip.js";
import { ceoPlanText } from "./services/ceo-plan.js";
import { planShown } from "./services/plan-refs.js";
import { AnswerError, APPROVE_PLAN, CEO_QUESTION_HANDOVER_MINUTES, KEEP_PLANNING, OPENING_WHY_MAX, OWNER_HANDS_HINT, OWNER_ONLY_KINDS, REPLACES_MAX, checkAsk, fillCardText, FIXES_LIVE_MAX, fixesLiveProblem, type DroppedOrderLink, type decisionsService } from "./services/decisions.js";
import { myOpenCards, myOpenCardsText, openQuestionCardsOnTicket, secondOpenCardRefusal } from "./services/second-open-card.js";
import { LINT_OVERRIDE_HELP, lintOverrideSchema } from "./services/lint-override.js";
import type { SelfDeployFacts } from "./services/steps.js";
import type { hostFactsService } from "./services/host-facts.js";
import { HOST_TOKEN_HELP } from "./services/owner-setup-check.js";
import { loadCompanyFacts } from "./services/company-facts.js";
import type { deviceProfilesService } from "./services/device-profiles.js";
import { askCheckNotes, checkOwnerAsk } from "./services/owner-answers.js";
import { relatedTicketsNote } from "./services/ticket-meaning.js";
import { clearsWhenToConditions, type ClearWhen } from "./services/alert-clearing.js";
import { EngagementError, type EngagementAction, type engagementsService } from "./services/engagements.js";
import { PAGE_DEFAULT } from "./services/list-page.js";
import { DeployError, liveTagOf, type deploysService } from "./services/deploys.js";
import { linkHold, releaseHold, type OwnerHold } from "./services/owner-holds.js";
import { RunError, runOriginQuery, type runsService } from "./services/runs.js";
import { batchSizeOfRun, wakeLines, wakeReasonOf, wakeSummary } from "./services/run-wakes.js";
import { repeatWatchRows } from "./services/run-repeat-watch.js";
import { workKindSpendFor } from "./services/work-kind-spend.js";
import { holdView } from "./services/review-holds.js";
import { cardIdInput, resolveCardId, resolveReplacedBy } from "./services/card-id.js";
import { openReviewLines } from "./services/review-kinds.js";
import { NOTHING_CHANGED, ReviewError, type reviewService } from "./services/review.js";
import type { notificationsService } from "./services/notifications.js";
import type { chaptersService } from "./services/chapters.js";
import { staleVersionMessage, startRefusal, WorkError, type workService } from "./services/work.js";
import { effectiveSize, notInPointsLeft, type planningService } from "./services/planning.js";
import { findMilestone, milestoneOfTicket, milestoneOut, sizeOut } from "./mcp-ticket-plan.js";
import { FeedbackError, type feedbackService } from "./services/feedback.js";
import { isSupportAgent } from "./services/feedback-wake.js";
import { acceptanceCriteriaSchema, afterMergeLint, criteriaForCard, criterionOverlap, criteriaText, criterionText, failedAfterMerge, isAfterMerge, missingVerdicts, optionVerdictsRefusal, pageClauseRefusal, readCriteria, runnerBlindRefusal, unreportedAfterMerge, type Criterion } from "@boss-man/shared";
import { TicketChatError, type ticketChatService } from "./services/ticket-chat.js";
import { COMPANY_LESSONS_SLUG, findSection, HISTORY_PAGE_MAX, missingPageNote, normalSlug, splitSections, WikiError, type wikiService } from "./services/wiki.js";
import { editLesson } from "./services/project-brief.js";
import { conversationLines } from "./services/ticket-chat.js";
import type { skillsService } from "./services/skills.js";
import { reviewTicketWriteRefusal, type skillProposalsService } from "./services/skill-proposals.js";
import { AgentError, currentAgents, type agentsService } from "./services/agents.js";
import { restoreSignoffCard, signoffHistory, signoffLine, signoffState } from "./services/signoff.js";
import type { paService } from "./services/pa.js";
import { SCRUM_MASTER_DUTY, type watchdogService } from "./services/watchdog.js";
import { runCapabilities } from "./services/run-capabilities.js";
import type { alertLadder } from "./services/alert-ladder.js";
import type { retroService } from "./services/retro.js";
import { sizingGuideText } from "./services/sizing.js";
import { getHold, WRAP_UP } from "./services/maintenance.js";
import { oldestCompany, serverCompany } from "./services/server-company.js";
import { ownerTextReceiptRefusal } from "./services/host-fact-gate.js";
import { ownerFactAnswered, ownerFactHeldLive, recordHeadLine, type GitTokenProbe, ownerSetupFacts, usesOwnerSetupToken } from "./services/owner-record.js";
import { formatPublishFailureWarning, isReleasePressCard, latestPublishFailure } from "./services/main-ci.js";
import { cleanSummary, SUMMARY_MAX } from "./services/phone-approve.js";
import { getStandingRules, STANDING_RULES_MAX, StandingRulesError } from "./services/standing-rules.js";
import { sectionPart, serverStatusSummary, type serverStatusService } from "./services/server-status.js";
import { ADDONS, type AddonFacts } from "./services/addons.js";
import { CAP, criteriaWarning, criterionArg, criterionAt, criterionLines, cut, fail, findProject, FIXES_LIVE_HELP, managerIn, REF, refsOf, stagingTexts, stagingWarning, STATES, text, thinTicketWarning, TREE_REASON, TREE_ROOT_LINE, treeRefusal, unbackedPromise, unbackedPromiseHeld, urgentHeldMessage, withNote, type Scope } from "./mcp-common.js";
import { registerClearCheck, registerScheduleCheck, registerTicketAdmin, registerTicketMoves } from "./mcp-tickets.js";
import { recordFaultPlan } from "./services/stuck-ledger.js";
import { registerAgentAdminTools } from "./mcp-agent-admin.js";
import { buildPaServer } from "./mcp-pa.js";
import type { launcherService } from "./services/launcher.js";
import { registerRetro, registerWatchdog } from "./mcp-watchdog.js";
import { traceCalls } from "./mcp-trace.js";
import { guardSecrets } from "./mcp-secret-guard.js";
import { offerByAudience, PROFILE_TOOLS, TOOL_AUDIENCE, toolRefusal, type ToolCaller } from "./mcp-audience.js";
import { registerBoard, registerListMyWork, registerNotes, registerRequestNote, registerRoadmap } from "./mcp-board.js";
import { registerDecisionTools } from "./mcp-decisions.js";
import { registerMergeLineExport } from "./mcp-merge-line.js";
import { registerSecurityAlert } from "./mcp-security-alert.js";
import { registerGithubReply } from "./mcp-github-reply.js";
import type { githubWatchService } from "./services/github-watch.js";
import type { fundingService } from "./services/funding.js";
import { holdsBranchTicket, registerFiguresReading } from "./mcp-figures.js";
import { registerPermissionReport } from "./mcp-permission-report.js";
import { registerOwnerAnswers } from "./mcp-owner-answers.js";
import { registerAgentSetup } from "./mcp-agent-setup.js";
import { registerCompanySettings } from "./mcp-company-settings.js";
import { registerModelPrices } from "./mcp-model-prices.js";
import type { ModelPrices } from "./services/model-prices.js";
import type { Embedder } from "./services/wiki-semantic.js";

export { TREE_REASON, TREE_ROOT_LINE };

export async function issueRunToken(db: Db, scope: Scope, ttlHours = 12): Promise<string> {
  const token = `bm_run_${randomBytes(32).toString("base64url")}`;
  // Test seam (BOS-4018): the test setup gives a made-up run id a live run row first, so most tests' tokens pass the
  // BOS-513 run-row check. It is a globalThis hook, not a vi.mock, so it also holds when the check lane shares a process
  // between test files (vitest's `isolate: false`), where a setup file's vi.mock is not re-applied to later files.
  await (globalThis as { __bossmanBeforeIssueRunToken?: (db: Db, scope: Scope) => Promise<void> }).__bossmanBeforeIssueRunToken?.(db, scope);
  await db.insert(runTokens).values({ tokenHash: hashToken(token), runId: scope.runId, companyId: scope.companyId, agentId: scope.agentId, expiresAt: new Date(Date.now() + ttlHours * 3_600_000) });
  return token;
}

/** A reply that asks the owner to do something: an imperative aimed at them, not a plain status report. */
const OWNER_ASK = /\b(please|you(?:'ll| will)? (?:need|have|must|should)|could you|would you|can you|when you(?:'ve| have)? |reply here|tell me (?:here|once|when)|let me know|confirm (?:that|once|when)|run (?:this|it|the|scripts)|apply (?:it|this|the|them)|do this|try again|revert|roll back)\b/i;

/**
 * After a ticket reply, say when the owner has to act but nothing on their queue asks them to (BOS-122):
 * the owner doesn't watch tickets, so a reply alone doesn't reach them. Returns null when no hint applies.
 */
async function ownerActionHint(db: Db, scope: Scope, ticketId: string, body: string): Promise<{ uncovered: boolean; message: string } | null> {
  if (!OWNER_ASK.test(body)) return null;
  // Covered means this ticket (BOS-1576): an open card that names it or that it waits on, or steps in its
  // ownerSetup (Boss Man raises their card at go-live). A card the agent raised about another ticket covers nothing here.
  const [t] = await db.select().from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
  if (t?.ownerSetup?.trim()) return null;
  if (await ticketHasOpenCard(db, ticketId)) return null;
  // A ticket owed the owner's sign-off whose card is missing: Boss Man raises the card itself rather than leave
  // the warning in the agent's run (BOS-503). Agents can't see decision state, so they couldn't act on it.
  const restored = t ? await restoreSignoffCard(db, t, "an agent's reply asked the owner to review it") : null;
  if (restored) return { uncovered: false, message: `This ticket passed every review and waits on the owner's sign-off, but its card was missing, so Boss Man raised it (card ${restored}). It is in the owner's Decisions and the board's Your review lane; you don't need to raise one.` };
  return { uncovered: true, message: "This reply asks the owner to do something, but no open decision covers it — the owner doesn't watch tickets, so this won't reach their queue or the Your review lane. Call raise_decision with blocksTicketId set to this ticket, with what you tried first and the steps they need. The reply is still posted." };
}
const QUOTES_URGENT = z.boolean().optional().describe("CEO only: send a message that uses the word urgent without marking a ticket urgent (it only quotes the word). Without it, a CEO message that calls a ticket urgent while its urgent flag is off is held: set the flag with update_ticket urgent true, or reword.");
/** The hold text when a CEO's message calls a ticket urgent while its flag is off (BOS-1375); null for anyone else or when nothing is wrong. */
async function ceoUrgentHold(db: Db, scope: Scope, body: string, ticketId: string | undefined): Promise<string | null> {
  if (!scope.agentId) return null;
  const [me] = await db.select({ role: agents.role }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId)));
  return me?.role === "ceo" ? urgentHeldMessage(db, scope.companyId, body, ticketId) : null;
}
/** What the CEO is told when a reply asking the owner to act is held (BOS-901). */
const OWNER_ASK_HELD = "Not posted. This reply asks the owner to do something, but no open card covers this ticket, and the owner only looks at their Decisions queue, so the ask would be lost. If they need to act now: call raise_decision with blocksTicketId set to this ticket (what you tried first, and the steps they need), then send the reply again. If the steps are for after this change goes live: put them in the ticket's ownerSetup (set_ticket_state); Boss Man raises a checked card for them at go-live, and the reply then posts. If the reply only reports status and asks nothing of the owner, send it again with notAnAsk set to true and it will post.";
export { cut };
const OUTLINE_OVER = 8000;

/**
 * What a raiser is told when it puts a card in front of the owner for a merged ticket's live check (BOS-963).
 * The answer records against the after-merge criterion the card names (by number or text via `criterion`)
 * or, failing that, one named in its own question or options; a card worded its own way settles nothing and
 * the ticket can never close on it, so say so now, not after three answers. Empty when the ticket is
 * unmerged, has no after-merge checks left, or the card settles one.
 */
async function afterMergeCardNote(db: Db, ticketId: string, question: string, options: readonly string[], criterionIndexes?: number[]): Promise<string> {
  const [t] = await db.select({ criteria: tickets.acceptanceCriteria, note: tickets.stateNote, merged: tickets.mergeCommit }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t?.merged) return "";
  const criteria = readCriteria(t.criteria);
  const waiting = unreportedAfterMerge(criteria, t.note);
  if (!waiting.length) return "";
  if (criterionIndexes?.length) return "";
  if (criteriaForCard(criteria, question, options).length) return "";
  const said = `${question}\n${options.join("\n")}`;
  const closest = waiting.flatMap((text) => criteria.flatMap((c) => (criterionText(c) === text ? [{ text, hit: criterionOverlap(text, said) }] : []))).sort((a, b) => b.hit - a.hit)[0];
  const named = closest ? ` The closest is "${closest.text}" (${closest.hit ? `${closest.hit} of its words` : "none of its words"} in this card).` : "";
  const list = waiting.map((w) => `"${w}"`).join(", ");
  return `Heads up: this ticket is merged and still has after-merge checks unreported (${list}), and this card names none of them in its question or options, so the owner's answer won't record one and the ticket can't close on it.${named} Raise the card with criterion set to the check's number or its exact text, or ask about it in the criterion's own words, and withdraw this one if it was meant to settle the check.`;
}

export type McpHooks = {
  onTicketDone?: (ticketId: string, causedByRunId: string) => Promise<unknown>;
  onTicketReview?: (ticketId: string, byAgentId: string | null, causedByRunId: string) => Promise<unknown>;
  nudge?: (input: { runId: string; fromAgentId: string; to: string; ticketId?: string | null; why: string }) => Promise<{ ok: true; delivered: string } | { ok: false; error: string }>;
  /** Wakes an agent, e.g. the CEO for a note request. */
  wake?: (agentId: string, input: { reason: string; note: string; ticketId?: string | null; causedByRunId?: string | null; priority?: number }) => Promise<unknown>;
  /** A run with no ticket touched one: record it as the run's ticket so the Runs list shows it (BOS-254). */
  onRunTicket?: (ticketId: string, runId: string) => Promise<unknown>;
  /** BOS-4743: a held ticket was marked urgent or as a live fix: re-check its same-files hold now. */
  reconsiderPriorityHold?: (ticketId: string) => Promise<unknown>;
  /** Where a swallowed side-record failure (such as a failed noCodeChangeReason write) is logged. */
  log?: (message: string) => void;
};

/** The ticket row for an agent, with its state note shown with its age (R85). */
/** The first 8 characters of a ticket's id, as the web app and wiki show it (BOS-435). */
const ID_PREFIX = /^[0-9a-f]{8}$/i;

export type Services = {
  decisions: ReturnType<typeof decisionsService>;
  engagements: ReturnType<typeof engagementsService>;
  deploys: ReturnType<typeof deploysService>;
  runs: ReturnType<typeof runsService>;
  review: ReturnType<typeof reviewService>;
  notes: ReturnType<typeof notificationsService>;
  chapters: ReturnType<typeof chaptersService>;
  work: ReturnType<typeof workService>;
  /** The roadmap's own status rule and plan line (BOS-2627), so the roadmap tool lists what the owner's page shows. */
  planning: ReturnType<typeof planningService>;
  feedback: ReturnType<typeof feedbackService>;
  ticketChat: ReturnType<typeof ticketChatService>;
  wiki: ReturnType<typeof wikiService>;
  skills: ReturnType<typeof skillsService>;
  skillProposals: ReturnType<typeof skillProposalsService>;
  agents: ReturnType<typeof agentsService>;
  pa: ReturnType<typeof paService>;
  images: ReturnType<typeof ticketImagesService>;
  watchdog: ReturnType<typeof watchdogService>;
  alerts: ReturnType<typeof alertLadder>;
  retro: ReturnType<typeof retroService>;
  serverStatus: ReturnType<typeof serverStatusService>;
  launcher: ReturnType<typeof launcherService>;
  /** The funding service, for figures_reading (BOS-4579). */
  funding: ReturnType<typeof fundingService>;
  /** The server clock, for readings that pin a window (BOS-4579); absent: the real clock. */
  now?: () => Date;
  /** request_check (DR-003, BOS-316); absent where the queue is not wired. */
  checkRequests?: ReturnType<typeof checkRequestService>;
  /** What each host recorded about itself (BOS-427), for the owner-card lint's R6. */
  hostFacts: ReturnType<typeof hostFactsService>;
  /** The owner's measured screens (BOS-641), so a layout ticket is checked at the real device. */
  deviceProfiles: ReturnType<typeof deviceProfilesService>;
  /** Add-on facts for server_status and the card lint's R9 (addons.ts, DR-023). Absent: R9 is not checked. */
  addons?: () => Promise<AddonFacts>;
  /** Facts for the card lint's R15 (DR-036): whether Boss Man raises its own update card, and its commit. Absent: R15 is not checked. */
  selfDeployCards?: () => Promise<SelfDeployFacts>;
  /** BOS-2616: offers the card a released hold frees and says what really happened (self-deploy afterHoldRelease); null keeps release_hold's own words. Absent: those words alone. */
  afterHoldRelease?: (hold: OwnerHold) => Promise<string | null>;
  /** The company's embedder for owner-answer meaning search (BOS-1593); absent or null: word search alone. */
  ownerAnswerEmbedder?: (companyId: string) => Promise<Embedder | null>;
  /** BOS-3485: the CEO's `model_prices` tool decides a held price; absent where model prices are not wired. */
  modelPrices?: Pick<ModelPrices, "listHeld" | "decideHeld">;
  /** The company's embedder for meaning search over tickets and the CEO's advice (BOS-2116); absent or null: word search alone. */
  ticketEmbedder?: (companyId: string) => Promise<Embedder | null>;
  /** security_alert (BOS-1931) and github_reply (BOS-1933): the GitHub watcher's service, which makes the GitHub call; absent: the tools aren't registered. */
  githubWatch?: ReturnType<typeof githubWatchService>;
  /** Live read of whether the git token can read GitHub Actions (R34); absent where there is no git host. */
  gitTokenProbe?: GitTokenProbe;
};

/**
 * The Scrum Master's tools (BOS-58): reads, ticket_reply, and the watchdog tool with its few
 * actions. Nothing that changes a ticket's state, risk, priority or work is ever registered, so
 * the Scrum Master can't close, cancel or re-rate a ticket however it is asked to.
 */
const SCRUM_MASTER_TOOLS: ReadonlySet<string> = PROFILE_TOOLS.scrumMaster;

/** Registers only the named tools on this server; the wiki among them is read-only. */
const FEATURE_PAGE = 60;

/** One page of the agents' feature list: non-declined, best priority first, narrowed by q, with the total and range so a cut is never silent. */
function pageFeatures<T extends { status: string; priority: number; title: string; description?: string | null }>(rows: T[], q: string | undefined, offset: number | undefined, status?: string) {
  const needle = q?.trim().toLowerCase();
  // status: "open" = not released or declined; one exact status; "all" or nothing = today's list (declined left out).
  const keep = (s: string) => (!status || status === "all" ? s !== "declined" : status === "open" ? s !== "released" && s !== "declined" : s === status);
  const matching = rows
    .filter((f) => keep(f.status))
    .filter((f) => !needle || f.title.toLowerCase().includes(needle) || (f.description ?? "").toLowerCase().includes(needle))
    .sort((a, b) => b.priority - a.priority);
  const start = Math.max(0, offset ?? 0);
  const page = matching.slice(start, start + FEATURE_PAGE);
  const to = start + page.length;
  const range = { total: matching.length, from: page.length ? start + 1 : 0, to, ...(to < matching.length ? { more: `continue with offset=${to}` } : {}) };
  return { page, range };
}

function restrictTo(server: McpServer, only: ReadonlySet<string>) {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: never, cb: (input: { action?: string }, extra: never) => Promise<unknown>) => {
    if (!only.has(name)) return undefined;
    if (name !== "wiki") return register(name, config, cb as never);
    return register(name, config, (async (input: { action?: string }, extra: never) => (input.action === "list" || input.action === "read" ? cb(input, extra) : fail("You can only read the wiki."))) as never);
  }) as never;
}

function buildServer(db: Db, services: Services, scope: Scope, hooks: McpHooks, only?: ReadonlySet<string>, retroAgent = false, withServerStatus = true, who: ToolCaller = null) {
  // BOS-2731: an agent's text for the wiki, tickets, replies and cards is refused if it holds a secret. Wrapped first so every registrar below is covered.
  // BOS-3722: then the caller's tool table (mcp-audience.ts): what it may not use is not listed, and a call to it gets the table's refusal.
  const server = offerByAudience(guardSecrets(new McpServer({ name: "bossman", version: "0.1.0" })), who);
  if (only) restrictTo(server, only);
  if (only === SCRUM_MASTER_TOOLS) {
    registerBoard(server, db, scope);
    registerWatchdog(server, services.watchdog, services.alerts, scope);
  }
  if (retroAgent) registerRetro(server, services.retro, scope);
  registerRunTools(server, db, services, scope, hooks, undefined, withServerStatus);
  registerRoadmap(server, db, services.work, services.planning, services.decisions, scope);
  registerTicketMoves(server, db, { review: services.review, work: services.work, feedback: services.feedback, skillProposals: services.skillProposals, hostFacts: services.hostFacts, checkRequests: services.checkRequests }, scope, hooks, false);
  registerSharedTools(server, db, { notes: services.notes, wiki: services.wiki, skills: services.skills, skillProposals: services.skillProposals, review: services.review, agents: services.agents, launcher: services.launcher }, scope, hooks.wake);
  registerViewImage(server, services.images, scope);
  registerNotes(server, db, scope, false, { ticketChat: services.ticketChat });
  registerRequestNote(server, db, scope, hooks);
  registerListMyWork(server, db, scope);
  registerMergeLineExport(server, db, scope);
  registerSecurityAlert(server, db, services.githubWatch, scope);
  registerGithubReply(server, services.githubWatch, scope);
  registerPermissionReport(server, db, scope);
  registerCompanySettings(server, db, scope);
  if (services.modelPrices) registerModelPrices(server, db, services.modelPrices, scope);
  registerOwnerAnswers(server, db, scope, services.ownerAnswerEmbedder);
  registerAgentSetup(server, db, scope);
  registerFiguresReading(server, db, { funding: services.funding, now: services.now, readDiff: (ticketId, companyId) => services.review.diff(ticketId, companyId) }, scope);
  return server;
}

/**
 * BOS-2555: this agent raised a card that asked the owner for information, and it is still owed the result because the owner
 * has answered. Posts the reply into the owner's chat too, so a status-only result reaches them there, not only on the ticket.
 * BOS-2594: any other posted reply from the raiser or the CEO, inside the 24 h after that result, is mirrored there too (a
 * correction may read as an ask, so notAnAsk is not required for that; a held ask never gets here).
 */
async function reportInfoResult(db: Db, notes: Services["notes"], scope: Scope, ticketId: string, text: string, notAnAsk: boolean, closes: boolean): Promise<void> {
  if (!scope.agentId) return;
  const input = { companyId: scope.companyId, ticketId, agentId: scope.agentId, text, closes };
  const deps = { notify: (n: Parameters<Services["notes"]["notify"]>[0]) => notes.notify(n) };
  if (notAnAsk && (await noteResultReported(db, input, deps).catch(() => false))) return;
  await mirrorLaterReply(db, input, deps).catch(() => false);
}

/**
 * The tools a ticket run has beyond the shared reads and the board (which both a run and the
 * owner chat register): handing out and moving tickets, decisions, engagements, deploys, runs,
 * notifications, review and the rest. Both buildServer and buildChatServer call it, so the CEO
 * has the same set in its chat as in its runs (BOS-224). Chat skips create_ticket and nudge,
 * which it has its own version of, and only the CEO's chat registers these tools at all.
 */
function registerRunTools(server: McpServer, db: Db, { decisions, engagements, deploys, runs, review, notes, chapters, work, feedback, ticketChat, wiki, skills, skillProposals, agents: team, pa, images, watchdog, alerts, retro, serverStatus, hostFacts, deviceProfiles, addons, selfDeployCards, afterHoldRelease, checkRequests, ownerAnswerEmbedder, ticketEmbedder, gitTokenProbe }: Services, scope: Scope, hooks: McpHooks, skip?: ReadonlySet<string>, withServerStatus = true) {
  const originalRegister = server.registerTool.bind(server);
  if (skip?.size) server.registerTool = ((name: string, config: never, cb: never) => (skip.has(name) ? undefined : originalRegister(name, config, cb))) as never;
  const resolveProject = (project?: string) => findProject(db, scope, project);
  const outsideTree = (ticketId: string | undefined) => treeRefusal(db, scope, ticketId);
  // A run that had no ticket now works on one: say so on the run (BOS-254). Never blocks the tool.
  const noteRunTicket = (ticketId: string) => (scope.agentId ? Promise.resolve(hooks.onRunTicket?.(ticketId, scope.runId)).catch(() => undefined) : undefined);

  async function isManager() {
    const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
    return me?.role === "ceo" || me?.role === "manager";
  }

  registerTicketAdmin(server, db, { work, engagements, feedback, hostFacts, review, ticketEmbedder }, scope, hooks);

  server.registerTool(
    "sizing_guide",
    {
      description: "Before create_ticket: finished tickets of each size (1, 2, 3, 5, 8) with their real time, cost and send-backs, the typical figures per role, and the company's sizing playbook if it has one. Size a new task by comparing it with these.",
      inputSchema: {},
    },
    async () => text(await sizingGuideText(db, scope.companyId)),
  );

  server.registerTool(
    "attach_image",
    {
      description:
        "Attach an image you saved while working, such as a test screenshot, to a ticket so the owner sees it on the ticket. Save it where you work (e.g. agent-browser screenshot shots/step-2.png) and give that path; PNG, JPEG or WebP up to 5 MB. The ticket can be its id or its reference (e.g. HOL-12). Add a caption saying what it shows. The reply gives the image's Markdown, ![caption](/api/ticket-images/ID): paste it into a wiki page (wiki write) and the owner sees the picture inline, so put a report's images in the page. Any ticket image can be used this way again, without re-uploading. Never commit images to the repo.",
      inputSchema: { ticketId: z.string().max(40), path: z.string().min(1).max(500), caption: z.string().max(500).optional() },
    },
    async ({ ticketId: given, path, caption }) => {
      const byRef = REF.exec(given);
      const ticketId = byRef ? (await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, scope.companyId), eq(tickets.number, Number(byRef[1])))))[0]?.id : given;
      if (!ticketId || !z.string().uuid().safeParse(ticketId).success) return fail(`No ticket ${given} in your company.`);
      const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, ticketId, scope.agentId);
      if (reviewWrite) return fail(reviewWrite);
      try {
        const id = await images.attach(scope.companyId, { ticketId, path, caption, agentId: scope.agentId });
        return text(`Attached ${path} to the ticket. To show it in a wiki page, write: ${imageMarkdown(caption?.replace(/[\][()\n\r]/g, "") || path, id)}`);
      } catch (err) {
        if (err instanceof TicketImageError) return fail(err.message);
        throw err;
      }
    },
  );

  registerScheduleCheck(server, db, { work, review }, scope, hooks);

  // DR-085 (BOS-3245): the fixer's answer to a stuck-work fault card. The decisions tool is the CEO's, and the fixer is usually a worker.
  server.registerTool(
    "fault",
    {
      description:
        "Answer a stuck-work fault Boss Man raised to you (its wake names the fault id). Usually you just do the work: the wake says what closes the fault, and it then closes by itself. If your run ends with the fault still open and no plan filed, it goes to the CEO at once, unless the wake says the fault may still be open when your run ends. When it can't be done now, action plan says what you will do and by when (at most 24 hours ahead); that time becomes the fault's deadline, and if it is still stuck then, it goes to the CEO. Only the agent the fault is with now can answer.",
      inputSchema: { action: z.enum(["plan"]), id: z.string().uuid(), plan: z.string().min(1).max(500), by: z.string().datetime({ offset: true }) },
    },
    async ({ id, plan, by }) => {
      if (!scope.agentId) return fail("Only an agent can answer a fault.");
      const refused = await recordFaultPlan(db, { companyId: scope.companyId, agentId: scope.agentId, decisionId: id, plan, by: new Date(by), now: new Date() });
      return refused ? fail(refused) : text(`Recorded. The fault's deadline is now ${by}; if it is still stuck then, it goes to the CEO.`);
    },
  );

  server.registerTool(
    "request_check",
    {
      description:
        "Ask for a check of your ticket to be run for you by the runner, outside your session, so it survives the end of your run and nobody can stop it. Use it for a check in the middle of the work. " + HOW_TO_RUN_CHECK + " ticketId; scope quick (default: the quick check of what your branch changed) or full (only after the merge gate has bounced the ticket twice, or for a change to check-all.sh or the test setup). Commit first: the check runs on your latest commit. It queues behind merge checks. You are woken with the result: end your turn or do other work, and do not poll or run your own loop. Only the ticket's assignee can use it while the ticket is in progress or in review. The merge gate runs its own check per merge attempt: the full check for high and critical tickets, the quick check for the rest.",
      inputSchema: { ticketId: z.string().uuid(), scope: z.enum(["quick", "full"]).optional(), ciNotApplicable: z.string().max(500).optional().describe("Only when your branch changes .github/workflows/ or image files: GitHub's own CI jobs then run before review and the move to review waits for them to pass. If they truly don't apply, give the reason here instead (it is shown on the ticket).") },
    },
    async ({ ticketId, scope: checkScope, ciNotApplicable }) => {
      if (!scope.agentId) return fail("Only an agent can ask for a check.");
      if (!checkRequests) return fail("The check queue is not available on this server.");
      try {
        const msg = await checkRequests.request({ companyId: scope.companyId, agentId: scope.agentId, ticketId, scope: checkScope, ciNotApplicable });
        await noteRunTicket(ticketId);
        return text(msg);
      } catch (err) {
        if (err instanceof CheckRequestError) return fail(err.message);
        throw err;
      }
    },
  );

  registerClearCheck(server, { work }, scope);


  server.registerTool(
    "ticket_reply",
    {
      description: "Write on a ticket's conversation, where the owner talks to the agents working it. Use it to answer the owner's messages there, or to tell them something about the ticket. Name a wiki page as [[slug]] so the owner can open it with one click. For anything you need the owner to decide or do (including closing a ticket you can't), use raise_decision with blocksTicketId instead: a reply doesn't reach their queue or the Your review lane on the board. Ask the owner only after you have tried every way to do it yourself. A reply that asks the owner to act is not posted until an open decision on this ticket covers it (or, for steps after go-live, the ticket's ownerSetup is set); a status-only reply that trips this can be sent again with notAnAsk true. Promise check (BOS-3550, any agent BOS-4524): a reply that promises later work (\"I'll make sure…\", \"a follow-up will…\", \"I'll file…\") is not posted unless this run created a ticket or the reply names one (BOS-n); a reply that only looks like a promise can be sent again with notAPromise true. The owner is not a developer: start with 1 to 3 plain sentences (what changed for them and whether they need to do anything), then a line \"Details:\" followed by the technical report (files, commits, tests).",
      inputSchema: { ticketId: z.string().uuid(), text: z.string().min(1).max(8000), notAnAsk: z.boolean().optional().describe("Send a reply that only reports status and asks nothing of the owner, even though its wording looks like an ask. Without it, a reply that asks the owner to act is held (not posted) until an open decision on this ticket covers it."), quotesUrgent: QUOTES_URGENT, notAPromise: z.boolean().optional().describe("Send a reply that does not promise later work, even though its wording looks like a promise (a description, a quote, something already done). Without it, any agent's reply that promises follow-up work is held until this run has created a ticket or the reply names one."), closesOwnerLoop: z.boolean().optional().describe("After the owner answered a card about this ticket and had its result, your later replies here (and the CEO's) go into their chat for 24 hours, corrections included. Set this on the last word once the matter is settled: it is posted there too, then later replies stay on the ticket.") },
    },
    async ({ ticketId, text: body, notAnAsk, quotesUrgent, notAPromise, closesOwnerLoop }) => {
      // BOS-3695: the settled-facts lint over the reply too, before it posts: the next wrong line is often written here.
      const settledText = settledFactRefusal([body], { how: "ticket" });
      if (settledText) return fail(settledText);
      const urgentHold = quotesUrgent === true ? null : await ceoUrgentHold(db, scope, body, ticketId);
      if (urgentHold) return fail(urgentHold);
      // BOS-3550/BOS-4524: any agent's promise of later work is held until this run created a ticket for it or the reply names one.
      const promise = notAPromise === true ? null : await unbackedPromise(db, scope, body);
      if (promise) return fail(unbackedPromiseHeld(promise));
      const factHold = await ownerFactHeldLive(db, scope.companyId, gitTokenProbe, [body]); // BOS-1596, R34
      if (factHold) return fail(factHold);
      const receiptHold = ownerTextReceiptRefusal(body); // BOS-2741 (R2)
      if (receiptHold) return fail(receiptHold);
      // Any agent's owner-ask is held, not posted, until a card covers it (BOS-901 for the CEO, BOS-1576 for everyone):
      // a hint after posting reaches only the writer, so the ask never got to the owner. notAnAsk lets a status reply through.
      // R53 (BOS-2084): a reply that names another ticket's open owner card is held for every agent, notAnAsk or not.
      if (scope.agentId && (await otherTicketCardsNamed(db, scope.companyId, ticketId, body)).length) return fail(OTHER_CARD_HELD);
      let hint: { uncovered: boolean; message: string } | null = null;
      if (scope.agentId && !notAnAsk) {
        hint = await ownerActionHint(db, scope, ticketId, body);
        if (hint?.uncovered) return fail(OWNER_ASK_HELD);
      }
      try {
        await ticketChat.agentSays({ companyId: scope.companyId, ticketId, agentId: scope.agentId, runId: scope.runId, text: body });
      } catch (err) {
        if (err instanceof TicketChatError) return fail(err.message);
        throw err;
      }
      await noteRunTicket(ticketId);
      const [t] = await db.select({ title: tickets.title, watcher: tickets.watcherAgentId, companyId: tickets.companyId, mergeCommit: tickets.mergeCommit, touchesRunner: tickets.touchesRunner, liveMarkedAt: tickets.liveMarkedAt }).from(tickets).where(eq(tickets.id, ticketId));
      const notLiveWarning = t ? await liveClaimWarning(db, t, body, () => review.branchHasLaterCommits(ticketId, scope.companyId)) : null;
      // A watcher's report reads as a status update (R80).
      const title = t?.watcher && t.watcher === scope.agentId ? `Status: "${t.title}"` : `Reply on "${t?.title ?? "a ticket"}"`;
      await notes.notify({ companyId: scope.companyId, agentId: scope.agentId, level: "note", title, body, link: `#/tickets/${ticketId}` });
      // BOS-2555: a status-only reply that is the result of a card asking the owner for information goes into their chat too;
      // BOS-2594: so does a later correction or update on that card's ticket, for 24 h or until closesOwnerLoop.
      await reportInfoResult(db, notes, scope, ticketId, body, notAnAsk === true, closesOwnerLoop === true);
      // A reply that asks the owner to act doesn't reach their queue (BOS-122). Say so in the result so the
      // agent's next turn raises a decision; the reply still posts, so a status update isn't blocked.
      // (Held above for agents; this is only the raised-sign-off-card message, or the owner's own reply.)
      if (!scope.agentId || notAnAsk) hint = null;
      else hint ??= await ownerActionHint(db, scope, ticketId, body);
      const links = await missingPageNote(db, scope.companyId, body);
      return text(`Posted on the ticket's conversation.${links ? `\n\n${links}` : ""}${hint ? `\n\n${hint.message}` : ""}${notLiveWarning ? `\n\n${notLiveWarning}` : ""}`);
    },
  );

  server.registerTool(
    "nudge",
    {
      description: NUDGE_DESCRIPTION,
      inputSchema: NUDGE_INPUT,
    },
    async ({ agent, ticketId, why, quotesUrgent }) => {
      if (!scope.agentId || !hooks.nudge) return fail("Only an agent's run can nudge.");
      const out = ticketId ? await outsideTree(ticketId) : null;
      if (out) return fail(out);
      const urgentHold = quotesUrgent === true ? null : await ceoUrgentHold(db, scope, why, ticketId);
      if (urgentHold) return fail(urgentHold);
      const r = await hooks.nudge({ runId: scope.runId, fromAgentId: scope.agentId, to: agent, ticketId, why });
      return r.ok ? text(`Nudged: ${r.delivered}.${await wipQueuedNote(db, ticketId)}`) : fail(r.error);
    },
  );

  server.registerTool(
    "raise_decision",
    {
      description: "Ask the owner to decide or do something only they can. Your CEO answers a plain team question first (close it or keep it? split this? wait or go ahead?), and it reaches the owner only after 60 minutes unanswered. The card stays with the owner at once only when you set ownerOnly (secret, money, host, signoff, owner_choice with ownerOnlyWhy, owner_setup), set ownerMustDo, or give steps; Boss Man never guesses this from your wording. Always give your recommended answer, which must be one of the options, and recommendedWhy: one line saying why you recommend it (the owner reads it as \"Why (<your name>'s view): …\" under the recommended button; a card with two or more buttons is refused without it). If the card is about a ticket, pass its ID as blocksTicketId: work not yet handed in waits for the answer, and the card shows in the owner's Your review lane. A ticket in review is not held by it: once its reviews (and the owner's sign-off, where needed) pass, it merges whatever cards are open on it. Only if the code must not go in until this is answered, also pass holdsMerge: true; the Merge queue then names this card as what holds the merge. Never set it for an owner to-do, a setting or a check that can wait until after the merge. triedFirst is required: what you already tried yourself, and why an agent can't do it (no host access, a secret only the owner can grant, owner sign-off); a vague or empty one is refused. Set ownerMustDo to true when the owner has to do something (run, click, grant, check); then steps is required: short numbered steps in plain words with exact paths in the app (for example Settings → Server and runner → Updates → Build and update runners), ending with how to undo it. Prefer pointing to a button in the app over host commands. The owner is not a developer. The card links to the ticket it blocks and to any ticket you name in the text (like BOS-70), so you needn't paste a URL; a link is background only, and each step must be complete on its own. Steps are checked when the card is raised (BOS-417): one that points to another document (\"follow docs/06\", a .md file, \"see the guide\", \"with changes\", \"as before\"), uses a shell variable like $X that no step up to there sets (inline X=1 cmd counts), has a command that isn't copy-safe (a placeholder like <host-ip> or YOUR_KEY, a prompt character, more than one line, trailing punctuation) or has an unfilled {{token}} is refused, saying which step and why. Put each command in its own fenced \`\`\`sh block. Each fence line must say where the command runs and as which account: sh host=\"<name>\" as=\"root\" or as=\"login\". For the command that runs on the server Boss Man itself runs on, write host=\"{{host}}\": Boss Man fills it with the name the host deployer reports (the same name server_status gives as the host), so never an old name from memory, an old runbook or a compose file, as the owner would be sent to a machine that no longer runs Boss Man. A card that names another host is refused and names the one Boss Man has on record; leave the host out and Boss Man fills in the reported name; with no host report yet {{host}} is refused and a named host is raised unconfirmed. A card that sets up a new host Boss Man has no record for yet passes newHost with that name; an agent's card naming one is kept with the CEO to confirm and reissue, and only that one name may be unrecorded on the card. A step that relies on an add-on (Tailscale: tailscale, ts.net, tailnet; ntfy: ntfy, test push, test notification, phone notification; Penpot: penpot) that server_status records as not set up, stopped or waiting for a login is refused, and one whose state is unknown is flagged; on the card that sets an add-on up, pass setsUp with its name so its own steps aren't refused; that card then closes by itself (and frees the ticket it blocks) once Boss Man sees the add-on working after the card was raised, so you need not withdraw it. A command that waits for typed input (read, read -p, sudo -S, passwd, ssh-keygen without -N, docker login without --password-stdin) is refused: give the value in the command, or for a secret an editor step naming the exact line or Boss Man's Secrets screen. So is a pager (psql without -P pager=off, git log/diff/show without --no-pager, systemctl status or journalctl without --no-pager, less, more, man), a database or container-shell prompt the owner would type into (psql with no -c, docker exec -it … bash; use psql -P pager=off -c \"…\"), and a command that never returns by itself (docker stats without --no-stream, docker logs -f, tail -f, watch, top, ping without -c); none of these can be overridden. A command block that prints nothing when it works (only assignments, cd, export, or cp/mv/install/mkdir/chmod/chown/ln/touch/rm without -v) must say so in its sentence (\"This prints nothing.\") or show the result (D=$(…); echo \"$D\"). Steps with a host command (docker, docker compose, systemctl, tailscale, chown, chmod, anything naming .env) need proof (DR-024): \"rehearsed <script> @ <commit>\" when the CI rehearsal under scripts/rehearse/ passed on that commit, or \"not rehearsed: <what hasn't been tried and why>\", and then the last step must be a look-only check (docker compose ps, docker logs, tailscale status, curl...) saying what to paste back. The card shows the proof as a banner. The CEO may pass lintOverride with a reason the owner reads, except for copy-safety, unfilled tokens, and typed input, pagers and commands that never return. Before asking, call owner_answers to check whether the owner already decided it. If the owner already answered this in the last 30 days (on any card in the company, in chat, in a ticket message or in a correction kept as a note), the call is refused and quotes their answer; close but different earlier answers are listed in the result; pass stillNeeded saying what changed if it really must be asked again. A question Boss Man's own record answers (whether the phone reaches the public address, repo.probe or a failing host check, whether an add-on is running, whether a public address is saved) is refused with the recorded value and when it was recorded; if you believe the record is wrong, pass stillNeeded saying why, and the card goes to the CEO first with the record line at its head. A record too old to vouch for lets the card through, to the CEO first, with that line. approveSummary (optional, one line, up to 120 characters, plain text) says what choosing your recommended option does, e.g. \"Use deSEC for DNS on the website\": with it, the owner's phone notification can offer an Approve button that answers with your recommended option. Approve is offered only on a plain question with 2 to 4 options and no blocksTicketId, steps, ownerMustDo, stillNeeded, goLive, setsUp or doAfter, so write the summary so it can be approved without opening the card. When the card is how the owner checks a merged ticket's after-merge acceptance criterion, pass criterion with that check's number (as listed on the ticket, 1-based) or its exact text: the owner's answer then records that criterion's pass or fail however the card is worded, and the ticket can close on it. With criterion you must also pass optionVerdicts (BOS-1155): an object giving every option's exact text one of \"pass\" (choosing it means the check passed), \"fail\" (it failed) or \"none\" (it says nothing about the check, e.g. \"Keep it open\"), e.g. {\"Close it on the tests\": \"pass\", \"It failed\": \"fail\", \"Ask me later\": \"none\"}. The card is refused without it. Boss Man records a verdict only from that map (a typed one-word pass or fail also counts); it never guesses from the option's words or from which option you recommended. A later pass or fail you report for the criterion in your state note replaces the card's. Without criterion the card records no verdict, and the tool tells you when it names a check. clearsWhen (BOS-1161): name what makes the card moot so Boss Man closes it by itself and records why, any one of: ticketMerged (ticket id), ticketDone (ticket id), runnerRebuilt (true: the runner image changes from what it is now) or serverHasCommit (sha of a merged commit: the running server contains it). Use it for a card like \"shall I wait for the runner rebuild?\". Boss Man also closes a card by itself when its ticket is finished or merged, or a plan card's work is already built or its plan approved on another card. Any other card is never closed on a guess and is not hidden when something it depends on changes: it keeps its route (CEO first, then the owner), so withdraw it yourself (withdraw_decision) when your work makes it moot. replaces (a question card you raised, or a list of up to 10 of them) raises this card as the corrected version and closes the old ones as superseded; use the list when you reworded a card more than once, so every earlier version closes in one call. BOS-3181: when you already have an open question card on blocksTicketId, a new one is refused unless it passes replaces (the open card's id: this one corrects it) or alsoOpen (at least 20 characters on why both are needed); the refusal lists each open card with its id, first line, age and where it sits. Reword a card with replaces, never by raising another.",
      // Ordering (BOS-551): when this card must come before or after another owner card, pass doAfter/doBefore
      // (the other card's id and a short label) so the owner's queue numbers them and says which to do first.
      inputSchema: {
        // BOS-1193: the open question card this one corrects. Created and the old one closed as superseded in one call.
        // BOS-3183: one card, or a list (up to REPLACES_MAX) so one corrected card closes all earlier versions.
        replaces: z.union([cardIdInput(), z.array(cardIdInput()).min(1).max(REPLACES_MAX)]).optional(),
        // BOS-3181: when you already have an open question card on this ticket, say why a second one is needed.
        alsoOpen: z.string().max(500).optional().describe("Needed only when you already have an open question card on blocksTicketId and this is a different question, not a correction of it: at least 20 characters on why both cards are needed. For a corrected or reworded card, use replaces instead."),
        // BOS-1318: the only reasons a card stays on the owner's queue without steps. Without one (and without ownerMustDo or steps) the CEO takes it first.
        ownerOnly: z.enum(OWNER_ONLY_KINDS).optional().describe("Only for a card that really needs the owner: secret, money, host (a host step or runner rebuild), signoff, owner_choice (product direction or scope the owner kept for themselves; needs ownerOnlyWhy) or owner_setup. Without it, and without ownerMustDo or steps, your CEO answers the card first."),
        ownerOnlyWhy: z.string().max(200).optional().describe("One line on why this choice is the owner's; required with ownerOnly owner_choice."),
        question: z.string().min(1).max(1000),
        options: z.array(z.string().min(1).max(200)).min(2).max(6),
        recommended: z.string(),
        recommendedWhy: z.string().max(300).describe("One line (at most 160 characters) saying why you recommend your answer. Required on any card with two or more buttons; the owner reads it as \"Why (<your name>'s view): …\" under the recommended button."),
        blocksTicketId: z.string().uuid().optional(),
        // BOS-1591: every other ticket that waits on this same answer is held by this one card, so one answer releases them all.
        alsoBlocks: z.array(z.string().uuid()).max(10).optional().describe("Other tickets (ids) that wait on this same answer. The card holds them too, and the owner's one answer releases and wakes every one. Use it instead of a second card, and instead of a note that says a ticket waits for this."),
        // BOS-1078: the card holds blocksTicketId's merge until it is answered. Without it, an approved ticket merges past it.
        holdsMerge: z.boolean().optional(),
        triedFirst: z.string().max(1000),
        ownerMustDo: z.boolean().optional(),
        steps: z.array(z.string().min(1).max(500)).max(12).optional().describe(`The owner's steps, one per item. ${HOST_TOKEN_HELP} A vague host step (".env" with no path, "restart the add-on" with no command or Settings → path) is refused (R17). A step on someone else's website (a URL not on this server, or a vendor console such as Cloudflare or GitHub) must say where its clicks came from (R19): "seen: <ticket image id>" for a screenshot under 30 days old, or "not seen: <doc URL>, <YYYY-MM-DD>"; a card with a not-seen step must also offer the option "My screen looks different (I'll attach a screenshot)". Such a card opens with a checkpoint step naming something concrete the owner will see ('You should see "holidayhours" listed'), and offers that option as the stop. For 30 days after a site's docs didn't match the owner's screen, a not-seen step for that site is refused: ask the owner for one screenshot of their starting page first and use seen:. A step naming a button, link or field on an outside site, or citing a screenshot, must also quote the exact words seen on the page or image with that date (R19d); if nobody on our side can open the page, say so on the card's first line, make step 1 ask the owner for a screenshot of the first screen, and leave out steps for later screens until then.`),
        stillNeeded: z.string().max(500).optional(),
        // R38: a card that asks the owner to put something live (publish, deploy, release, go live, production).
        goLive: z.boolean().optional().describe("Set true when the card asks the owner to put something live (publish, deploy, release, go live, production). With blocksTicketId it is refused while that ticket's before-merge checks are unreported or a page clause lacks its cited screenshot. Needs rollback. Not for Boss Man's own server deploy cards."),
        rollback: z.string().max(500).optional().describe("Required with goLive: the exact undo, starting \"tested: <when, how>\" or \"not tested: <docs URL>\". A not-tested undo shows the owner \"not tried yet\"; \"in seconds\" or \"instant\" is refused unless tagged tested."),
        lintOverride: lintOverrideSchema.optional().describe(LINT_OVERRIDE_HELP),
        setsUp: z.enum(ADDONS).optional(),
        // The host a card is setting up, which Boss Man has no record for yet (DR-046): only that one name may be unrecorded.
        // A non-CEO's card is kept with the CEO to confirm and reissue (BOS-4483).
        newHost: z.string().min(1).max(64).optional(),
        approveSummary: z.string().max(SUMMARY_MAX).optional(),
        proof: z.string().max(300).optional(),
        // Ordering against other owner cards (BOS-551): the ids of the cards this one must be done after or before, each with a short label.
        doAfter: z.array(z.object({ decisionId: z.string().uuid(), label: z.string().min(1).max(120) })).max(10).optional(),
        doBefore: z.array(z.object({ decisionId: z.string().uuid(), label: z.string().min(1).max(120) })).max(10).optional(),
        // A restart of the server resets what this card measures (a memory reading, say), so the next
        // update card lists it to do first (BOS-551).
        resetsOnRestart: z.boolean().optional(),
        // BOS-1660: the opening of a card with steps. Where each step happens is written by Boss Man from the steps.
        why: z.string().max(OPENING_WHY_MAX).optional().describe("Required with steps: one sentence saying what the owner gets, or what breaks if they skip this. The card opens with it."),
        minutes: z.number().int().min(1).max(480).optional().describe("Required with steps: a whole number of minutes the steps take the owner. The card says 'About N minutes'. Boss Man writes the 'Where' line itself from the steps (host fences, outside websites, Settings paths); a step that names no place is refused."),
        // Which of the ticket's after-merge acceptance criteria this card settles (BOS-963): its number (1, 2, ...)
        // or its text. The owner's answer then records that criterion's pass or fail however the card is worded.
        // A number also arrives as a string ("6") from some agents, so criterionArg accepts both (BOS-1012).
        criterion: criterionArg,
        // What choosing each option means for that criterion (BOS-1155): pass, fail or none. Required with criterion.
        optionVerdicts: z.record(z.string().max(200), z.enum(["pass", "fail", "none"])).optional(),
        // BOS-2742: options the owner can only press with a screenshot attached on the card.
        needsAttachment: z.array(z.string().min(1).max(200)).max(6).optional().describe("Options (their exact text) the owner may only press with a screenshot or file attached, e.g. [\"Done, screenshot of the result attached\"]. The card then shows a paste/attach area, refuses the option with nothing attached, and your wake lists the image ids to open with open_attachment. An option whose words promise one (\"screenshot attached\", \"I'll attach\") must be flagged here or the card is refused; flag any other option that asks for a file or picture too."),
        needsNote: z.array(z.string().min(1).max(200)).max(6).optional().describe("Options (their exact text) the owner may only press with text in the card's note, e.g. [\"Sent\"] when you ask them to paste a command's output. The card then shows the note box open, refuses the option with an empty note, and your wake carries the note in full. An option whose words promise one (\"in my note\", \"pasted\", \"output below\", \"link below\", \"I've entered\") must be flagged here or the card is refused."),
        // BOS-1161: the condition that makes this card moot, so Boss Man closes it by itself and records why. Each key is an
        // alternative (any one closes it); only conditions Boss Man can check are accepted. Without it the card keeps its route until it is answered or withdrawn.
        clearsWhen: z.object({
          ticketMerged: z.string().uuid().optional(),
          ticketDone: z.string().uuid().optional(),
          runnerRebuilt: z.boolean().optional(),
          serverHasCommit: z.string().regex(/^[0-9a-f]{7,40}$/i).optional(),
        }).strict().optional(),
      },
    },
    async ({ replaces: givenReplaces, alsoOpen, ownerOnly, ownerOnlyWhy, question, options, recommended, recommendedWhy, blocksTicketId, alsoBlocks, holdsMerge, triedFirst, ownerMustDo, steps, stillNeeded, goLive, rollback, lintOverride, setsUp, newHost, approveSummary, proof, doAfter, doBefore, resetsOnRestart, why, minutes, criterion, optionVerdicts, needsAttachment, needsNote, clearsWhen }) => {
      // R38: a go-live card states its undo with its source, and (below) waits for its ticket's preview proof.
      if (goLive) {
        const bad = rollbackRefusal(rollback);
        if (bad) return fail(bad);
        question = `${question}\n\n${rollbackLine(rollback!)}`;
        if (question.length > 1500) return fail("The question plus the undo line is too long: shorten the question or the rollback.");
        if (blocksTicketId) {
          const [g] = await db.select({ criteria: tickets.acceptanceCriteria, note: tickets.stateNote }).from(tickets).where(and(eq(tickets.id, blocksTicketId), eq(tickets.companyId, scope.companyId)));
          if (g) {
            const shots = await db.select({ id: ticketImages.id }).from(ticketImages).where(eq(ticketImages.ticketId, blocksTicketId));
            const held = goLiveProofRefusal(readCriteria(g.criteria), g.note, shots.map((i) => i.id));
            if (held) return fail(held);
          }
        }
      } else if (rollback) {
        return fail("rollback goes with goLive: true (a card that asks the owner to put something live).");
      }
      const unmarkedGoLive = !goLive && sayGoLive(question, ...(steps ?? [])) ? GO_LIVE_UNMARKED : "";
      let replaces: string[] | undefined;
      if (givenReplaces) {
        replaces = [];
        for (const given of typeof givenReplaces === "string" ? [givenReplaces] : givenReplaces) {
          const r = await resolveCardId(db, scope.companyId, given);
          if (!r.ok) return fail(`replaces: ${r.error}`);
          replaces.push(r.id);
        }
      }
      if (ownerOnly === "owner_choice" && !ownerOnlyWhy?.trim()) return fail("ownerOnly owner_choice needs ownerOnlyWhy: one line saying why this choice is the owner's and not the CEO's.");
      let clearWhen: ClearWhen[] | undefined;
      if (clearsWhen) {
        const made = await clearsWhenToConditions(db, scope.companyId, clearsWhen);
        if ("error" in made) return fail(made.error);
        clearWhen = made.clearWhen;
      }
      if (!options.includes(recommended)) return fail("The recommended answer must be one of the options.");
      const cleanWhy = cleanRecommendedWhy(recommendedWhy);
      if (options.length >= 2 && !cleanWhy) return fail(`This card has ${options.length} buttons, so give recommendedWhy: one line saying why you recommend "${recommended}".`);
      for (const [field, named] of [["needsAttachment", needsAttachment], ["needsNote", needsNote]] as const) {
        const notAnOption = named?.filter((o) => !options.includes(o)) ?? [];
        if (notAnOption.length) return fail(`${field} names ${notAnOption.map((o) => `"${o}"`).join(", ")}, which ${notAnOption.length === 1 ? "is not one of the options" : "are not among the options"}: give each option's exact text.`);
      }
      // BOS-1596: owner-facing text the record contradicts (an installed check worker when none ever connected) is held with the live value.
      const factHold = await ownerFactHeldLive(db, scope.companyId, gitTokenProbe, [question, ...options, ...(steps ?? [])]);
      if (factHold) return fail(factHold);
      // BOS-1797 (R48): a question Boss Man's record answers. Settled and fresh: refused with the value, unless
      // stillNeeded says why the record may be wrong. Stale, or raised anyway: the card carries the record line at its
      // head and goes to the CEO first. Read from the question and options only: steps are what the owner does.
      const recordAnswer = await ownerFactAnswered(db, { host: () => hostFacts.sync(), addons, companyId: scope.companyId }, [question, ...options]);
      if (recordAnswer?.kind === "settled" && !stillNeeded?.trim()) return fail(recordAnswer.message);
      const recordLine = recordAnswer ? recordHeadLine(recordAnswer, stillNeeded) : "";
      // BOS-4159: before a Release card is raised, show the raiser if the newest Publish images run on main failed.
      let publishWarning = "";
      if (isReleasePressCard(question, steps)) {
        const projId = blocksTicketId
          ? (await db.select({ projectId: tickets.projectId }).from(tickets).where(and(eq(tickets.id, blocksTicketId), eq(tickets.companyId, scope.companyId))))[0]?.projectId ?? null
          : null;
        const pubFail = await latestPublishFailure(db, scope.companyId, projId);
        if (pubFail) {
          const warn = formatPublishFailureWarning(pubFail);
          if (!stillNeeded?.trim()) {
            return fail(`${warn} Check or fix that Publish images failure before asking the owner to run Release, or call raise_decision again with stillNeeded saying why Release should still go ahead.`);
          }
          publishWarning = `Publish images warning: ${warn}`;
        }
      }
      if (holdsMerge && !blocksTicketId) return fail("holdsMerge holds a ticket's merge, so it goes with blocksTicketId set to that ticket.");
      // A card that records an after-merge check can only be answered once the merge is live: holding that merge would never end.
      if (holdsMerge && criterion !== undefined) return fail("A card that settles an after-merge check can't hold the merge: it can only be answered once the merge is live. Leave holdsMerge out.");
      // Stored cleaned, so the phone shows exactly what is stored (BOS-243 rule 2).
      const summary = approveSummary === undefined ? undefined : cleanSummary(approveSummary);
      if (summary === null) return fail("approveSummary is empty once line breaks and control characters are taken out. Write one plain line saying what your recommended option does, or leave it out.");
      const [me] = scope.agentId ? await db.select({ role: agents.role, name: agents.name }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId))) : [];
      const ask = checkAsk({ ...(steps?.length && usesOwnerSetupToken(steps) ? { ownerSetup: await ownerSetupFacts(db, scope.companyId) } : {}), triedFirst, question, why, minutes, ownerMustDo, steps, options, lintOverride, byCeo: me?.role === "ceo", canPassNewHost: true, hosts: await hostFacts.hosts(), serverHost: await hostFacts.serverHost(), ...(newHost ? { newHost } : {}), hostValues: await hostFacts.valuesFor(steps, question, options, triedFirst), addons: steps?.length ? await addons?.() : undefined, setsUp, proof, ...(steps?.length && selfDeployCards ? { selfDeploy: await selfDeployCards() } : {}), company: steps?.length ? await loadCompanyFacts(db, scope.companyId, steps) : undefined, ...(steps?.length ? { products: await otherProducts(db, scope.companyId), projects: await projectNames(db, scope.companyId) } : {}), ...(await seenImageDates(db, scope.companyId, steps).then((images) => (images ? { images } : {}))), ...(await screenMismatchSites(db, scope.companyId, steps, await hostFacts.serverHost()).then((mismatchedSites) => (mismatchedSites ? { mismatchedSites } : {}))), ...(await openWorkflowReds(db, scope.companyId, steps).then((workflowReds) => (workflowReds ? { workflowReds } : {}))) });
      if (ask.error) return fail(ask.error);
      steps = ask.steps ?? steps; // {{host.…}} filled in, checker tags taken out (BOS-1665)
      const stepSources = ask.stepSources;
      // BOS-1660: the owner reads the question, options and triedFirst with host tokens filled; the option a verdict or the recommendation names moves with its text.
      if (ask.options?.some((o, i) => o !== options[i])) {
        const filledAs = new Map(options.map((o, i) => [o, ask.options![i]!]));
        recommended = filledAs.get(recommended) ?? recommended;
        if (optionVerdicts) optionVerdicts = Object.fromEntries(Object.entries(optionVerdicts).map(([k, v]) => [filledAs.get(k) ?? k, v]));
        if (needsAttachment) needsAttachment = needsAttachment.map((o) => filledAs.get(o) ?? o);
        if (needsNote) needsNote = needsNote.map((o) => filledAs.get(o) ?? o);
        options = ask.options;
      }
      question = ask.question ?? question;
      triedFirst = ask.triedFirst ?? triedFirst;
      // BOS-4483: a non-CEO's new-host card is kept for the CEO to confirm, with a head line saying what to check and do.
      const hostConfirm = ask.newHostUnconfirmed;
      if (hostConfirm) question = `${me?.name ?? "An agent"} asks to set up a host Boss Man has no record for: ${hostConfirm}. Check it is the owner's machine, then reissue it to the owner.\n\n${question}`;
      let notLiveLine = "";
      if (blocksTicketId) {
        const [t] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, blocksTicketId), eq(tickets.companyId, scope.companyId)));
        if (!t) return fail("No ticket with that ID in your company.");
        // Second layer: the service refuses too, but the tool should give the reason (BOS-86 round 12).
        const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, blocksTicketId, scope.agentId);
        if (reviewWrite) return fail(reviewWrite);
        // BOS-1021: no owner card on a merged ticket until the merge is running. Judged from merge order, so a
        // ticket merged before the wait existed is covered too.
        const [m] = await db.select({ companyId: tickets.companyId, mergeCommit: tickets.mergeCommit, touchesRunner: tickets.touchesRunner, liveMarkedAt: tickets.liveMarkedAt, deploysNothing: tickets.deploysNothing, goLiveWait: tickets.goLiveWait }).from(tickets).where(eq(tickets.id, blocksTicketId));
        // BOS-3681: a reopened ticket whose later commits aren't merged is only partly live, so its code isn't clear yet.
        // Only ask the branch when the recorded merge reads live (base wait null), so a not-live card costs no runner call.
        const baseWait = m ? await goLiveWaitOf(db, m) : null;
        const laterForCard = m?.mergeCommit && !baseWait ? await review.branchHasLaterCommits(blocksTicketId, scope.companyId).catch(() => null) : null;
        const notLive = m ? (baseWait ?? (laterForCard?.later ? await goLiveWaitOf(db, { ...m, laterCommits: laterForCard }) : null)) : null;
        // Only a card that settles an after-merge criterion is held (it can't pass before the merge runs; the
        // criterion check below holds it too). Any other card is posted with a server-written "not live" line.
        // BOS-3050 (N4a): "not live" is read from merge order, but only the goLiveWait column books the go-live wake
        // (releaseGoLiveWaiters), so the wake is promised only when that column is set.
        const liveWake = m?.goLiveWait ? "Boss Man wakes you when it is live" : "Nothing will wake you when it goes live (no go-live wait is booked for it), so call schedule_check with waitFor { event: \"merge\" } to be woken when it merges, or with outside if it waits on a host Boss Man cannot see";
        if (notLive && criterion !== undefined) return fail(`This ticket's merge isn't live yet (${goLiveWaitWords(notLive)}), so its after-merge checks can't pass and the owner is not asked. ${liveWake}; don't raise this card before then.`);
        if (notLive) notLiveLine = `This ticket's code isn't live yet (waiting for ${goLiveWaitWords(notLive)}).`;
      }
      const alsoIds = [...new Set(alsoBlocks ?? [])].filter((id) => id !== blocksTicketId);
      if (alsoIds.length) {
        if (!blocksTicketId) return fail("alsoBlocks goes with blocksTicketId: name the first ticket there and the others in alsoBlocks.");
        if (holdsMerge || criterion !== undefined) return fail("alsoBlocks can't be used with holdsMerge or criterion: those settle one ticket's merge or check. Raise a card per ticket for that.");
        for (const id of alsoIds) {
          const [o] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, id), eq(tickets.companyId, scope.companyId)));
          if (!o) return fail(`alsoBlocks: no ticket ${id} in your company.`);
          const refused = await reviewTicketWriteRefusal(db, scope.companyId, id, scope.agentId);
          if (refused) return fail(`alsoBlocks ${id}: ${refused}`);
        }
      }
      // A card can name the after-merge criterion it settles (BOS-963), by number or by its text. Refuse now
      // if it points at nothing, or at a criterion that isn't checked after merge, rather than after an answer.
      let criterionIndexes: number[] | undefined;
      if (criterion !== undefined) {
        if (!blocksTicketId) return fail("criterion says which acceptance criterion this card settles, so it goes with blocksTicketId set to that ticket.");
        const noMap = optionVerdictsRefusal(options, optionVerdicts);
        if (noMap) return fail(noMap);
        const [owner] = await db.select({ criteria: tickets.acceptanceCriteria, wait: tickets.goLiveWait }).from(tickets).where(and(eq(tickets.id, blocksTicketId), eq(tickets.companyId, scope.companyId)));
        // BOS-1021: the owner can't check what isn't running yet.
        if (owner?.wait) return fail(`This ticket's merge isn't live yet (${goLiveWaitWords(owner.wait as GoLiveWait)}), so its after-merge checks can't pass and the owner is not asked. Boss Man wakes you when it is live; don't raise this card before then.`);
        const list = readCriteria(owner?.criteria);
        const at = criterionAt(list, criterion);
        if (!(at >= 0 && at < list.length)) return fail(`No criterion ${JSON.stringify(criterion)} on this ticket. Its criteria are:${list.length ? list.map((c, i) => ` ${i + 1}. ${criterionText(c)}${isAfterMerge(c) ? " (checked after merge)" : ""}`).join(";") : " none"}. Pass its number or its exact text.`);
        if (!isAfterMerge(list[at]!)) return fail(`Criterion ${at + 1} ("${criterionText(list[at]!)}") is checked before merge, so a review reports it, not an owner card.`);
        criterionIndexes = [at];
      }
      // Safe to repeat (R42): the same open question from the same agent isn't raised twice.
      if (scope.agentId) {
        const [same] = await db
          .select({ id: decisionsTable.id })
          .from(decisionsTable)
          .where(and(eq(decisionsTable.raisedByAgentId, scope.agentId), eq(decisionsTable.status, "open"), eq(decisionsTable.question, question)));
        if (same) return text(`Decision ${same.id} is already in the owner's queue. You'll be woken with the answer; don't wait in this turn.`);
        // BOS-3181: a second open question card on the same ticket must replace the first or say why both stay. This is
        // what stops a reworded card from standing beside the old one; similarQuestion stays only as the race guard.
        if (blocksTicketId) {
          const openHere = await openQuestionCardsOnTicket(db, scope.companyId, scope.agentId, blocksTicketId);
          const second = secondOpenCardRefusal(openHere, { replaces, alsoOpen }, new Date());
          if (second) return fail(second);
        }
      }
      // Don't ask again what the owner has already answered (BOS-123). A fresh reason lets it through.
      // BOS-1591: looks at every owner answer in the company from the last 30 days, not only this ticket's own.
      // BOS-1593: and at what the owner said in chat, ticket messages and kept corrections, by words or (opt-in) meaning.
      let askNotes = "";
      if (!stillNeeded?.trim()) {
        const asked = await checkOwnerAsk(db, { companyId: scope.companyId, ticketId: blocksTicketId, question }, { embedder: ownerAnswerEmbedder });
        if (asked.refusal) {
          return fail(`${asked.refusal}. It looks answered already, so this card wasn't raised. If it really still needs the owner, call raise_decision again with stillNeeded saying what has changed.`);
        }
        askNotes = askCheckNotes(asked);
      }
      let d: { id: string; droppedLinks?: DroppedOrderLink[]; withCeo?: boolean };
      try {
        d = await decisions.raise({ companyId: scope.companyId, agentId: scope.agentId, replaces, question: [recordLine, question, notLiveLine].filter(Boolean).join("\n\n"), recordSays: !!recordAnswer, options, recommended, why: cleanWhy ?? undefined, blocksTicketId, ...(alsoIds.length ? { alsoBlocksTicketIds: alsoIds } : {}), holdsMerge: holdsMerge || undefined, triedFirst: triedFirst.trim(), steps: steps?.length ? steps : undefined, ...(steps?.length && stepSources ? { stepSources } : {}), ...(steps?.length && ask.opening ? { opening: ask.opening } : {}), stillNeeded: stillNeeded?.trim() || undefined, lint: ask.lint, setsUp, ...(clearWhen ? { clearWhen } : {}), criterionIndexes, optionVerdicts, ...(needsAttachment?.length ? { attachOptions: needsAttachment } : {}), ...(needsNote?.length ? { noteOptions: needsNote } : {}), doAfter, doBefore, resetsOnRestart, ownerMustDo: ownerMustDo || undefined, approveSummary: summary, ceoFirst: true, ...(hostConfirm ? { hostConfirm: { host: hostConfirm } } : {}), ...(goLive ? { goLive: true, releasesCommit: releasedCommitOf(question, ...(steps ?? [])) } : {}), ...(ownerOnly ? { ownerOnly, ...(ownerOnlyWhy?.trim() ? { ownerOnlyWhy: ownerOnlyWhy.trim() } : {}) } : {}) });
      } catch (err) {
        if (err instanceof WorkError || err instanceof AnswerError) return fail(err.message);
        throw err;
      }
      const links = await missingPageNote(db, scope.companyId, `${question}\n${options.join("\n")}\n${steps?.join("\n") ?? ""}`);
      // A link the raiser asked for that wasn't stored is named, with the reason (BOS-625).
      const skipped = (d.droppedLinks ?? []).map((l) => `${l.link} link ${l.decisionId} ignored: ${l.reason === "another company" ? "not an open card in your company" : l.reason === "not open" ? "the card is already answered" : "no such card"}.`);
      // Say now, not after the owner answers, whether this card's answer can settle an after-merge check (BOS-963):
      // the answer records against the criteria the card names, so a card worded differently would record nothing.
      const settle = blocksTicketId ? await afterMergeCardNote(db, blocksTicketId, question, options, criterionIndexes) : "";
      const recordNote = recordAnswer?.kind === "stale" ? recordAnswer.message : recordAnswer ? `Raised with stillNeeded, though Boss Man's record answers it: ${recordAnswer.line}. The card carries that line at its head.` : "";
      const extra = `${skipped.length ? `\n\n${skipped.join("\n")}` : ""}${settle ? `\n\n${settle}` : ""}${links ? `\n\n${links}` : ""}${unmarkedGoLive ? `\n\n${unmarkedGoLive}` : ""}${askNotes ? `\n\n${askNotes}` : ""}${recordNote ? `\n\n${recordNote}` : ""}${publishWarning ? `\n\n${publishWarning}` : ""}`;
      if (d.withCeo && hostConfirm) return text(`Decision ${d.id} was sent to the CEO to confirm the new host "${hostConfirm}". The CEO will check it is the owner's machine and reissue it to the owner, or withdraw it. Your ticket stays held by this card; you'll be woken with the answer, so don't wait in this turn.${extra}`);
      if (d.withCeo) return text(`Decision ${d.id} went to the CEO first, because it needs none of the owner's hands, money, secrets or sign-off. If the CEO doesn't settle it within ${CEO_QUESTION_HANDOVER_MINUTES} minutes it reaches the owner. ${OWNER_HANDS_HINT}${criterionIndexes?.length ? " The CEO's answer is a reading and records no verdict on the criterion: you report it yourself once you are woken. Only the owner's own answer records one." : ""} You'll be woken with the answer; don't wait in this turn.${extra}`);
      return text(`Decision ${d.id} is in the owner's queue. You'll be woken with the answer; don't wait in this turn.${extra}`);
    },
  );

  server.registerTool(
    "submit_plan",
    {
      description: "For a plan-first ticket when you have no plan mode or ExitPlanMode (OpenCode and other non-Claude agents): save your plan on the ticket and raise the plan card for the approver. Open the plan with a paragraph beginning \"For the owner:\" of 1 to 3 plain sentences (what it does for the owner and what they would notice; no file names or code words, not the ticket title): it is refused without it, and the owner reads it first on the card. Straight after it, put the outcome-first-design skill's Outcome check block, starting with a line \"Outcome: When this works, the owner …\" (or \"Outcome: no visible change\" for a change the owner does not see), and compare at least two designs (for a watch ticket or a one-line fix, add \"Single design: watch ticket\" or \"Single design: one-line fix\"): it is refused without those too. Approving it releases the ticket (the same as approving a plan from ExitPlanMode); \"Keep planning\" sends you feedback to revise, and you call submit_plan again. Stop and wait after calling it; don't change code until you are woken with the approval.",
      inputSchema: { ticketId: z.string().uuid(), plan: z.string().min(1).max(40000) },
    },
    async ({ ticketId, plan }) => {
      const [t] = await db.select({ id: tickets.id, title: tickets.title, planFirst: tickets.planFirst, planApprovedAt: tickets.planApprovedAt, checksTicketId: tickets.checksTicketId, assigneeAgentId: tickets.assigneeAgentId, featureId: tickets.featureId, ownerSetup: tickets.ownerSetup, noCode: tickets.noCode, acceptanceCriteria: tickets.acceptanceCriteria }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
      if (!t) return fail("No ticket with that ID in your company.");
      if (!t.planFirst) return fail("This ticket is not plan-first, so it needs no plan card.");
      // BOS-4425: the ticket's plan belongs to its assignee (the planner). An approver answers the plan card, never writes one.
      if (!scope.agentId || scope.agentId !== t.assigneeAgentId) return fail("Only the ticket's assignee can submit its plan. Use the decisions tool to answer the plan card on this ticket instead.");
      if (t.planApprovedAt) return fail("This ticket's plan is already approved; go ahead with it.");
      // BOS-1571: the approver sees how the owner lives with it before any code is written.
      if (usabilityGated(t) && !realUseWalkthrough(plan)) return fail(PLAN_REAL_USE_REFUSAL);
      // BOS-3339 (DR-086), BOS-3491, BOS-4428: the card opens with the planner's plain words, an Outcome line,
      // and at least two designs compared (watch tickets and one-line fixes have a stated way through).
      const summary = planSummaryCheck(plan, t.title, "call submit_plan again", { isWatch: Boolean(t.checksTicketId) });
      if (!summary.ok) return fail(summary.refusal);
      const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, ticketId, scope.agentId);
      if (reviewWrite) return fail(reviewWrite);
      let d: { id: string };
      try {
        d = await decisions.raise({
          companyId: scope.companyId,
          agentId: scope.agentId,
          question: `Plan for "${t.title}": approve it?${summary.outcomeWarning ? `\n\n${summary.outcomeWarning}` : ""}\n\n${plan}`.slice(0, 4000),
          options: [APPROVE_PLAN, KEEP_PLANNING],
          recommended: APPROVE_PLAN,
          why: planRecommendedWhy({ outcomeWarning: summary.outcomeWarning }),
          blocksTicketId: ticketId,
          plan,
          ownerSummary: summary.summary,
          outcomeLine: summary.outcome,
          ...(summary.outcomeWarning ? { outcomeWarning: summary.outcomeWarning } : {}),
        });
      } catch (err) {
        if (err instanceof WorkError) return fail(err.message);
        throw err;
      }
      return text(`Plan card ${d.id} is with the plan approver. You'll be woken with the answer; stop now and don't change code until the plan is approved.`);
    },
  );

  server.registerTool(
    "withdraw_decision",
    {
      description: "List your own open decision cards with action list (no decisionId needed): each line has the card's id, the ticket, its first line, its age and where it sits (on the owner's queue, with the CEO until a time, or with the plan approver). Check it before you raise a card again. Take back a decision card you raised, once it no longer needs the owner: they have already acted, or the thing resolved itself. Only a card you raised and only while it is open; any ticket it blocked can move again. Say why in reason (at least 10 characters) and what replaces the card in replacedBy, both required: card:<id> (a newer open card), ticket:<ref> with when (what brings the card back), or none (then the reason must say why, 30+ characters). If the card had reached the owner, Boss Man tells them with a note on Decisions and a quiet feed note. A question card or a plan card (once its run has ended) can be withdrawn.",
      inputSchema: { decisionId: cardIdInput().optional(), reason: z.string().max(500).optional(), action: z.enum(["withdraw", "list"]).optional(), replacedBy: z.string().max(80).optional(), when: z.string().max(300).optional() },
    },
    async ({ decisionId: givenId, reason, action, replacedBy: givenReplacedBy, when }) => {
      if (!scope.agentId) return fail("Only an agent's run can withdraw a decision.");
      // BOS-3182: action list reads the caller's own open cards (id, ticket, first line, age, where it sits); no id needed.
      if (action === "list") return text(myOpenCardsText(await myOpenCards(db, scope.companyId, scope.agentId), new Date()));
      if (!givenId) return fail("Give decisionId (the card's id), or action list to see your own open cards.");
      // BOS-1695: the short id agents are shown (a unique prefix in this company) works as well as the full one.
      const resolved = await resolveCardId(db, scope.companyId, givenId);
      if (!resolved.ok) return fail(resolved.error);
      const decisionId = resolved.id;
      const rb = await resolveReplacedBy(db, scope.companyId, givenReplacedBy);
      if (!rb.ok) return fail(rb.error);
      const replacedBy = rb.value;
      // DR-058 B: a withdraw names why and what replaces the card, so the owner is told when it had reached them.
      try {
        const r = await decisions.withdraw(decisionId, { agentId: scope.agentId }, reason, { replacedBy, when });
        return r ? text(`Withdrew decision ${r.id}. Any ticket it blocked can move again.`) : fail("No open decision with that ID that you raised.");
      } catch (err) {
        if (err instanceof AnswerError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "report_key_result",
    {
      description: "Report the current value of one of your company's key results, e.g. after measuring progress.",
      inputSchema: { keyResultId: z.string().uuid(), value: z.number() },
    },
    async ({ keyResultId, value }) => {
      const [kr] = await db
        .select({ id: keyResults.id })
        .from(keyResults)
        .innerJoin(objectives, eq(objectives.id, keyResults.objectiveId))
        .where(and(eq(keyResults.id, keyResultId), eq(objectives.companyId, scope.companyId)));
      if (!kr) return fail("No key result with that ID in your company.");
      await setKeyResultValue(db, keyResultId, value, { kind: "agent", agentId: scope.agentId ?? null });
      return text(`Key result ${keyResultId} is now ${value}.`);
    },
  );

  server.registerTool(
    "request_engagement",
    {
      description: "Ask another company to do work for yours, e.g. ask the homelab company to deploy a release. Say what is in scope and how you'll know it's done. The other company accepts or declines; you'll be woken when it does.",
      inputSchema: {
        providerCompany: z.string().min(1),
        title: z.string().min(1).max(200),
        scope: z.string().min(1).max(5000),
        deliverables: z.string().max(2000).optional(),
        acceptanceCriteria: z.array(z.string().min(1)).min(1).max(10),
        budgetCapUsd: z.number().positive().optional(),
        project: z.string().optional(),
      },
    },
    async (input) => {
      const [provider] = await db
        .select()
        .from(companies)
        .where(and(eq(companies.name, input.providerCompany), ne(companies.id, scope.companyId)));
      if (!provider) {
        const names = (await db.select({ name: companies.name }).from(companies).where(ne(companies.id, scope.companyId))).map((c) => c.name);
        return fail(`No other company called "${input.providerCompany}". Companies: ${names.join(", ") || "none"}.`);
      }
      const project = input.project ? await resolveProject(input.project) : await resolveProject();
      try {
        const eng = await engagements.request(
          { companyId: scope.companyId, agentId: scope.agentId, runId: scope.runId },
          { ...input, providerCompanyId: provider.id, requesterProjectId: project?.id ?? null },
        );
        return text(`Engagement ${eng.id} sent to ${provider.name}. You'll be woken when they respond. To make a ticket wait for it, the owner can add the engagement as a dependency.`);
      } catch (err) {
        if (err instanceof EngagementError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "engagement",
    {
      description:
        "Work on an engagement between your company and another. action: list (your company's engagements, newest first, 50 at a time; before: an id from the list for older ones), view (status, terms and the last 20 thread messages; all: true for the whole thread), message, and the lifecycle steps. As the provider: accept, reject, counter (with changed terms), deliver (summary plus refs). As the requester: accept_counter, withdraw, sign_off, request_revision. Either side: quiet (quietUntil, a YYYY-MM-DD day at most 30 days ahead; both sides agree the engagement needs nothing until then, so the idle-engagement check stays quiet on it). Never put credentials in an engagement.",
      inputSchema: {
        action: z.enum(["list", "view", "accept", "reject", "counter", "accept_counter", "withdraw", "message", "deliver", "sign_off", "request_revision", "quiet"]),
        engagementId: z.string().uuid().optional(),
        before: z.string().uuid().optional(),
        all: z.boolean().optional(),
        message: z.string().max(5000).optional(),
        summary: z.string().max(5000).optional(),
        refs: z.array(z.string().max(500)).max(20).optional(),
        scope: z.string().max(5000).optional(),
        deliverables: z.string().max(2000).optional(),
        acceptanceCriteria: z.array(z.string().min(1)).max(10).optional(),
        budgetCapUsd: z.number().positive().optional(),
        quietUntil: z.string().optional(),
      },
    },
    async (input) => {
      try {
        if (input.action === "list") {
          // One more than shown, so "more" is only said when there is more.
          const rows = await engagements.list(scope.companyId, { limit: PAGE_DEFAULT + 1, before: input.before });
          const shown = rows.slice(0, PAGE_DEFAULT);
          return text(JSON.stringify(rows.length > PAGE_DEFAULT ? { engagements: shown, more: `Showing the ${PAGE_DEFAULT} newest. For older ones, list again with before: "${shown.at(-1)!.id}".` } : shown));
        }
        if (!input.engagementId) return fail("Give the engagementId.");
        if (input.action === "view") return text(JSON.stringify(await engagements.view(input.engagementId, scope.companyId, input.all)));
        const needs = (field: "message" | "summary" | "quietUntil") => (input[field] ? null : fail(`The ${input.action.replace("_", " ")} action needs a ${field}.`));
        const missing =
          input.action === "counter" || input.action === "message" || input.action === "request_revision" ? needs("message") : input.action === "deliver" ? needs("summary") : input.action === "quiet" ? needs("quietUntil") : null;
        if (missing) return missing;
        const result = await engagements.act(input.engagementId, { companyId: scope.companyId, agentId: scope.agentId, runId: scope.runId }, input as EngagementAction);
        return text(`${result.note} The engagement is now ${result.engagement.status.replace("_", " ")}.`);
      } catch (err) {
        if (err instanceof EngagementError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "deploy",
    {
      description:
        "Ship work to one of your company's deploy targets. action: targets (list them, each with its deploy tag if it has one and its last successful deploy: commit, time and tag result, so you can say what is live), request (target, ref, optional notes and ticketId; Boss Man records the commit the ref names and the approval names it; production targets wait for the owner, and you're woken in a run that holds the target's secrets once approved), report (deployId and outcome, from that run, when the deploy is done), history (target by name or id, optional limit, default 10, at most 50: that target's recent deploys newest first, failed and refused ones too, one line each with deploy id, requested time, ref and commit, who asked, ticket and status; use it to answer why a deploy didn't go out, or what was live before). Deploy scripts must not push git tags themselves (agents have no git login): when a target has a deploy tag, Boss Man moves it to the deployed commit after you report success. A target called staging (listed only when the host's staging lane is on) is different: request it with a ref that names a merged commit (main or a sha on main) and no approval is needed; the host deploys it, runs its smoke checks and you're woken with the result, and you do not report it. server_status shows staging's commit, runner image and each check. Staging has an empty database and no real integrations, so check there only what needs the code alone; anything needing real accounts, production data, the edge or timing is checked live. release_hold (Boss Man's own company only; the CEO, or the assignee of the ticket the CEO linked with link_hold; outcome retry_safe or do_not_retry, ownerText, optional subject server_deploy or runner_update when both are held): after a Boss Man server or runner update fails, half-finishes or is switched back, the next card for it is held off the owner's queue while the failure is diagnosed (the CEO is woken about it). link_hold (CEO only; ticketId, optional subject) names the ticket diagnosing it, so its assignee may release it. Call release_hold once you know what to do: retry_safe offers the same version again, do_not_retry only a newer one. ownerText (plain words: what was wrong and why the next step is safe) goes on the owner's card, which then recommends going ahead. Unreleased within 2 hours, the card goes to the owner saying the cause is unknown, with Not now recommended; you can still release it after that.",
      inputSchema: {
        action: z.enum(["targets", "request", "report", "history", "release_hold", "link_hold"]),
        target: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        ref: z.string().min(1).max(200).optional(),
        notes: z.string().max(2000).optional(),
        ticketId: z.string().uuid().optional(),
        deployId: z.string().uuid().optional(),
        outcome: z.enum(["succeeded", "failed", "retry_safe", "do_not_retry"]).optional(),
        subject: z.enum(["server_deploy", "runner_update"]).optional(),
        ownerText: z.string().max(500).optional(),
      },
    },
    async (input) => {
      try {
        if (input.action === "targets") {
          const [ts, last] = await Promise.all([deploys.listTargets(scope.companyId), deploys.lastSucceeded(scope.companyId)]);
          return text(
            JSON.stringify(
              ts.map((t) => {
                const d = last.get(t.id);
                return {
                  name: t.name,
                  kind: t.kind,
                  endpoint: t.endpoint,
                  production: t.isProduction,
                  deployTag: liveTagOf(t)?.name ?? null,
                  lastSucceeded: d ? { deployId: d.id, ref: d.ref, commit: d.commit, at: d.finishedAt, tag: d.tagName ? { name: d.tagName, result: d.tagResult, from: d.tagFrom, to: d.tagTo } : null } : null,
                };
              }),
            ),
          );
        }
        if (input.action === "history") {
          if (!input.target) return fail("Give the target (name or id).");
          const all = await deploys.listTargets(scope.companyId);
          const t = all.find((x) => x.id === input.target || x.name.toLowerCase() === input.target!.toLowerCase());
          if (!t) return fail(all.length ? `No deploy target called "${input.target}". Targets: ${all.map((x) => x.name).join(", ")}.` : "Your company has no deploy targets.");
          const rows = await deploys.list(scope.companyId, { targetId: t.id, limit: input.limit ?? 10 });
          if (!rows.length) return text(`No deploys of ${t.name} yet.`);
          return text(
            rows
              .map((r) => {
                const d = r.deploy;
                const sha = d.commit ? ` (${d.commit.slice(0, 7)})` : "";
                const tag = d.tagName ? `, tag ${d.tagName}: ${d.tagResult ?? "none"}` : "";
                return `${d.id} | ${d.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC | ${d.ref}${sha} | by ${r.agentName ?? "the owner"} | ${r.ticketRef ?? "no ticket"} | ${d.status}${tag}`;
              })
              .join("\n"),
          );
        }
        if (input.action === "release_hold" || input.action === "link_hold") {
          // BOS-2554 (DR-076 A): the self-deploy cards belong to Boss Man's home company (the oldest), as in self-deploy.ts.
          // The CEO links the hold to the diagnosing ticket; the CEO or that ticket's assignee releases it (owner-holds.ts).
          // BOS-3461: the cards go to the company the owner chose to look after the server; the oldest company is still
          // accepted, so a hold raised there before the owner chose another can still be linked and released.
          const holders = [await serverCompany(db), await oldestCompany(db)];
          if (!holders.includes(scope.companyId)) return fail("Only the company that looks after this server (Settings → Server and runner → This server) holds its update cards.");
          const [me] = scope.agentId ? await db.select({ name: agents.name, role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
          const isCeo = me?.role === "ceo";
          if (input.action === "link_hold") {
            if (!isCeo) return fail("Only the CEO links a held update to the ticket diagnosing it.");
            if (!input.ticketId) return fail("Give ticketId: the ticket diagnosing the failure.");
            const [t] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, scope.companyId)));
            if (!t) return fail("No such ticket in your company.");
            const r = await linkHold(db, { subject: input.subject, ticketId: t.id });
            return r.ok ? text("Linked. That ticket's assignee can now release the hold (deploy release_hold); so can you.") : fail(r.text);
          }
          if (input.outcome !== "retry_safe" && input.outcome !== "do_not_retry") return fail("Give outcome retry_safe (the same version can go out again) or do_not_retry (only a newer one).");
          const r = await releaseHold(db, { subject: input.subject, by: me?.name ?? "an agent", agentId: scope.agentId, isCeo, outcome: input.outcome, ownerText: input.ownerText ?? "" });
          if (!r.ok) return fail(r.text);
          // BOS-2616: the reply says where the freed card really is, read after offering it, never a promise.
          const after = await afterHoldRelease?.(r.hold).catch(() => null);
          return text(after ? `Released. ${after}` : r.text);
        }
        if (input.action === "request") {
          if (!input.target || !input.ref) return fail("Give the target and the ref to deploy.");
          const r = await deploys.request({ companyId: scope.companyId, agentId: scope.agentId, runId: scope.runId }, { target: input.target, ref: input.ref, notes: input.notes, ticketId: input.ticketId });
          return text(`Deploy ${r.deploy.id}: ${r.note}`);
        }
        if (!input.deployId || (input.outcome !== "succeeded" && input.outcome !== "failed")) return fail("Give the deployId and the outcome (succeeded or failed).");
        const d = await deploys.report({ companyId: scope.companyId, runId: scope.runId }, { deployId: input.deployId, outcome: input.outcome, notes: input.notes });
        const tag = d.tagResult === "pending" ? ` Boss Man is moving the tag ${d.tagName} to ${d.commit?.slice(0, 7)}; the result goes on the ticket.` : "";
        return text(`Deploy ${d.id} recorded as ${d.status}. The target's secrets are no longer available.${tag}`);
      } catch (err) {
        if (err instanceof DeployError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "runs",
    {
      description:
        "For CEOs: see your company's running agents and steer them. action: list; message (runId, message; add interrupt to stop the current turn first; an ended run is woken again with the message); stop (runId). action history (CEO and Data & Analytics agent, read-only): finished runs of your company, newest first, with agent, ticket, model, start, end, seconds, outcome, stop reason, tokens (input, output, cached read, cached write), peak memory in bytes (peakAgentMemoryBytes for the agent program itself and peakChildrenMemoryBytes for programs it started; null when not sampled), costMicros (millionths of a dollar, summed from the run's cost records; 0 when none) and costCheck (the cost sanity check's result for that run: ok when its recorded cost is in band, out_of_band when it disagrees with its tokens at list price, or skipped:<reason> such as skipped:no_list_price when it could not be checked; the same value the spend page's flagged-runs list uses); give from and to (ISO dates, at most 14 days apart; to defaults to now, from to 7 days before to) and limit (default 100, at most 500). Pass offset to page through the rest: the next 100 rows start at the offset the list gave. Pass costCheck: \"out_of_band\" to return only the runs whose cost disagrees with their tokens at list price. action cost (CEO and Data & Analytics agent, read-only, BOS-3313): one run's per-turn cost records (runId): its run.cost deltas and final run.ended usage, oldest first, with the run's stored token figures; numbers and a model name only, no prompt text or secrets. History rows also carry wakeReason (why the run was woken, for runs on a ticket too) and changedAnything (true when the run's own records show a ticket move, nudge, card, commit, wiki write, check request or review; false when it only looked, including a run whose only record is a ticket reply or a chat answer (a note, BOS-3705); null when it has no reading) and batchSize (BOS-3703: how many colleagues' notes the run's wake gathered when it was the CEO's batch; null for any other run) and holdAtStart (BOS-4735: whether its ticket was held when the run started: none, before_review (behind a same-files merge) or waiting_to_merge (approved, its merge held); null for a run with no ticket or from before this was kept) with holdDetail (that hold in words, such as \"waits on BOS-12\"). action wakes (CEO and Data & Analytics agent, read-only, BOS-3441): the wake rows of the window (reason, status, status reason, agent, ticket, created, run id, batchSize, waitKind — \"time-only\" or \"event\" on schedule_check/monitor wakes, null on others — and waitOutside — the one-line outside reason on a time-only wake, null when none; same from/to as history, default the last 7 days; limit up to 500, offset to page; optional filters waitKind: \"time-only\" | \"event\" and missingOutside: true to list only time-only wakes with no outside line) and summary: per agent and wake reason, the ended runs, how many changed something, how many changed nothing or only posted a note (a ticket reply or a chat answer), the cost in costMicros, nothingShare (look-only over the runs with a reading) and lookOnly (of those, the runs whose only change was a note). looksLikeCheck is true when there are at least 10 readings and 9 in 10 were look-only: such a wake is a check and moves into code. action repeat_watch (CEO and Data & Analytics agent, read-only, BOS-4548): each run_repeat_watch activity row in the window, newest first, with its signals and figures: id, at, ticket, agent, runId, sent (true when the CEO note went out, false when it was only logged over the daily limit), summary, repeat {what, count}, error {text, count} and idle {minutes, spendMicros, crossed}; same from/to window and limit/offset as wakes. repeat.what and error.text are outside text (tool input and output): they come inside <untrusted> blocks, clipped to 120 characters, and notice carries the untrusted-text note; the other fields are Boss Man's own figures. action tools (CEO, read-only, BOS-4522): one run's tool calls from its stored transcript (runId), oldest first, each with tool, target (the path, search or URL of a read, edit, delete, move, search or fetch call, first line, redacted; empty for a command or any other kind, whose title can hold its text), time and result (completed, failed, or \"sent, no result\" when the call was sent and no result arrived: it may have run); titles and status only, no command bodies, tool output or secrets. Works for any run of your company, whichever harness ran it, and for a run that died. action kinds (CEO and Data & Analytics agent, read-only, BOS-3536): the Funding page's figures for the window (same from/to as history): what each kind of work outside tickets cost, per funding source and in total, Boss Man's own model calls included, with a \"Not itemised\" leftover (outsideTickets.money and .count: parts + remainder = total), and apart from that total the checks and chasers that ran on tickets (checksOnTickets). Each kind lists its wake reasons; costMicros are millionths of a dollar.",
      inputSchema: {
        action: z.enum(["list", "message", "stop", "history", "cost", "wakes", "repeat_watch", "tools", "kinds"]),
        from: z.string().max(40).optional(),
        to: z.string().max(40).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
        costCheck: z.enum(["out_of_band"]).optional(),
        waitKind: z.enum(["time-only", "event"]).optional(),
        missingOutside: z.boolean().optional(),
        runId: z.string().uuid().optional(),
        message: z.string().max(20_000).optional(),
        interrupt: z.boolean().optional(),
      },
    },
    async (input) => {
      const [me] = scope.agentId ? await db.select({ role: agents.role, name: agents.name, template: agents.template }).from(agents).where(eq(agents.id, scope.agentId)) : [];
      if (input.action === "cost") {
        // BOS-3313: the per-turn cost data was readable only through the owner-only route, so neither the CEO nor
        // its Data & Analytics agent could show it. Same read, same readers as history, and the run must be ours.
        if (me?.role !== "ceo" && me?.template !== "data-analytics") return fail(toolRefusal("runs", null, input)!);
        if (!input.runId) return fail("Give the runId.");
        try {
          const data = await runs.costEvents(input.runId);
          if (data.run.companyId !== scope.companyId) return fail("That run is not in your company.");
          return text(JSON.stringify(data));
        } catch (err) {
          if (err instanceof RunError) return fail(err.message);
          throw err;
        }
      }
      if (input.action === "tools") {
        // BOS-4522: what a run did, from its stored events (the runner's outbox delivers them after a dead run too).
        if (me?.role !== "ceo") return fail("Only your company's CEO can read a run's tool calls.");
        if (!input.runId) return fail("Give the runId.");
        const [run] = await db.select({ companyId: runsTable.companyId, outcome: runsTable.outcome, endedAt: runsTable.endedAt }).from(runsTable).where(eq(runsTable.id, input.runId));
        if (!run || run.companyId !== scope.companyId) return fail("That run is not in your company.");
        const calls = await toolCallsOfRun(db, input.runId, "ceo");
        return text(JSON.stringify({ runId: input.runId, outcome: run.outcome, ended: run.endedAt != null, calls }));
      }
      if (input.action === "history" || input.action === "wakes" || input.action === "repeat_watch" || input.action === "kinds") {
        if (me?.role !== "ceo" && me?.template !== "data-analytics") return fail(toolRefusal("runs", null, input)!);
        const to = input.to ? new Date(input.to) : new Date();
        const from = input.from ? new Date(input.from) : new Date(to.getTime() - 7 * 86_400_000);
        if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) return fail("from and to must be dates, such as 2026-11-01 or 2026-11-01T00:00:00Z.");
        if (from >= to) return fail("from must be before to.");
        if (to.getTime() - from.getTime() > 14 * 86_400_000) return fail("Ask for at most 14 days at a time.");
        // BOS-3536: the same per-kind figures the Funding page shows, Boss Man's own calls included, so nobody exports them by hand.
        if (input.action === "kinds") return text(JSON.stringify(await workKindSpendFor(db, scope.companyId, from, to)));
        if (input.action === "repeat_watch") {
          const rows = await repeatWatchRows(db, scope.companyId, from, to, input.limit ?? 200, input.offset ?? 0);
          return text(JSON.stringify({ from: from.toISOString(), to: to.toISOString(), notice: UNTRUSTED_NOTE, rows }));
        }
        if (input.action === "wakes") {
          // BOS-3441: why agents were woken, and which wakes led to a run that changed something. Read-only.
          if (input.waitKind === "event" && input.missingOutside) return fail("missingOutside only applies to time-only wakes.");
          const ref = await refsOf(db, scope.companyId);
          const [lines, summary] = await Promise.all([
            wakeLines(db, scope.companyId, from, to, input.limit ?? 200, input.offset ?? 0, { waitKind: input.waitKind, missingOutside: input.missingOutside }),
            wakeSummary(db, scope.companyId, from, to),
          ]);
          return text(JSON.stringify({
            from: from.toISOString(),
            to: to.toISOString(),
            wakes: lines.map(({ ticketNumber, ...w }) => ({ ...w, ticket: ticketNumber == null ? null : ref({ number: ticketNumber }).ref })),
            summary,
          }));
        }
        const rows = await db
          .select({ id: runsTable.id, agent: agents.name, role: agents.role, harness: agents.agentKind, number: tickets.number, origin: runsTable.origin, wakeReason: wakeReasonOf(), changedAnything: runsTable.changedAnything, batchSize: batchSizeOfRun(), holdAtStart: runsTable.holdAtStart, holdDetail: runsTable.holdDetail, model: runsTable.model, startedAt: runsTable.startedAt, endedAt: runsTable.endedAt, outcome: runsTable.outcome, stopReason: runsTable.stopReason, account: runOriginQuery("runs").account, inputTokens: runsTable.inputTokens, outputTokens: runsTable.outputTokens, cachedReadTokens: runsTable.cachedReadTokens, cachedWriteTokens: runsTable.cachedWriteTokens, firstCallInputTokens: runsTable.firstCallInputTokens, peakAgentMemoryBytes: runsTable.peakAgentMemoryBytes, peakChildrenMemoryBytes: runsTable.peakChildrenMemoryBytes, costCheck: runsTable.costCheck })
          .from(runsTable)
          .leftJoin(agents, eq(agents.id, runsTable.agentId))
          .leftJoin(tickets, eq(tickets.id, runsTable.ticketId))
          .where(and(eq(runsTable.companyId, scope.companyId), sql`${runsTable.endedAt} is not null`, sql`${runsTable.startedAt} >= ${from}`, sql`${runsTable.startedAt} < ${to}`, input.costCheck === "out_of_band" ? eq(runsTable.costCheck, "out_of_band") : undefined))
          .orderBy(desc(runsTable.startedAt))
          .limit(input.limit ?? 100)
          .offset(input.offset ?? 0);
        const ref = await refsOf(db, scope.companyId);
        const costs = rows.length
          ? await db.select({ runId: costEvents.runId, micros: sql<string>`sum(${costEvents.costMicros})` }).from(costEvents).where(inArray(costEvents.runId, rows.map((r) => r.id))).groupBy(costEvents.runId)
          : [];
        const costOf = new Map(costs.map((c) => [c.runId, Number(c.micros)]));
        return text(JSON.stringify(rows.map(({ number, origin, ...r }) => {
          const t = ref({ number });
          return { ...r, costMicros: costOf.get(r.id) ?? 0, ticket: number == null ? null : t.ref, origin: number == null ? origin : null, seconds: r.endedAt ? Math.round((r.endedAt.getTime() - r.startedAt.getTime()) / 1000) : null };
        })));
      }
      if (me?.role !== "ceo") return fail(toolRefusal("runs", null, input)!);
      try {
        if (input.action === "list") return text(JSON.stringify(await runs.active(scope.companyId)));
        if (!input.runId) return fail("Give the runId.");
        if (input.runId === scope.runId) return fail("That's your own run.");
        if (input.action === "stop") {
          await runs.cancel(input.runId, scope.companyId);
          return text(`Stopping run ${input.runId}.`);
        }
        if (!input.message) return fail("Give the message.");
        const r = await runs.message(input.runId, { text: input.message, interrupt: input.interrupt, from: `${me.name} (your CEO)`, companyId: scope.companyId, causedByRunId: scope.runId });
        if (r.delivered === "passed_on") return text("That run had ended, and your message names no ticket, so the agent isn't woken for it: they read it at the start of their next run, or are woken for it after 24 hours. If it can't wait, nudge them about a ticket.");
        return text(r.delivered === "woken" ? "That run had ended; the agent is woken again with your message." : `Message ${r.delivered}.`);
      } catch (err) {
        if (err instanceof RunError) return fail(err.message);
        throw err;
      }
    },
  );

  // Standing rules (BOS-353): the CEO writes them here; the owner has their own route, and no other agent can change them.
  server.registerTool(
    "standing_rules",
    {
      description:
        `For CEOs only: the company-wide "Standing rules" every agent reads at the start of every run (at most ${STANDING_RULES_MAX} characters). action read shows the current text and who changed it last; action write replaces it with text. Only you and the owner can change them; agents cannot. Unless the owner has asked to approve your edits, a change is applied at once, notifies the owner and can be undone on the Settings page; otherwise it waits in Decisions. Write rules that fit any host and any company (for example "never force-push"), not one-off instructions for a single ticket.`,
      inputSchema: { action: z.enum(["read", "write"]), text: z.string().max(20_000).optional() },
    },
    async ({ action, text: body }) => {
      const [me] = scope.agentId ? await db.select({ role: agents.role, name: agents.name }).from(agents).where(eq(agents.id, scope.agentId)) : [];
      if (me?.role !== "ceo") return fail(TOOL_AUDIENCE.standing_rules!.refusal);
      if (action === "read") {
        const r = await getStandingRules(db, scope.companyId);
        return text(r.text ? `Standing rules (last changed by ${r.by ?? "someone"}):\n\n${r.text}` : "No standing rules are set.");
      }
      if (body === undefined) return fail("Give the text to save, or an empty string to clear them.");
      try {
        const r = await team.proposeStandingRules(scope.companyId, scope.agentId!, body);
        if ("decisionId" in r) return text(`The change is waiting for the owner's approval (decision ${r.decisionId}).`);
        return text(r.saved.text ? "Standing rules saved; every run from now on reads them." : "Standing rules cleared.");
      } catch (err) {
        if (err instanceof StandingRulesError) return fail(err.message);
        if (err instanceof AgentError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "notify_owner",
    {
      description:
        "Tell the owner something they should know without needing to answer: note (the feed only), flag (a browser notification) or page (also their phone; for something urgent). For a question, use raise_decision instead. Pass the ticket it's about, if any, and link to what you made (a wiki page, say) so the owner sees the work itself. Each agent has an hourly cap, past which notifications become notes, and quiet hours lower the level. Phone pushes about a ticket with an open owner card or an active CI/merge pause are held; pass stillNeeded saying why to send a page anyway (for example a leak or an outage). In owner chat, open the first line with \"Security:\" so a security emergency is never held and breaks through quiet hours.",
      inputSchema: {
        level: z.enum(["note", "flag", "page"]),
        title: z.string().min(1).max(200),
        body: z.string().max(4000).optional(),
        ticketId: z.string().uuid().optional(),
        stillNeeded: z.string().max(500).optional(),
        link: z
          .string()
          .regex(/^#\/(wiki|tickets|runs|features|roadmap|plan)(\/[\w-]+)*$/)
          .optional()
          .describe("The page that shows what you're telling them about, e.g. the #/wiki/... link the wiki tool gave you. Defaults to the ticket, else this run."),
      },
    },
    async (input) => {
      // BOS-1660: what the owner reads has host tokens filled, and one with no recorded value is refused, naming the field.
      const shown = fillCardText({ question: input.title, triedFirst: input.body ?? "" }, await hostFacts.valuesFor(input.title, input.body));
      if ("error" in shown) return fail(shown.error.replace(/^The question/, "The title").replace(/^triedFirst/, "The body"));
      input = { ...input, title: shown.question ?? input.title, ...(input.body ? { body: shown.triedFirst } : {}) };
      const factHold = await ownerFactHeldLive(db, scope.companyId, gitTokenProbe, [input.title, input.body]); // BOS-1596, R34
      if (factHold) return fail(factHold);
      if (input.ticketId) {
        const [t] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, scope.companyId)));
        if (!t) return fail("No ticket with that ID in your company.");
        // Don't tell the owner they still must act on something they have already answered (BOS-123).
        const askPhrase = /\b(need(s)? you|your (approval|decision|answer|sign-?off)|waiting (on|for) you|blocked on you|over to you)\b/gi;
        const said = `${input.title} ${input.body ?? ""}`;
        const asks = new RegExp(askPhrase.source, "i").test(said);
        if (asks && !input.stillNeeded?.trim()) {
          // The "needs you" words are what make it an ask, not what it asks about, so they don't count towards the match (BOS-1593).
          const asked = await checkOwnerAsk(db, { companyId: scope.companyId, ticketId: input.ticketId, question: said.replace(askPhrase, " ") }, { embedder: ownerAnswerEmbedder });
          if (asked.refusal) return fail(`${asked.refusal}. Check the live state before telling the owner they must act; if it really still needs them, pass stillNeeded saying what changed.`);
        }
      }
      // BOS-1797: a notification that asks the owner something Boss Man's record already answers is refused with the value.
      if (!input.stillNeeded?.trim()) {
        const answered = await ownerFactAnswered(db, { host: () => hostFacts.sync(), addons, companyId: scope.companyId }, [input.title, input.body]);
        if (answered?.kind === "settled") return fail(`Not sent. Boss Man already knows the answer to what this asks: ${answered.line}. Use that rather than asking the owner. If you believe the record is out of date, send it again with stillNeeded saying why.`);
      }
      const stillNeeded = input.stillNeeded?.trim() || null;
      const link = input.link ?? (input.ticketId ? `#/tickets/${input.ticketId}` : `#/runs/${scope.runId}`);
      const n = await notes.notify({ companyId: scope.companyId, agentId: scope.agentId, level: input.level, title: input.title, body: input.body ?? null, link, ticketId: input.ticketId ?? null, ...(stillNeeded ? { stillNeeded } : {}) });
      if (!n) return fail("Couldn't record that notification.");
      const links = await missingPageNote(db, scope.companyId, `${input.title}\n${input.body ?? ""}`);
      const sent = n.pushHeldReason
        ? `Saved in the feed as a ${n.level}; phone push held (${n.pushHeldReason}). If this is something the open card does not cover, such as a leak or an outage, send it again with stillNeeded saying why.`
        : n.level === input.level
          ? `Sent as a ${n.level}.`
          : `Sent as a ${n.level} instead of a ${input.level} (${n.demotedBy}).`;
      return text(`${sent}${links ? `\n\n${links}` : ""}`);
    },
  );

  server.registerTool(
    "feedback",
    {
      description:
        "Your company's feature requests. Anyone can: inbox (unprocessed feedback, oldest first; long notes are cut, note noteId reads one in full), features (each feature's id, status, rank, column, demand, priority and whether it is on the portal, kept off it or has a public summary; 60 a page, the answer gives total, from, to and a more note: pass q to search title and description, offset to continue; pass status open (not released or declined), one exact status, or all (the default, declined left out) to filter before paging, and tickets count to get each feature's ticket totals only, without the ticket list, which keeps the answer short), log (feedback you heard: text, optional from and title; set fromOutside when it came from outside the company). The CEO, product managers and Support agents also triage (a product manager or Support agent gives a reason, kept in the activity log): link (noteId, featureId, importance nice_to_have|important|critical, optional highlight copied exactly from the note), create_feature (title, optional description, optional objectiveId or milestoneId from board when the feature serves one), mark (noteId, state processed|archived). Support agents link notes to existing features and mark them processed or archived, but cannot create features: when no feature fits, hand the note to a product manager, or the CEO if there isn't one. The CEO, managers and product managers size features (size: featureId, effort 1 tiny to 5 huge, optional scores by the company's criteria, each 0 to 5, from features' criteria list, and a reason) and place them on the roadmap (update_feature: featureId plus any of objectiveId or milestoneId, rank 1 to 5, horizon now|next|later, status, publicSummary, publicTitle, portalVisible, keepOffPortal (true only: marking a feature sensitive; clearing that mark is the owner's job in the app), and a reason). Priority is value divided by effort, so an unsized feature can't be ranked: size the ones features lists with effort null. Rank is a person's own 1 to 5 ordering; horizon is the Now / Next / Later column (a feature being built always shows in Now). publicSummary is the feature's public roadmap blurb (up to 2000 plain characters): visitors see it, so use plain words with no internal names or secrets. portalVisible is the one switch that publishes a feature (the feedback portal and its public roadmap); showPublicly is retired and is only accepted as another name for portalVisible. Write the publicSummary first. On the feedback portal visitors see the public summary and, as its title, the public title (publicTitle, up to 200 plain characters) or the public summary's first line; portalVisible cannot be turned on for a feature that reads as security work (only the owner can do that in the app).",
      inputSchema: {
        action: z.enum(["inbox", "note", "features", "log", "link", "create_feature", "mark", "size", "update_feature"]),
        q: z.string().trim().max(200).optional(),
        offset: z.number().int().min(0).optional(),
        effort: z.number().int().min(1).max(5).optional(),
        rank: z.number().int().min(1).max(5).nullable().optional(),
        horizon: z.enum(HORIZONS).nullable().optional(),
        // "open" and "all" only filter the features list; update_feature takes one real status.
        status: z.enum([...FEATURE_STATUSES, "open", "all"]).optional(),
        tickets: z.enum(["full", "count"]).optional(),
        scores: z.record(z.string().min(1).max(100), z.number().int().min(0).max(5)).optional(),
        reason: z.string().trim().min(1).max(240).optional(),
        noteId: z.string().uuid().optional(),
        featureId: z.string().uuid().optional(),
        objectiveId: z.string().uuid().nullable().optional(),
        milestoneId: z.string().uuid().nullable().optional(),
        publicSummary: z.string().trim().max(2000).nullable().optional(),
        publicTitle: z.string().trim().max(200).nullable().optional(),
        showPublicly: z.boolean().optional(),
        portalVisible: z.boolean().optional(),
        keepOffPortal: z.literal(true).optional(),
        keepOffReason: z.string().trim().max(500).optional(),
        importance: z.enum(IMPORTANCE).optional(),
        highlight: z.string().max(2000).optional(),
        title: z.string().min(1).max(200).optional(),
        description: z.string().max(10_000).optional(),
        text: z.string().min(1).max(20_000).optional(),
        from: z.string().min(1).max(200).optional(),
        fromOutside: z.boolean().optional(),
        state: z.enum(["processed", "archived"]).optional(),
      },
    },
    async (input) => {
      try {
        if (input.action === "inbox") {
          const rows = await feedback.untriaged(scope.companyId, 20);
          if (!rows.length) return text("No unprocessed feedback.");
          return text(
            rows
              .map(({ note: n, customer }) => {
                // A visitor's name and title are untrusted too (BOS-1393, BOS-4261): for an untrusted note they go inside the block with the body.
                const from = customer ?? "someone anonymous";
                const head = n.untrusted
                  ? `Note ${n.id} via ${n.source}, ${n.createdAt.toISOString().slice(0, 10)}`
                  : `Note ${n.id} from ${from} via ${n.source}, ${n.createdAt.toISOString().slice(0, 10)}${n.title ? `: ${n.title}` : ""}`;
                const body = cut(n.text, 2000, () => `read it all with feedback note noteId=${n.id}`);
                return `${head}\n${n.untrusted ? untrusted(`feedback via ${n.source}`, `From: ${from}\n${n.title ? `Title: ${n.title}\n` : ""}${body}`) : body}`;
              })
              .join("\n\n"),
          );
        }
        if (input.action === "note") {
          if (!input.noteId) return fail("Give the noteId.");
          const { note: n } = await feedback.noteDetail(input.noteId, scope.companyId);
          return text(n.untrusted ? untrusted(`feedback via ${n.source}`, `${n.title ? `Title: ${n.title}\n` : ""}${n.text}`) : `${n.title ? `${n.title}\n` : ""}${n.text}`);
        }
        if (input.action === "features") {
          const all = await feedback.scored(scope.companyId);
          const { page, range } = pageFeatures(all.features, input.q, input.offset, input.status);
          const list = page.map((f) => ({ id: f.id, title: f.title, status: f.status, parentId: f.parentId, objectiveId: f.objectiveId, milestoneId: f.milestoneId, rank: f.rank, horizon: f.horizon, column: featureHorizon(f), demand: f.demand, people: f.customerCount, effort: f.effort, scores: Object.fromEntries(all.drivers.map((d) => [d.name, f.driverScores[d.id] ?? null])), value: f.value, priority: f.priority, portalVisible: f.portalVisible, keepOffPortal: f.keepOffPortal, hasPublicSummary: !!f.publicSummary?.trim(), tickets: input.tickets === "count" ? { total: f.tickets.total, done: f.tickets.done } : f.tickets }));
          return text(JSON.stringify({ ...range, criteria: all.drivers.map((d) => ({ name: d.name, weight: d.weight })), features: list }));
        }
        if (input.action === "update_feature") {
          const [me] = scope.agentId ? await db.select({ name: agents.name, role: agents.role, template: agents.template }).from(agents).where(eq(agents.id, scope.agentId)) : [];
          if (!me || (me.role !== "ceo" && me.role !== "manager" && me.template !== "product-manager")) return fail("Only the CEO, a manager or a product manager can place features on the roadmap.");
          if (!input.featureId) return fail("Give featureId.");
          if (input.status === "open" || input.status === "all") return fail(`status "${input.status}" only filters the features list. To change a feature, give one of: ${FEATURE_STATUSES.join(", ")}.`);
          const newStatus = input.status;
          // update_feature never saves a feature's title or description, so a title/description here would be silently
          // ignored; worse, it could be used as decoy text to slip a security-worded feature onto the portal (BOS-991).
          if (input.title !== undefined || input.description !== undefined) return fail("update_feature does not change a feature's title or description. Leave them out.");
          // showPublicly is retired: it never published anything. It is accepted only as an alias of portalVisible,
          // the one switch that publishes, so older agent habits do the real thing (and get the portal's security guard).
          const portalVisibleIn = input.portalVisible ?? input.showPublicly;
          if (input.showPublicly !== undefined && input.portalVisible !== undefined && input.showPublicly !== input.portalVisible) return fail("showPublicly is retired and means portalVisible. Give portalVisible only.");
          const changes = {
            ...(input.objectiveId !== undefined ? { objectiveId: input.objectiveId } : {}),
            ...(input.milestoneId !== undefined ? { milestoneId: input.milestoneId } : {}),
            ...(input.rank !== undefined ? { rank: input.rank } : {}),
            ...(input.horizon !== undefined ? { horizon: input.horizon } : {}),
            ...(newStatus !== undefined ? { status: newStatus } : {}),
            ...(input.publicSummary !== undefined ? { publicSummary: input.publicSummary } : {}),
            ...(input.publicTitle !== undefined ? { publicTitle: input.publicTitle } : {}),
            ...(portalVisibleIn !== undefined ? { portalVisible: portalVisibleIn } : {}),
            // An agent may mark a feature sensitive, but only the owner clears that mark: these agents read outside
            // feedback during triage, so a hostile note must not be able to talk one into publishing a marked feature.
            ...(input.keepOffPortal === true ? { keepOffPortal: true, ...(input.keepOffReason ? { keepOffReason: input.keepOffReason } : {}) } : {}),
          };
          if (!Object.keys(changes).length) return fail("Nothing to change: give objectiveId, milestoneId, rank (1 to 5), horizon (now, next or later), status, publicSummary, publicTitle, portalVisible or keepOffPortal (true only).");
          if (!input.reason) return fail("Say why in reason (up to 240 characters); it goes in the activity log.");
          // A feature the portal rule calls security work stays off the portal: agents read hostile feedback during
          // triage, so a note must not talk one into publishing it. Only the owner can tick it on in the app (BOS-991).
          // The guard also runs when this call rewrites the public text of a feature that is already on the portal
          // (BOS-1420), judged on the feature as it would be left, since visitors see that text too.
          let tickRefused = false;
          if (portalVisibleIn === true || input.publicSummary !== undefined || input.publicTitle !== undefined) {
            const target = await feedback.feature(input.featureId, scope.companyId);
            const facts = await feedback.portalFacts(scope.companyId, target.areaId, target.driverScores as Record<string, number | null>);
            // Whether the feature would be on the portal after this call: the tick in this call, else the stored one.
            const wouldBePortalVisible = (portalVisibleIn ?? target.portalVisible) && !(input.keepOffPortal ?? target.keepOffPortal);
            // A public-text edit on a feature that is off the portal saves as it always has (BOS-1420).
            if (portalVisibleIn === true || wouldBePortalVisible) {
              // Judge what a visitor would see: the stored public title and the public summary (the one being written in
              // this call if there is one, else the stored one). update_feature never saves title/description, so the input
              // title and description must not be used here, and they are refused above as decoys (BOS-991, BOS-1419).
              const publicSummary = input.publicSummary !== undefined ? input.publicSummary : target.publicSummary;
              const publicTitle = input.publicTitle !== undefined ? input.publicTitle : target.publicTitle;
              const verdict = portalVerdict({
                title: target.title,
                description: target.description,
                publicTitle,
                publicSummary,
                ...facts,
                keepOffPortal: input.keepOffPortal ?? target.keepOffPortal,
                hasPublicSummary: !!publicSummary?.trim(),
              });
              if (verdict.reason === "security") {
                const refusal = "This feature reads as security work, so it stays off the feedback portal. Only the owner can put it there, in the Features page.";
                // Text visitors would see at once (the feature is already on the portal and this call rewrites its public
                // text) is refused whole, saving nothing. A refused tick alone drops only the tick (BOS-2850).
                const publicTextShownNow = target.portalVisible && !target.keepOffPortal && (input.publicSummary !== undefined || input.publicTitle !== undefined);
                if (publicTextShownNow || portalVisibleIn !== true) return fail(refusal);
                delete (changes as { portalVisible?: boolean }).portalVisible;
                tickRefused = true;
                if (!Object.keys(changes).length) return fail(refusal);
              }
            }
          }
          const f = await feedback.updateFeature(input.featureId, changes, scope.companyId);
          const parts = [
            input.objectiveId !== undefined ? (input.objectiveId ? "linked it to an objective" : "unlinked its objective") : null,
            input.milestoneId !== undefined ? (input.milestoneId ? "put it in a milestone" : "took it out of its milestone") : null,
            input.rank !== undefined ? `rank ${input.rank ?? "none"}` : null,
            input.horizon !== undefined ? `column ${input.horizon ?? "automatic"}${f.status === "in_progress" ? " (a feature being built is always in Now)" : ""}` : null,
            input.status !== undefined ? `status ${input.status}` : null,
            input.publicSummary !== undefined ? (input.publicSummary ? "wrote its public summary" : "cleared its public summary") : null,
            input.publicTitle !== undefined ? (input.publicTitle ? "wrote its public title" : "cleared its public title") : null,
            portalVisibleIn !== undefined && !tickRefused ? (portalVisibleIn ? "put it on the feedback portal" : "took it off the feedback portal") : null,
            input.keepOffPortal === true ? `kept it off the portal (sensitive${input.keepOffReason ? `: ${input.keepOffReason}` : ""})` : null,
          ].filter(Boolean);
          await record(db, { companyId: scope.companyId, agentId: scope.agentId, kind: "feature_updated", summary: `${me.name} placed "${f.title}" on the roadmap: ${parts.join(", ")}. ${input.reason}` });
          if (tickRefused) return text(`Updated "${f.title}": ${parts.join(", ")}. The portal tick was refused and portalVisible is unchanged: this feature reads as security work, so it stays off the feedback portal. Only the owner can put it there, in the Features page.`);
          return text(`Updated "${f.title}": ${parts.join(", ")}.`);
        }
        if (input.action === "size") {
          const [me] = scope.agentId ? await db.select({ name: agents.name, role: agents.role, template: agents.template }).from(agents).where(eq(agents.id, scope.agentId)) : [];
          if (!me || (me.role !== "ceo" && me.role !== "manager" && me.template !== "product-manager")) return fail("Only the CEO, a manager or a product manager can size features.");
          if (!input.featureId || (input.effort === undefined && !input.scores)) return fail("Give featureId and effort (1 to 5), scores, or both.");
          if (!input.reason) return fail("Say why in reason (up to 240 characters); it goes in the activity log.");
          const drivers = await feedback.drivers(scope.companyId);
          const driverScores: Record<string, number> = {};
          for (const [name, v] of Object.entries(input.scores ?? {})) {
            const d = drivers.find((x) => x.name.toLowerCase() === name.toLowerCase() || x.id === name);
            if (!d) return fail(`No criterion called ${name}. Criteria: ${drivers.map((x) => x.name).join(", ") || "none set up yet"}.`);
            driverScores[d.id] = v;
          }
          const f = await feedback.updateFeature(input.featureId, { ...(input.effort !== undefined ? { effort: input.effort } : {}), ...(Object.keys(driverScores).length ? { driverScores } : {}) }, scope.companyId);
          await record(db, { companyId: scope.companyId, agentId: scope.agentId, kind: "feature_sized", summary: `${me.name} sized "${f.title}"${input.effort !== undefined ? `: effort ${input.effort}` : ""}${Object.keys(input.scores ?? {}).length ? `, ${Object.entries(input.scores!).map(([k, v]) => `${k} ${v}`).join(", ")}` : ""}. ${input.reason}` });
          return text(`Sized "${f.title}".`);
        }
        if (input.action === "log") {
          if (!input.text) return fail("Give the feedback as text.");
          const n = await feedback.createNote(scope.companyId, {
            text: input.text,
            title: input.title ?? null,
            source: "agent",
            customer: input.from ? { name: input.from } : null,
            untrusted: input.fromOutside ?? false,
            createdByAgentId: scope.agentId,
          });
          return text(`Logged as note ${n.id}.`);
        }
        // The CEO and product managers triage (BOS-1359); Support also links and marks, but never creates features.
        const [me] = scope.agentId ? await db.select({ role: agents.role, template: agents.template, name: agents.name }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId))) : [];
        const support = !!me && isSupportAgent(me);
        if (!me || (me.role !== "ceo" && me.template !== "product-manager" && !support)) return fail("Only your company's CEO, a product manager or a Support agent triages feedback. You can log it and read it.");
        if (input.action === "create_feature" && support) return fail("Support agents link notes to existing features and mark them processed or archived, but can't create features. Hand the note to your company's product manager, or the CEO if there isn't one, to create one.");
        const by = me.name ?? "the CEO";
        if (me.role !== "ceo" && !input.reason) return fail("Say why in reason (up to 240 characters); it goes in the activity log.");
        const logTriage = (summary: string) => record(db, { companyId: scope.companyId, agentId: scope.agentId, ticketId: null, kind: "feedback_triaged", summary: `${by} ${summary}${input.reason ? `: ${input.reason}` : ""}` });
        if (input.action === "link") {
          if (!input.noteId || !input.featureId) return fail("Give noteId and featureId.");
          await feedback.link(input.noteId, { featureId: input.featureId, importance: input.importance ?? "important", highlight: input.highlight ?? null, createdBy: by }, scope.companyId);
          await logTriage(`linked a feedback note to feature ${input.featureId}`);
          return text("Linked.");
        }
        if (input.action === "create_feature") {
          if (!input.title) return fail("Give the feature a title.");
          const existing = (await feedback.scored(scope.companyId)).features.find((f) => f.title.toLowerCase() === input.title!.toLowerCase());
          if (existing) return text(`Feature ${existing.id} "${existing.title}" already exists; link to it.`);
          const f = await feedback.createFeature(scope.companyId, { title: input.title, description: input.description ?? null, objectiveId: input.objectiveId ?? null, milestoneId: input.milestoneId ?? null, keepOffPortal: input.keepOffPortal ?? false, keepOffReason: input.keepOffReason ?? null, createdByAgentId: scope.agentId });
          await logTriage(`created the feature "${f.title}"`);
          return text(`Created feature ${f.id}.${await relatedTicketsNote(db, scope.companyId, `${input.title}\n${input.description ?? ""}`, { embedder: ticketEmbedder })}`);
        }
        if (!input.noteId || !input.state) return fail("Give noteId and state.");
        await feedback.updateNote(input.noteId, { state: input.state }, scope.companyId);
        await logTriage(`marked a feedback note ${input.state}`);
        return text(`Marked ${input.state}.`);
      } catch (err) {
        if (err instanceof FeedbackError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "handoff",
    {
      description:
        "CEO only. Write the handoff for your next chapter, which starts with a fresh conversation: what you're in the middle of, what you've promised and to whom, pending decisions and your recommendations, risks you're watching, and anything not yet in your notes. Calling it again replaces the previous handoff.",
      inputSchema: { summary: z.string().min(1).max(20_000) },
    },
    async ({ summary }) => {
      const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
      if (me?.role !== "ceo" || !scope.agentId) return fail(TOOL_AUDIENCE.handoff!.refusal);
      const c = await chapters.writeHandoff(scope.agentId, summary);
      if (!c) return fail("You have no open chapter to hand off from.");
      return text(`Handoff saved for chapter ${c.number + 1}.`);
    },
  );

  registerDecisionTools(server, db, { decisions, review, notes, retro, alerts, hostFacts, addons, selfDeployCards }, scope, noteRunTicket, hooks);


  server.registerTool(
    "pa_verdict",
    {
      description: "For CEOs: mark one of your PA's answers correct or wrong, with a note on what was off. The ids are in the \"PA answers to check\" part of your brief. This only keeps score; it changes nothing else.",
      inputSchema: { answerId: z.string().uuid(), verdict: z.enum(["correct", "wrong"]), note: z.string().max(1000).optional() },
    },
    async ({ answerId, verdict, note }) => {
      const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
      if (me?.role !== "ceo") return fail(TOOL_AUDIENCE.pa_verdict!.refusal);
      return (await pa.verdict(scope.companyId, answerId, verdict, note)) ? text(`Marked ${verdict}.`) : fail("No PA answer with that id in your company.");
    },
  );

  // The server view is the CEO's (BOS-224), in its chat and its runs: it names the server's work,
  // so it is not registered for a worker's run, however safe its contents are filtered.
  if (withServerStatus) {
    server.registerTool(
      "server_status",
      {
        description:
          "A read-only view of the server, for when you or the owner need to know what is actually running. With no section it returns a short summary (under 8,000 characters), so it fits in chat: stack and stackWhy, runLimits (with because), mergeChecks, mergeTrainOn, one line per merge slot and its phase, the landing turns, the count of open faults, and every section's name and size with how to read it. Pass section=<name> to read one section whole (and offset=<chars> if a long one is cut); with no section you never get the whole block, which is too big for chat. Say Boss Man is up only when stack says healthy: one server answering is not enough. stack is healthy, degraded or down, and stackWhy gives the reasons (for example a failed or partial last deploy, which stays degraded until a later deploy result replaces it). Sections: colours (both blue/green servers), database (when it last started), server (role, live commit, uptime, this process's memory), deploy (the live commit and when it went live, the last result and message), stalls (freezes over 1 s with memory, GC and requests in flight), slowOwnerRoutes (owner page loads over 5 s, and lastDay: every owner screen over the last 24 h), runLimits (the all-companies and per-company run limits in force, with how many work runs each has going; limit is the number in force and saved the owner's saved number; when allCompanies or background is lower than saved, because says why (a server update's hold), since since when and until when the update's current step ends, and mergeChecks.paused says new merge checks wait for the same hold, so never ask the owner whether they meant a lower number; a waiting wake held 'at a concurrency limit: all companies' waits for the first, 'this company' for the second, and 'this agent is busy' for the agent's own run), mergeFailures (failed merge attempts in the last hour, a count per reason), mergeEstimates (the banner's last-one-expected time against what really landed), mergeChecks (how many merges run a check (running) and how many wait on GitHub CI (waitingForGithub); GitHub waits use no machine, so they are beside the running figure and a merge waiting on GitHub is not idle), mergeTrain (the merge queue per project: the merge slots, who holds each slot with its phase (waiting for GitHub CI since 14:05 UTC, ciSince, ciRunning), who waits, tickets held to land alone, and since when a slot stood empty or nothing landed), landingTurns (empty while the merge queue runs, because it uses no landing turn: read mergeTrain slots then; otherwise the holder, its cap and phase, and the queue), checks (the check queue and whether main is red), wakes, runs, errors (secrets redacted), permissions, syntheticUsage (the plan's quota), claudeQuota (each Claude subscription's newest stored quota reports), planShares (how far, in points, the split of each subscription's week between companies is from the plan's own meter, per full week kept, and how many times the normal rise counts as outside use), addons (ntfy, Tailscale and Penpot: not_set_up, taken_down, stopped, needs_login, running or unknown; only 'running' means it is up, 'taken_down' means it was set up before and stopped on purpose; for ntfy, running means only that ntfy accepted the last push, not that the phone got it: say a push reached the phone only when ntfy.phone.confirmedAt is later than the push, or the owner says so; ntfy.phoneType is the owner's phone (android, iphone, both or unknown): when unknown, ask the owner), hostFacts, holdRecords (the last 5 update holds and their banner's exact words; for a runner update, stages gives the start, end and minutes of the trial, runner build, drain and swap, null when that stage was not recorded), updateWaits, maintenance, faults (the stuck-work ledger: each open fault and 7 days of tallies), faults open count, releaseWindows, staging, ownerSetup, eventWatches, cpuReserve, netguardAllow, migration, runner, workspaceDisk (the runner's last stored workspace disk report: workspacesGb is the figure on the Workspaces line of Settings → Runner, with when it was read, the runner's whole-folder sizes, this company's own ticket copy sizes biggest first, capped at a stated limit with the total count (see tickets), and scratch (the stored kept-scratch total in bytes and GiB, folder count, folders over the 5 GiB per-ticket ceiling, when the scratch reading was taken, groups by ticket state (doneOrCancelled, watching, otherOpen, unmatched) with folder count and size, finishedOver7h (done or cancelled tickets whose state changed more than 7 hours before the reading whose folder is still there: count, total and the largest 10 by reference and size) and the largest 10 folders overall by reference, state and size; scratch.reported false only when nothing has been stored for it, never for a stored empty list); reported false when none has arrived), diskCard (the Server health disk card's last stored figures: every line's name, size, ceiling when it has one and what is inside it (the folders' splits), used and total, and when the oldest stored folder report was read (null when unknown); reported false when no report has been stored yet; the same service and reports the card reads). It changes nothing and shows no other company's tickets, runs or errors.",
        inputSchema: { section: z.string().max(60).optional(), offset: z.number().int().min(0).optional() },
      },
      async ({ section, offset }) => {
        const status = await serverStatus.status(scope.companyId);
        if (!section) return text(JSON.stringify(serverStatusSummary(status), null, 2));
        const read = sectionPart(status, section, offset ?? 0);
        if (!Object.hasOwn(status, section) || section === "stack" || section === "stackWhy") {
          return fail(`No section "${section}". Sections: ${read.keys.join(", ")} (stack and stackWhy are in the summary: call with no section).`);
        }
        const shown = `${section} (${read.size.toLocaleString("en-US")} chars)${
          offset ? ` from char ${offset.toLocaleString("en-US")}` : ""
        }:\n\n${read.part}${read.nextOffset !== null ? `\n\n… continue with server_status section="${section}" offset=${read.nextOffset}` : ""}`;
        return text(shown);
      },
    );
  }

  server.registerTool(
    "devices",
    {
      description:
        "The owner's recorded screens (BOS-641), read-only. Each profile is one of the owner's own browsers, measured there: CSS width and height, pixel ratio, touch (coarse pointer), display-mode (standalone or browser), and the measured pixel heights of 100vh, 100dvh, 100svh, 100lvh and the visual viewport, once at load and again after the first scroll (the phone toolbar shows on load and hides after a scroll). A layout or sizing ticket that names a device is accepted at this profile: write a rendering test (headless browser at the exact figures) rather than a CSS-text test, and take any imitated toolbar or safe-area gap from the readings here, saying so in the test. A CSS-text test never counts as the rendering check. Only screen facts are kept; a device the owner hasn't opened Boss Man on won't appear.",
      inputSchema: {},
    },
    async () => text(JSON.stringify(await deviceProfiles.allRenderable())),
  );

  if (skip?.size) (server.registerTool as unknown) = originalRegister;
}



/**
 * Tools every run has, chat included (R69, R71, R77): the wiki, the skill library, and reading
 * the company's tickets, so an agent can look things up instead of saying it can't see them.
 */
/** Opening a picture or file the owner attached, or a screenshot an agent attached, in every kind of run. */
function registerViewImage(server: McpServer, images: Services["images"], scope: Scope) {
  server.registerTool(
    "open_attachment",
    {
      description: "Open something the owner attached. In a task, a message or the chat, a picture appears as ![name](/api/ticket-images/<id>) and a file as [📎 name](/api/ticket-images/<id>); open each one with this tool (pass the id) before you act on it. Pictures come back as images, text files as text, PDFs as a document, and a .zip (such as a company export) as a listing of its entries plus the text files inside it. Long text comes in parts; pass offset to read the rest.",
      inputSchema: { id: z.string().uuid(), offset: z.number().int().min(0).optional() },
    },
    async ({ id, offset }) => {
      const a = await images.forCompany(id, scope.companyId);
      if (!a) return fail("No attachment with that id in your company.");
      if (scope.agentId) await images.recordOpen(id, scope.companyId, scope.agentId);
      const bytes = Buffer.from(a.bytes);
      const label = a.caption ? `${a.name}: ${a.caption}` : a.name;
      if (a.type.startsWith("image/")) return { content: [{ type: "image" as const, data: bytes.toString("base64"), mimeType: a.type }, { type: "text" as const, text: label }] };
      // Text comes in parts so a long log reaches the agent whole, never silently cut.
      if (a.type === "text/plain") {
        const body = bytes.toString("utf8");
        return text(`${label}\n\n${cut(body, CAP, (m) => `continue with open_attachment id=${id} offset=${m}`, offset)}`);
      }
      if (a.type === "application/pdf") return { content: [{ type: "resource" as const, resource: { uri: `bossman:attachment/${id}`, mimeType: a.type, blob: bytes.toString("base64") } }, { type: "text" as const, text: `${label} (PDF)` }] };
      // A zip (BOS-228) comes back as its file listing plus the text files inside, in parts like any long text.
      if (a.type === "application/zip") {
        try {
          const body = readZip(bytes);
          return text(`${label} (zip)\n\n${cut(body, CAP, (m) => `continue with open_attachment id=${id} offset=${m}`, offset)}`);
        } catch (err) {
          if (err instanceof ZipReadError) return fail(`${label}: ${err.message}`);
          throw err;
        }
      }
      return text(`${label} is a ${a.type} file of ${bytes.length} bytes that can't be shown as text or a picture. Ask the owner what's in it, or for a PDF or text copy.`);
    },
  );
}

function registerSharedTools(server: McpServer, db: Db, { notes, wiki, skills, skillProposals, review, agents: team, launcher }: Pick<Services, "notes" | "wiki" | "skills" | "skillProposals" | "review" | "agents" | "launcher">, scope: Scope, wake?: McpHooks["wake"]) {
  server.registerTool(
    "network_guard_addresses",
    { description: "See the hosts and ports listed in the network guard settings for your company, including server-wide entries, company extras and automatic entries such as tool servers and Git hosts.", inputSchema: {} },
    async () => {
      const [global, company] = await Promise.all([launcher.netguardConfig(), launcher.guardAddresses(scope.companyId)]);
      const serverWide = global?.allow ?? null;
      return text(JSON.stringify({ serverWide, serverWideNote: serverWide === null ? "The server-wide list is unavailable." : serverWide.length === 0 ? "No server-wide entries are configured." : null, company, extrasNote: company.extras.length === 0 ? "No extra addresses are configured for your company." : null, rule: GUARD_REFUSAL_RULE.slice(2) }));
    },
  );
  server.registerTool(
    "tickets",
    {
      description:
        "Look up your company's tickets. Each has a reference like HOL-12, which you can use anywhere this tool takes a ticketId. find (optional q to search titles and descriptions, or a reference, optional state, optional assignee: an agent's name, exact, any case, optional since: an ISO time, only tickets created at or after it or finished (merged, or done) at or after it, each row's \"since\" says created and/or finished, optional noFeature: true, only tickets with no feature, optional milestone: a milestone's id or exact title, only its tickets, its own or through their feature, open and merged-not-done unless you give a state, each with merged and countsTowardPointsLeft (and notCountedBecause), plus a line with the milestone's points left) lists matches, 40 a page, newest activity first, with their ids and references, createdAt, size (points, or \"no size\"), milestone (id and title, or null; a ticket's own, else its feature's), feature (id and title, or null) and, for watching tickets, watchEndsAt (the Board's watch end date or \"no end date\", plus watchEndDefault: true when using the 14-day default); a line after the list gives the total, when state=watching a count of matching watches with no end date, and when more exist, \"continue with tickets find offset=N\" (pass offset for the next page); read (ticketId) gives one ticket: description (long ones are cut; pass offset to continue), state, assignee, watch end date when watching, its branch, what it produced (wiki pages, repo files, links) and its recent conversation; file (ticketId, path, optional offset) reads a file from that ticket's work in the repo, such as a document it wrote, even if it was never merged; long files come in parts of 40000 characters; check_log (ticketId, optional jobId, optional offset) without a jobId lists the ticket's failed checks (job id, kind, time, first failing line); with a jobId it reads that job's whole redacted log, kept 14 days; record_failure (ticketId, optional jobId, cause, fix: each up to 300 characters) records what caused a failed check of that ticket and how it was fixed, once you have proven it: the next check, on any ticket, that fails with the same signature (its first failing step and what failed there: the test and its message, the error line, or the step's output, with paths, ids, hashes, times and numbers left out; a failure whose log names nothing specific is refused) gets a \"Seen before\" line with your cause, fix and this ticket on its bounce message. Without a jobId it records the ticket's newest failure, which also covers GitHub CI at the gate. Recording the same signature again replaces its cause and fix.",
      inputSchema: { action: z.enum(["find", "read", "file", "check_log", "record_failure"]), cause: z.string().min(1).max(KNOWN_FAILURE_TEXT_MAX).optional(), fix: z.string().min(1).max(KNOWN_FAILURE_TEXT_MAX).optional(), q: z.string().max(200).optional(), state: z.enum(STATES).optional(), ticketId: z.string().max(40).optional(), path: z.string().max(500).optional(), offset: z.number().int().min(0).optional(), jobId: z.string().uuid().optional(), assignee: z.string().max(100).optional(), since: z.string().max(40).optional(), noFeature: z.boolean().optional(), milestone: z.string().max(200).optional() },
    },
    async ({ action, q, state, ticketId: given, path, offset, jobId, assignee, since, noFeature, milestone, cause, fix }) => {
      const asRef = given ? REF.exec(given) : null;
      const ref = await refsOf(db, scope.companyId);
      const idStartsWith = (p: string) => sql`${tickets.id}::text like ${`${p.toLowerCase()}%`}`;
      let ticketId = asRef
        ? (await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, scope.companyId), eq(tickets.number, Number(asRef[1])))))[0]?.id
        : given && z.string().uuid().safeParse(given).success ? given : undefined;
      // A unique 8-character id prefix finds the ticket; several matches are listed (BOS-435).
      if (given && !ticketId && ID_PREFIX.test(given)) {
        const hits = await db.select({ id: tickets.id, number: tickets.number, title: tickets.title }).from(tickets).where(and(eq(tickets.companyId, scope.companyId), idStartsWith(given))).limit(10);
        if (hits.length > 1) return fail(`${hits.length} tickets start with ${given}; use the reference or the full id:\n${hits.map((h) => `- ${ref(h).ref ?? h.id}: ${h.title} (id ${h.id})`).join("\n")}`);
        ticketId = hits[0]?.id;
      }
      if (given && !ticketId) return fail(`No ticket ${given} in your company.`);
      if (action === "file") {
        if (!ticketId || !path) return fail("Give the ticketId and the file's path in the repo.");
        try {
          const f = await review.readFile(ticketId, path, scope.companyId);
          return text(`${path} (from the ticket's ${f.from === "worktree" ? "worktree" : "branch"}${f.truncated ? "; cut off at 256 KB" : ""}):\n\n${cut(f.text, CAP, (m) => `continue with tickets file offset=${m}`, offset)}`);
        } catch (err) {
          if (err instanceof ReviewError) return fail(err.message);
          throw err;
        }
      }
      if (action === "record_failure") {
        // BOS-3671: the known-failures record, shown as "Seen before" on the next bounce with the same signature.
        if (!ticketId || !cause?.trim() || !fix?.trim()) return fail("Give the ticketId of the ticket whose check failed, the cause and the fix (each up to 300 characters).");
        const found = await failureSignatureFor(db, scope.companyId, ticketId, jobId);
        if (found === "none") return fail(`${jobId ? "That job is not a failed check of this ticket" : "This ticket has no failed check on record"}. List its failed checks with tickets check_log.`);
        if (found === "unspecific") return fail("Not recorded: that failure's log says that a step failed but not what failed (no failing test, no specific error line, no step output), so the cause would be shown on unrelated failures of the same step too.");
        const { signature } = found;
        const r = await recordKnownFailure(db, { companyId: scope.companyId, signature, cause, fix, foundTicketId: ticketId, agentId: scope.agentId ?? null }, { wakeCeo: wake ? (ceo, note) => wake(ceo, { reason: "alert", note, ticketId: null }) : undefined });
        return text(`${r.updated ? "Updated" : "Recorded"} the known failure with signature: ${signature}\nThe next check that fails with this signature gets on its bounce message: ${seenBeforeLine({ cause: r.cause, fix: r.fix, foundRef: await refOf(db, scope.companyId, ticketId) })}${r.dropped.length ? `\nThe record was full (${KNOWN_FAILURES_MAX}), so the one matched longest ago was dropped; the CEO ${r.ceoWoken ? "was told" : "was told earlier today"}.` : ""}`);
      }
      if (action === "check_log") {
        // BOS-1228: the whole, redacted log of a failed check job of this company's ticket.
        if (!ticketId) return fail("Give the ticketId of the ticket whose check failed.");
        // BOS-1723: no jobId lists the ticket's failed checks; the newest log is often a different failure from the one asked about.
        if (!jobId) {
          const list = await failedChecksText(db, scope.companyId, ticketId);
          return list ? text(list) : fail("This ticket has no failed check on record.");
        }
        const kept = await checkQueue(db).readLog(scope.companyId, ticketId, jobId);
        if (!kept) return fail(`No kept check log for that ${jobId ? "job" : "ticket"}. A log is kept for ${FULL_LOG_RETENTION_DAYS} days after a failed check; a passed, stopped or older check has none, and a runner older than this change sent only the log tail.`);
        return text(`Full log of the ${kept.scope} check job ${kept.jobId}${kept.endedAt ? ` (ended ${kept.endedAt.toISOString()})` : ""}, redacted:\n\n${cut(kept.log, CAP, (m) => `continue with tickets check_log offset=${m}`, offset)}`);
      }
      if (action === "find") {
        const byRef = q ? REF.exec(q.trim()) : null;
        const byPrefix = q && ID_PREFIX.test(q.trim()) ? q.trim() : null;
        const like = q?.trim() && !byRef ? `%${q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%` : null;
        // BOS-2262: an assignee name filters exactly (any case); the page is 40 and the answer says when more exist.
        const who = assignee?.trim();
        // BOS-2280: since = created at or after it, or finished (merged, else done with its last activity) at or after it.
        let sinceAt: Date | null = null;
        if (since) {
          sinceAt = new Date(since);
          if (Number.isNaN(sinceAt.getTime())) return fail(`since "${since}" is not a time. Give an ISO time such as 2026-11-20T00:00:00Z.`);
        }
        const finishedAtSql = sql`coalesce(${tickets.mergedAt}, ${tickets.lastActivityAt})`;
        const finishedSince = sinceAt ? sql`(${tickets.systemState} = 'done' and ${finishedAtSql} >= ${sinceAt.toISOString()}::timestamptz)` : undefined;
        // BOS-2720: milestone lists a milestone's tickets (its own or through their feature, as the Roadmap counts them),
        // open and merged-not-done unless a state is given, cancelled left out, each saying whether it counts toward points left.
        let ms: { id: string; title: string } | null = null;
        if (milestone?.trim()) {
          const found = await findMilestone(db, scope.companyId, milestone);
          if ("error" in found) return fail(found.error);
          ms = found;
        }
        const inMilestone = ms ? and(sql`${milestoneOfTicket} = ${ms.id}`, sql`${tickets.outcome} is distinct from 'cancelled'`) : undefined;
        const where = and(eq(tickets.companyId, scope.companyId), inMilestone, ms && !state ? ne(tickets.systemState, "done") : undefined, state ? eq(tickets.systemState, state) : undefined, sinceAt ? or(sql`${tickets.createdAt} >= ${sinceAt.toISOString()}::timestamptz`, finishedSince) : undefined, noFeature ? isNull(tickets.featureId) : undefined, who ? sql`lower(${agents.name}) = ${who.toLowerCase()}` : undefined, byRef ? eq(tickets.number, Number(byRef[1])) : undefined, like ? or(ilike(tickets.title, like), ilike(tickets.body, like), byPrefix ? idStartsWith(byPrefix) : undefined) : undefined);
        if (who) {
          const named = await db.select({ name: agents.name }).from(agents).where(and(eq(agents.companyId, scope.companyId), sql`lower(${agents.name}) = ${who.toLowerCase()}`));
          if (!named.length) return fail(`No agent called "${who}" in your company. Give the name exactly as the board shows it (any case).`);
        }
        const start = offset ?? 0;
        const rows = await db
          .select({ id: tickets.id, companyId: tickets.companyId, number: tickets.number, title: tickets.title, state: tickets.systemState, version: tickets.version, outcome: tickets.outcome, assignee: agents.name, createdAt: tickets.createdAt, finishedAt: sql<Date | null>`case when ${tickets.systemState} = 'done' then ${finishedAtSql} end`, featureId: tickets.featureId, featureTitle: features.title, recurring: tickets.recurring, urgent: tickets.urgent, lastActivityAt: tickets.lastActivityAt, stateNote: tickets.stateNote, stateNoteAt: tickets.stateNoteAt, stateNoteStaleAt: tickets.stateNoteStaleAt, stateNoteStaleReason: tickets.stateNoteStaleReason, size: tickets.size, milestoneId: milestoneOfTicket, milestoneTitle: milestones.title, mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, goLiveWait: tickets.goLiveWait, watchUntil: tickets.watchUntil, liveAt: tickets.liveAt, mergedAt: tickets.mergedAt, acceptanceCriteria: tickets.acceptanceCriteria, checksTicketId: tickets.checksTicketId, checksCriterion: tickets.checksCriterion })
          .from(tickets)
          .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
          .leftJoin(features, eq(features.id, tickets.featureId))
          .leftJoin(milestones, sql`${milestones.id} = ${milestoneOfTicket}`)
          .where(where)
          .orderBy(desc(tickets.lastActivityAt))
          .limit(40)
          .offset(start);
        const pageEnds = await watchEndsFor(
          db,
          rows.map((r) => ({ id: r.id, companyId: r.companyId, mergeCommit: r.mergeCommit, noCode: r.noCode, mergedAt: r.mergedAt, liveAt: r.liveAt, watchUntil: r.watchUntil, acceptanceCriteria: r.acceptanceCriteria, stateNote: r.stateNote, checksTicketId: r.checksTicketId, checksCriterion: r.checksCriterion, goLiveWait: r.goLiveWait, systemState: r.state, outcome: r.outcome })),
        );
        const json = JSON.stringify(
          rows.map(({ featureId, featureTitle, finishedAt, recurring, urgent, size, milestoneId, milestoneTitle, mergeCommit, noCode: _nc, goLiveWait, watchUntil, liveAt, mergedAt, acceptanceCriteria: _ac, checksTicketId: _ct, checksCriterion: _cc, companyId: _co, ...r }) => {
            const out = withNote(ref(r));
            const fin = finishedAt ? new Date(finishedAt) : null;
            const madeSince = sinceAt ? [...(r.createdAt >= sinceAt ? ["created"] : []), ...(fin && fin >= sinceAt ? ["finished"] : [])] : undefined;
            const notCounted = ms ? notInPointsLeft({ size, state: r.state, mergeCommit, goLiveWait }) : null;
            const plan = ms ? { ...(mergeCommit && r.state !== "done" ? { merged: true } : {}), countsTowardPointsLeft: notCounted === null, ...(notCounted ? { notCountedBecause: notCounted } : {}) } : {};
            const watch = r.state === "watching"
              ? (() => {
                  const w = pageEnds.get(r.id) ?? { endsAt: null, explicit: false };
                  return { watchEndsAt: w.endsAt ? w.endsAt.toISOString() : "no end date", ...(w.endsAt && !w.explicit ? { watchEndDefault: true } : {}) };
                })()
              : {};
            return { ...out, size: sizeOut(size), milestone: milestoneOut(milestoneId, milestoneTitle), feature: featureId ? { id: featureId, title: featureTitle } : null, ...plan, ...watch, ...(recurring ? { recurring: true } : {}), ...(urgent ? { urgent: true } : {}), ...(madeSince ? { since: madeSince } : {}) };
          }),
        );
        const [{ n: total } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(tickets).leftJoin(agents, eq(agents.id, tickets.assigneeAgentId)).leftJoin(features, eq(features.id, tickets.featureId)).where(where);
        const end = start + rows.length;
        // BOS-3949: when listing Watching tickets, count watches with no end date across the whole matching set (not just this page).
        let watchLine = "";
        if (state === "watching") {
          const allWatching = await db
            .select({ id: tickets.id, companyId: tickets.companyId, state: tickets.systemState, outcome: tickets.outcome, stateNote: tickets.stateNote, mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, watchUntil: tickets.watchUntil, liveAt: tickets.liveAt, mergedAt: tickets.mergedAt, acceptanceCriteria: tickets.acceptanceCriteria, checksTicketId: tickets.checksTicketId, checksCriterion: tickets.checksCriterion, goLiveWait: tickets.goLiveWait })
            .from(tickets)
            .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
            .leftJoin(features, eq(features.id, tickets.featureId))
            .where(where);
          const allEnds = await watchEndsFor(
            db,
            allWatching.map((w) => ({ id: w.id, companyId: w.companyId, mergeCommit: w.mergeCommit, noCode: w.noCode, mergedAt: w.mergedAt, liveAt: w.liveAt, watchUntil: w.watchUntil, acceptanceCriteria: w.acceptanceCriteria, stateNote: w.stateNote, checksTicketId: w.checksTicketId, checksCriterion: w.checksCriterion, goLiveWait: w.goLiveWait, systemState: w.state, outcome: w.outcome })),
          );
          let noDate = 0;
          let defaulted = 0;
          for (const w of allWatching) {
            const we = allEnds.get(w.id) ?? { endsAt: null, explicit: false };
            if (!we.endsAt) noDate++;
            else if (!we.explicit) defaulted++;
          }
          watchLine = `\nWatching end dates: ${noDate} of ${allWatching.length} matching ${allWatching.length === 1 ? "watch has" : "watches have"} no end date${defaulted ? ` (${defaulted} ${defaulted === 1 ? "uses" : "use"} the 14-day default)` : ""}.`;
        }
        // The milestone's whole open set, whatever the other filters or page, so the line matches the Roadmap's points left.
        let msLine = "";
        if (ms) {
          const open = await db
            .select({ size: tickets.size, state: tickets.systemState, mergeCommit: tickets.mergeCommit, goLiveWait: tickets.goLiveWait })
            .from(tickets)
            .leftJoin(features, eq(features.id, tickets.featureId))
            .where(and(eq(tickets.companyId, scope.companyId), inMilestone, ne(tickets.systemState, "done")));
          const counted = open.filter((t) => notInPointsLeft(t) === null);
          const unsized = open.filter((t) => notInPointsLeft(t) === "no size").length;
          msLine = `\nMilestone "${ms.title}" (id ${ms.id}): ${counted.reduce((n, t) => n + effectiveSize(t.size), 0)} points left in ${counted.length} sized open tickets${unsized ? `; ${unsized} open ${unsized === 1 ? "ticket has" : "tickets have"} no size and ${unsized === 1 ? "adds" : "add"} nothing` : ""}.${state ? "" : " Done tickets are left out; pass state=done to list them."}`;
        }
        return text(`${json}\n\nShowing ${rows.length ? `${start + 1} to ${end}` : "none"} of ${total} matching tickets (newest activity first).${end < total ? ` More exist: continue with tickets find offset=${end} (same q, state, assignee, since, noFeature and milestone).` : ""}${watchLine}${msLine}`);
      }
      if (!ticketId) return fail("Give the ticketId to read.");
      const [row] = await db
        .select({ t: tickets, project: projects.name, repoUrl: projects.repoUrl, assignee: agents.name })
        .from(tickets)
        .innerJoin(projects, eq(projects.id, tickets.projectId))
        .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
        .where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
      if (!row) return fail("No ticket with that ID in your company.");
      // BOS-2720: its milestone as the Roadmap counts it (its own, else its feature's).
      const [msRow] = await db
        .select({ id: milestones.id, title: milestones.title })
        .from(tickets)
        .leftJoin(features, eq(features.id, tickets.featureId))
        .innerJoin(milestones, sql`${milestones.id} = ${milestoneOfTicket}`)
        .where(eq(tickets.id, ticketId));
      const size = sizeOut(row.t.size);
      const sizeMilestone = `Size: ${size === "no size" ? "no size" : `${size} ${size === 1 ? "point" : "points"}`}. Milestone: ${msRow ? `"${msRow.title}" (id ${msRow.id})` : "none"}.`;
      const made = await wiki.artifacts(ticketId);
      const talk = await conversationLines(db, ticketId);
      const pics = await db.select({ id: ticketImages.id, name: ticketImages.name, caption: ticketImages.caption }).from(ticketImages).where(and(eq(ticketImages.ticketId, ticketId), eq(ticketImages.companyId, scope.companyId), sql`${ticketImages.type} like 'image/%'`)).orderBy(asc(ticketImages.createdAt));
      const t = row.t;
      const note = stateNoteLine(t, new Date());
      // The sign-off in plain words, from the decisions themselves (BOS-503): agents can't see decision state otherwise.
      const signoff = t.systemState === "review" ? signoffLine(await signoffState(db, t)) : null;
      const signoffLog = await signoffHistory(db, ticketId);
      const mergeState = t.systemState === "review" ? await review.mergeState(ticketId) : null;
      const hv = t.systemState === "review" ? await holdView(db, ticketId) : null;
      // BOS-2870: Boss Man's own hold names itself, and a ready reviewer hold says since when the holder was asked.
      const holdLine = hv ? `Merge held by ${hv.system ? "Boss Man" : hv.reviewer ?? "a reviewer"} (${hv.label}): ${hv.reason}.${hv.ready ? (hv.system ? " What it waited for is done; Boss Man releases it by itself." : ` What it waited for is done; ${hv.reviewer ?? "the reviewer"} re-checks and releases it${hv.readySince ? ` (asked at ${hv.readySince.slice(11, 16)} UTC; asked again after 1 h, and a card goes up after 2 h)` : ""}.`) : ""}` : null;
      const openReviews = t.systemState === "review" ? await openReviewLines(db, t) : [];
      const ciLine = await review.branchChecksLine(ticketId, scope.companyId);
      // BOS-2907: GitHub's images job per architecture and how far install-images.test.sh got, for Docker-only criteria.
      const imagesLines = await review.imagesJobLines(ticketId, scope.companyId);
      // BOS-3681: the go-live line reads the branch only when the recorded merge shows live, so it can say "partly live".
      const liveLine = await goLiveLine(db, t, () => review.branchHasLaterCommits(t.id, scope.companyId));
      // BOS-3949 / BOS-4626: the Board's watch end date (or "no end date"), from the same look-up work.ts uses.
      const watchLine = t.systemState === "watching"
        ? await (async () => {
            const w = (await watchEndsFor(db, [t])).get(t.id) ?? { endsAt: null, explicit: false };
            if (!w.endsAt) return "Watch ends: no end date.";
            return `Watch ends: ${w.endsAt.toISOString().slice(0, 16).replace("T", " ")} UTC${w.explicit ? "" : " (14-day default)"}.`;
          })()
        : null;
      // BOS-3123: an unmerged branch that changes GitHub workflows says its new CI steps have not run yet.
      const workflowLine = t.branch && !t.mergeCommit && ["in_progress", "review", "blocked"].includes(t.systemState)
        ? await review.diff(t.id, scope.companyId).then((d) => workflowWarningLine(changedWorkflowFiles(d.files.map((f) => f.path))), () => "")
        : "";
      // BOS-3953: the plan reads against the live cards and tickets it names ("Out of date" when one closed).
      const ceoPlan = ceoPlanText({ ...t, ceoPlan: await planShown(db, scope.companyId, t.ceoPlan) }, new Date(), 2000);
      // One page covers the whole thing, description through conversation, so a long owner message is
      // followed rather than cut; the whole text is paged by offset, and a long line is split and continued.
      const head = [
        `# ${t.title}`,
        `Ticket ${ref(t).ref ?? ""} (id ${t.id}) in project "${row.project}". State: ${t.systemState}${t.outcome ? ` (${t.outcome})` : ""}. Version: ${t.version}. Assigned to: ${row.assignee ?? (t.assignedToOwner ? "the owner" : "nobody")}. Risk: ${t.risk ?? "medium"}. ${sizeMilestone}${t.recurring ? " Recurring: yes." : ""}${t.urgent ? " Urgent: yes." : ""}`,
        ...(note ? [note] : []),
        ...(signoff ? [signoff] : []),
        ...(signoffLog ? [signoffLog] : []),
        ...(mergeState ? [`Merge state: ${mergeState}.`] : []),
        ...(holdLine ? [holdLine] : []),
        ...openReviews,
        ...(ciLine ? [ciLine] : []),
        ...(imagesLines ?? []),
        ...(liveLine ? [liveLine] : []),
        ...(watchLine ? [watchLine] : []),
        ...(t.systemState === "blocked" && t.blockedUntil ? [`Blocked until ${t.blockedUntil.toISOString().slice(0, 16).replace("T", " ")} UTC${t.blockedUntilReason ? `: ${t.blockedUntilReason}` : ""}.`] : []),
        t.branch ? `Branch: ${t.branch}${row.repoUrl ? ` in ${row.repoUrl}` : ""}${t.mergeCommit ? `, merged as ${t.mergeCommit}` : ", not merged"}.` : "No branch yet.",
        ...(workflowLine ? [`WARNING: ${workflowLine}`] : []),
        "",
        "## Description",
        t.body || "(none)",
        ...(t.acceptanceCriteria?.length
          ? ["", "## Acceptance criteria", ...criterionLines(t.acceptanceCriteria, t.stateNote)]
          : []),
        ...(t.ownerSetup?.trim() ? ["", "## After it goes live, the owner will need to", ...t.ownerSetup.trim().split(/\r?\n/).map((l) => `- ${l.trim()}`)] : []),
        ...(t.fixesLive?.trim() ? ["", "## Fixes live", `${t.fixesLive.trim()} (when it merges, the deploy card is marked urgent and the owner is paged once).`] : []),
        ...(ceoPlan ? ["", "## CEO plan", ceoPlan] : []),
        ...(t.plan && t.planApprovedAt ? ["", "## Approved plan", t.plan] : []),
        "",
        "## What it produced",
        ...(made.length ? made.map((m) => (m.kind === "wiki_page" ? `- wiki page ${m.slug} (read it with wiki read)` : m.kind === "url" ? `- link ${m.url}` : `- repo file ${m.path}${m.ref ? ` at ${m.ref}` : ""} (read it with tickets file)`)) : ["(nothing attached)"]),
        "",
        ...(pics.length ? ["## Images (put one in a wiki page with the Markdown shown)", ...pics.map((i) => `- ${imageMarkdown((i.caption || i.name).replace(/[\][()\n\r]/g, ""), i.id)}`), ""] : []),
        "## Recent conversation",
        ...(talk.length ? talk : ["(none)"]),
      ];
      const full = head.join("\n");
      return text(cut(full, CAP, (m) => `continue with tickets read ticketId=${t.id} offset=${m}`, offset));
    },
  );

  server.registerTool(
    "whats_new",
    { description: "What changed in your company since your last run, as of now: your open tickets and decisions, changes that touch them, and what other agents are running. The CEO gets the whole company. The same brief you got at the start of this run; it doesn't mark anything as seen.", inputSchema: {} },
    async () => {
      const [me] = scope.agentId ? await db.select({ role: agents.role, since: agents.briefSeenAt }).from(agents).where(eq(agents.id, scope.agentId)) : [];
      if (!me) return fail("Only agents have a brief.");
      return text(await buildBrief(db, { companyId: scope.companyId, agentId: scope.agentId, role: me.role, since: me.since, now: new Date() }));
    },
  );

  // The agent admin tools (skills through set_agent_picture) live in mcp-agent-admin.ts (BOS-298 step 15).
  registerAgentAdminTools(server, db, { notes, skills, skillProposals, agents: team }, scope);

  server.registerTool(
    "wiki",
    {
      description:
        "The company wiki: Markdown pages in nested folders, shared by the owner and agents. list (optional q to search), read (slug; a page over 8000 characters comes back as an outline, then read one part with section=\"Heading\" or \"Parent > Heading\", or the text in parts with offset), write (title, body, folder such as \"Research/Competitors\" to file it, optional slug to update a page — a different folder moves it — and optional ticketId when it's a ticket's output), append (slug, entry, optional heading and position), history (slug: every version of a page, newest first, with its size and who saved it; pass offset to page further back when a page has a long history) and restore (slug and version id: put an old version back as a new version), edit_lesson (CEO only: correct the wording of one saved lesson without touching the other lines — give project (a project's name or id) for a project brief's Lessons section, or company: true for a company-wide lesson, plus from (the exact wording now saved) and to (the corrected wording); a project brief keeps the change in its page history), and attach (link a repo file — path and branch or commit as ref — or a web url to a ticket as its output). write always sets the whole page: it takes no section or offset (those are for read). A write to an existing page that would remove more than about a quarter of its text, or any of its headings, is refused unless you pass replace: true; only the CEO or the owner may replace a page another agent created. A page of 40,000 characters or more can only be shortened by passing both replace: true and confirmReplace set to the page's slug; never do that to a log. For a running log (a release log, a cock-ups log, a status page) never re-send the whole body to write: add one entry with append, which inserts it under a heading (newest first by default after the heading's intro text, or position \"oldest\" at the end of that heading's own text, or bottom at the end of the whole section) or at the top or the end of the page, and never shortens the page (one entry is a line or two, at most 20,000 characters). An append needs a real heading: \"intro\" (the text above the first heading) is refused, and an entry whose code fence (```) never closes is refused so it can't swallow the page after it. If a page was wiped, history shows the full version and restore puts it back; the CEO and the page's last writer may restore. Put documents you produce (research, specs, reports, how-tos) in the wiki with the ticket's id, so the owner can read them from the ticket. A page shows pictures inline: attach each one to the ticket with attach_image (which gives the Markdown), or reuse one already on a ticket (tickets read lists its image ids), and put ![caption](/api/ticket-images/ID) in the page. Never commit images to the repo. Link pages with [[slug]] or [[slug#Section heading]]; reads show a page's links and what links to it.",
      inputSchema: {
        action: z.enum(["list", "read", "write", "append", "history", "restore", "edit_lesson", "attach"]),
        q: z.string().max(200).optional(),
        slug: z.string().max(500).optional(),
        folder: z.string().max(400).optional(),
        title: z.string().max(200).optional(),
        body: z.string().max(200_000).optional(),
        ticketId: z.string().uuid().optional(),
        path: z.string().max(500).optional(),
        ref: z.string().max(200).optional(),
        url: z.string().max(2000).optional(),
        section: z.string().max(300).optional(),
        offset: z.number().int().min(0).optional(),
        replace: z.boolean().optional(),
        confirmReplace: z.string().max(300).optional(),
        entry: z.string().max(20_000).optional(),
        position: z.enum(["top", "bottom", "oldest"]).optional(),
        revisionId: z.string().uuid().optional(),
        heading: z.string().max(300).optional(),
        limit: z.number().int().min(1).max(HISTORY_PAGE_MAX).optional(),
        project: z.string().max(200).optional(),
        company: z.boolean().optional(),
        from: z.string().max(10_000).optional(),
        to: z.string().max(10_000).optional(),
      },
    },
    async (input) => {
      const by = { agentId: scope.agentId, runId: scope.runId };
      // BOS-3517: the reserved company-lessons row is hidden from agents: they can't list, read or change it.
      const reserved = (slug?: string) => !!slug && normalSlug(slug) === COMPANY_LESSONS_SLUG;
      const reservedRefusal = () => fail("The company's company-wide lessons are kept by the owner only: agents cannot read, add, change or delete them. Ask the owner to remove one on the Decisions page under Company-wide lessons.");
      try {
        switch (input.action) {
          case "list": {
            const hits = (input.q?.trim() ? await wiki.search(scope.companyId, input.q) : []).filter((h) => h.slug !== COMPANY_LESSONS_SLUG);
            if (hits.length)
              return text(hits.map((h) => `${h.slug} — ${h.title} › ${h.path}\n  ${h.snippet}\n  read: wiki read slug="${h.slug}" section="${h.path}"`).join("\n\n"));
            return text(JSON.stringify((await wiki.list(scope.companyId, input.q)).filter((p) => p.slug !== COMPANY_LESSONS_SLUG).map((p) => ({ slug: p.slug, folder: p.folder, title: p.title, updatedAt: p.updatedAt }))));
          }
          case "read": {
            if (!input.slug) return fail("Give the page's slug.");
            if (reserved(input.slug)) return reservedRefusal();
            const p = await wiki.get(scope.companyId, input.slug);
            // The exact app link, so an agent (or the CEO) pastes it rather than guessing the format (BOS-356).
            const link = `#/wiki/${scope.companyId}/${p.slug}`;
            const sections = splitSections(p.body);
            const outline = (error?: string) =>
              [
                ...(error ? [error, ""] : []),
                `# ${p.title}`,
                `${p.body.length} characters, ${sections.length} sections:`,
                ...sections.map((s) => `- ${s.path} (${s.ownEnd - s.start} chars): ${p.body.slice(s.start, s.ownEnd).split("\n").find((l) => l.trim() && !/^#+\s/.test(l))?.trim().slice(0, 100) ?? ""}`),
                "",
                `Read a section with section="<heading>", or the whole page in parts with offset=0.`,
                `Link: ${link}`,
              ].join("\n");
            let body: string;
            let shown: string;
            if (input.section) {
              const s = findSection(sections, input.section);
              if (!s) return text(outline(`No section "${input.section}" on this page.`));
              shown = p.body.slice(s.start, s.end);
              body = `# ${p.title} > ${s.path}\n\n${shown}`;
            } else if (input.offset !== undefined || p.body.length <= OUTLINE_OVER) {
              shown = p.body.slice(input.offset ?? 0, (input.offset ?? 0) + CAP);
              body = `${input.offset ? "" : `# ${p.title}\n\n`}${cut(p.body, CAP, (m) => `continue with offset=${m}`, input.offset ?? 0)}`;
            } else return text(outline());
            const l = await wiki.links(scope.companyId, p.slug, shown);
            return text([body, ...(l.links.length ? [`Links: ${l.links.join(", ")}`] : []), ...(l.linkedFrom.length ? [`Linked from: ${l.linkedFrom.join(", ")}`] : []), `Link: ${link}`].join("\n\n"));
          }
          case "write": {
            if (reserved(input.slug)) return reservedRefusal();
            if (!input.title || input.body === undefined) return fail("Give a title and a body.");
            // section and offset are for read: write always sets the whole page, so ignore them at your peril (BOS-430).
            if (input.section !== undefined) return fail("write has no section argument: it replaces the whole page. To add an entry under a heading, use append; to read one section, use read with section.");
            if (input.offset !== undefined) return fail("write has no offset argument: it replaces the whole page. To read the page in parts, use read with offset.");
            if (input.ticketId) {
              const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, input.ticketId, scope.agentId);
              if (reviewWrite) return fail(reviewWrite);
            }
            const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
            const r = await wiki.write(scope.companyId, { slug: input.slug, folder: input.folder, title: input.title, body: input.body, ticketId: input.ticketId ?? null, replace: input.replace, confirmReplace: input.confirmReplace, isCeo: me?.role === "ceo", ...by });
            const link = `#/wiki/${scope.companyId}/${r.page.slug}`;
            return text(`${r.created ? "Created" : "Updated"} ${link}${input.ticketId ? ", linked to the ticket" : ""}. Pass link "${link}" to notify_owner when you tell the owner about it.`);
          }
          case "append": {
            if (!input.slug) return fail("Give the page's slug.");
            if (reserved(input.slug)) return reservedRefusal();
            if (input.entry === undefined) return fail("Give the entry to add.");
            if (input.section !== undefined) return fail("append has no section argument: give the heading to add under as heading.");
            if (input.replace !== undefined) return fail("append adds an entry and never replaces the page; to replace it, use write with the whole body.");
            const r = await wiki.append(scope.companyId, { slug: input.slug, entry: input.entry, heading: input.heading, position: input.position, title: input.title, ticketId: input.ticketId ?? null, agentId: scope.agentId, runId: scope.runId });
            const link = `#/wiki/${scope.companyId}/${r.page.slug}`;
            return text(`Added the entry${r.where} of ${link} (${r.size.toLocaleString("en-GB")} characters now)${input.ticketId ? ", linked to the ticket" : ""}. Pass link "${link}" to notify_owner when you tell the owner about it.`);
          }
          case "history": {
            // Every saved version, newest first; offset pages further back (BOS-496), so a page with a
            // long history still shows the version from before a wipe.
            if (!input.slug) return fail("Give the page's slug.");
            if (reserved(input.slug)) return reservedRefusal();
            const p = await wiki.get(scope.companyId, input.slug);
            const offset = input.offset ?? 0;
            const rows = await wiki.versions(scope.companyId, p.slug, { offset, limit: input.limit });
            if (!rows.length)
              return text(`${p.slug} has ${p.revisionCount} saved ${p.revisionCount === 1 ? "version" : "versions"}${offset ? `; there is none at offset ${offset}` : ""}.`);
            const more = offset + rows.length < p.revisionCount ? `\n\nMore: wiki history slug="${p.slug}" offset=${offset + rows.length}` : "";
            return text(
              `# ${p.title} (${p.slug}): ${p.body.length.toLocaleString("en-GB")} characters now, ${p.revisionCount} version${p.revisionCount === 1 ? "" : "s"}, newest first. Showing versions ${offset + 1} to ${offset + rows.length}:\n` +
                rows.map((r) => `- ${r.id} · ${r.createdAt.toISOString()} · ${r.agent ?? "the owner"} · ${r.size.toLocaleString("en-GB")} chars${r.runId ? ` · run #/runs/${r.runId}` : ""}`).join("\n") +
                `\n\nPut one back with restore (slug and version id). A restore is itself a new version, so it can be undone.${more}`,
            );
          }
          case "restore": {
            if (!input.slug) return fail("Give the page's slug.");
            if (reserved(input.slug)) return reservedRefusal();
            if (!input.revisionId) return fail("Give the version id (from history).");
            const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
            const r = await wiki.restore(scope.companyId, { slug: input.slug, revisionId: input.revisionId, agentId: scope.agentId, runId: scope.runId, isCeo: me?.role === "ceo" });
            const link = `#/wiki/${scope.companyId}/${r.page.slug}`;
            return text(`Restored ${link} to that version (${r.size.toLocaleString("en-GB")} characters), kept as a new version so it can be undone. Pass link "${link}" to notify_owner when you tell the owner about it.`);
          }
          case "edit_lesson": {
            const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
            if (me?.role !== "ceo") return fail("Only your company's CEO can correct a saved lesson.");
            if (input.from === undefined || input.to === undefined) return fail("Give the saved lesson as from and the corrected wording as to.");
            if (input.company && input.project) return fail("Give either project or company: true, not both.");
            if (!input.company && !input.project) return fail("Give project (a project's name or id) or company: true.");
            const project = input.company ? null : await findProject(db, scope, input.project);
            if (!input.company && !project) return fail(`No active project called ${input.project}.`);
            const r = await editLesson(db, { companyId: scope.companyId, company: !!input.company, projectId: project?.id, from: input.from, to: input.to, isCeo: true, agentId: scope.agentId, runId: scope.runId });
            if (input.company) return text(`Corrected the company-wide lesson; "${r.from}" is now "${r.to}".`);
            const link = `#/wiki/${scope.companyId}/${r.slug}`;
            return text(`Corrected the lesson in ${r.title} (${r.slug}); the previous wording is in the page history. "${r.from}" is now "${r.to}". Link: ${link}`);
          }
          case "attach": {
            if (!input.ticketId) return fail("Give the ticketId it belongs to.");
            const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, input.ticketId, scope.agentId);
            if (reviewWrite) return fail(reviewWrite);
            await wiki.attach(scope.companyId, { ticketId: input.ticketId, title: input.title ?? "", path: input.path ?? null, ref: input.ref ?? null, url: input.url ?? null, ...by });
            return text("Linked to the ticket.");
          }
        }
      } catch (err) {
        if (err instanceof WikiError) return fail(err.message);
        throw err;
      }
    },
  );

}


const NUDGE_DESCRIPTION =
  "Call a colleague over: hand something to them or ask them a question, by name (or id), in your own company. Pass the ticket it's about, if any, and say why in a sentence or two. If they're working on that ticket now it reaches them straight away; otherwise they're woken with it. Not for routine updates: those go in ticket_reply or the ticket's state note. A few nudges per colleague every ten minutes at most, none back and forth about the same ticket, and a company-wide limit each hour.";
const NUDGE_INPUT = { agent: z.string().min(1), ticketId: z.string().uuid().optional(), why: z.string().min(1).max(500), quotesUrgent: QUOTES_URGENT };
/** Run tools the owner chat replaces with its own version (BOS-224). */
const CHAT_SKIP: ReadonlySet<string> = new Set(["create_ticket", "nudge"]);
/** The run tools a non-CEO agent's owner chat adds (BOS-1300): replying on a ticket, booking and clearing its own checks, and attaching a picture. */
const CHAT_WORKER_RUN_TOOLS: ReadonlySet<string> = PROFILE_TOOLS.chatWorker;

/**
 * The owner chat's tools (v1.1): the board, plus the CEO's own run tools (BOS-224). Tickets it
 * makes are the owner's, not an agent's, and go through the same checks as the board's own forms.
 */
function buildChatServer(db: Db, services: Services, scope: Scope, hooks: McpHooks, withRunTools: boolean, workerTools = false, who: ToolCaller = null) {
  const { work, planning, feedback, notes, wiki, skills, skillProposals, review, agents: team, images, ticketChat } = services;
  // Wrapped before any tool registers, or the registrars below keep the plain one (BOS-758). BOS-3722: the caller's tool table last, so it is the outer wrapper.
  const server = offerByAudience(traceCalls(guardSecrets(new McpServer({ name: "bossman", version: "0.1.0" })), db, scope.runId, scope.companyId), who);
  // BOS-1300: an ordinary agent's chat also gets the ticket tools its runs have for its own tickets: reply, and book or clear a check.
  // Each of those already limits itself to the caller's company and (checks, moves) to the caller's own tickets.
  if (workerTools) {
    const originalRegister = server.registerTool.bind(server);
    server.registerTool = ((name: string, config: never, cb: never) => (CHAT_WORKER_RUN_TOOLS.has(name) ? originalRegister(name, config, cb) : undefined)) as never;
    registerRunTools(server, db, services, scope, hooks, CHAT_SKIP, false);
    server.registerTool = originalRegister as never;
  }
  // The CEO gets the same tools in its chat as in its runs, except create_ticket and nudge, which
  // have chat versions below (BOS-224). Another agent's chat keeps the board tools only: its runs
  // may be deliberately restricted (BOS-58), and a chat must not widen them. No tool here edits
  // code or runs a command.
  if (withRunTools) registerRunTools(server, db, services, scope, hooks, CHAT_SKIP);
  registerListMyWork(server, db, scope);
  registerRequestNote(server, db, scope, hooks);
  registerSharedTools(server, db, { notes, wiki, skills, skillProposals, review, agents: team, launcher: services.launcher }, scope, hooks.wake);
  registerViewImage(server, images, scope);
  registerOwnerAnswers(server, db, scope, services.ownerAnswerEmbedder);
  registerAgentSetup(server, db, scope);
  registerFiguresReading(server, db, { funding: services.funding, now: services.now, readDiff: (ticketId, companyId) => services.review.diff(ticketId, companyId) }, scope);
  const ownTicket = async (id: string) => (await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, id), eq(tickets.companyId, scope.companyId))))[0] ?? null;
  const workFail = (err: unknown) => {
    if (err instanceof WorkError) return fail(err.message);
    throw err;
  };

  registerBoard(server, db, scope);
  registerRoadmap(server, db, work, services.planning, services.decisions, scope);
  registerTicketMoves(server, db, { review, work, feedback, skillProposals, hostFacts: services.hostFacts, checkRequests: services.checkRequests }, scope, hooks, true);
  registerNotes(server, db, scope, true, { ticketChat });

  // So an agent asked in chat for something it can't do here asks the colleague who can, instead of the owner.
  server.registerTool("nudge", { description: NUDGE_DESCRIPTION, inputSchema: NUDGE_INPUT }, async ({ agent, ticketId, why, quotesUrgent }) => {
    if (!scope.agentId || !hooks.nudge) return fail("Only an agent's run can nudge.");
    const urgentHold = quotesUrgent === true ? null : await ceoUrgentHold(db, scope, why, ticketId);
    if (urgentHold) return fail(urgentHold);
    const r = await hooks.nudge({ runId: scope.runId, fromAgentId: scope.agentId, to: agent, ticketId, why });
    return r.ok ? text(`Nudged: ${r.delivered}.${await wipQueuedNote(db, ticketId)}`) : fail(r.error);
  });

  server.registerTool(
    "create_ticket",
    {
      description:
        "Create a ticket for the owner. Give the project by name when there's more than one. Rate its risk: trivial, low, medium (the default), high or critical. Optionally put it in a milestone, assign it to an agent by name, and list tickets it waits on. Size (1, 2, 3, 5 or 8) is optional here; the CEO sizes the tickets it plans.",
      inputSchema: {
        title: z.string().min(1).max(200),
        body: z.string().max(10_000).optional(),
        project: z.string().optional(),
        size: z.number().refine(isTaskSize, `Size is one of ${SIZE_SCALE}.`).optional(),
        risk: z.enum(RISK_TIERS).optional(),
        planFirst: z.boolean().optional(),
        milestoneId: z.string().uuid().optional(),
        assignee: z.string().optional(),
        waitsOn: z.array(z.string().uuid()).max(20).optional(),
        featureId: z.string().uuid().optional(),
        acceptanceCriteria: acceptanceCriteriaSchema.optional(),
        noCode: z.boolean().optional(),
      },
    },
    async (input) => {
      const ps = await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.companyId, scope.companyId), isNull(projects.archivedAt)));
      const p = input.project ? ps.find((x) => x.name.toLowerCase() === input.project!.toLowerCase()) : ps.length === 1 ? ps[0] : undefined;
      if (!p) return fail(ps.length ? `Name the project: one of ${ps.map((x) => x.name).join(", ")}.` : "The company has no projects yet; the owner creates them on the Board.");
      let assigneeAgentId: string | undefined;
      if (input.assignee) {
        const a = (await currentAgents(db, scope.companyId)).find((x) => x.name.toLowerCase() === input.assignee!.toLowerCase());
        if (!a) return fail(`No active agent called ${input.assignee}. Use board to see who there is.`);
        assigneeAgentId = a.id;
      }
      for (const id of input.waitsOn ?? []) if (!(await ownTicket(id))) return fail(`No ticket ${id} in this company.`);
      const badPage = pageClauseRefusal(input.acceptanceCriteria ?? []) ?? runnerBlindRefusal(readCriteria(input.acceptanceCriteria ?? []));
      if (badPage) return fail(badPage);
      try {
        const t = await work.createTicket(p.id, { title: input.title, body: input.body ?? null, risk: input.risk, size: input.size as TaskSize | undefined, planFirst: input.planFirst, milestoneId: input.milestoneId, assigneeAgentId, featureId: input.featureId, acceptanceCriteria: input.acceptanceCriteria, noCode: input.noCode }, { holdAssignWake: true });
        try {
          for (const id of input.waitsOn ?? []) await work.addDependency(t.id, { ticketId: id }, scope.agentId);
        } finally {
          await work.assigned(t.id);
        }
        // A code ticket nobody can pick up cleanly gets a nudge, but it is still created (BOS-595).
        const thin = input.noCode ? "" : thinTicketWarning(input.body, input.assignee);
        return text(`Created #/tickets/${t.id} "${t.title}" in ${p.name}${t.planFirst ? " (plan first)" : ""}.${await wipQueuedNote(db, t.id)}${criteriaWarning(input.acceptanceCriteria)}${await stagingWarning(db, scope.companyId, stagingTexts(input.acceptanceCriteria, input.body))}${thin}`);
      } catch (err) {
        return workFail(err);
      }
    },
  );

  server.registerTool(
    "log_feedback",
    {
      description: "File feedback the owner passes on (a customer's email, a call, their own idea) in the company's feedback inbox, as they said it. Give who it's from if the owner said.",
      inputSchema: { text: z.string().min(1).max(20_000), from: z.string().min(1).max(200).optional(), title: z.string().min(1).max(200).optional() },
    },
    async ({ text: body, from, title }) => {
      const n = await feedback.createNote(scope.companyId, { text: body, title: title ?? null, source: "chat", customer: from ? { name: from } : null });
      return text(`Filed in the feedback inbox: #/feedback/${scope.companyId}/${n.id}`);
    },
  );

  server.registerTool(
    "features",
    { description: "The company's feature requests, highest priority first: id, title, status, rank, column, demand and priority. 60 a page: the answer gives total, from, to and \"more\"; pass q to search title and description and offset to continue. Pass featureId to create_ticket to deliver one.", inputSchema: { q: z.string().trim().max(200).optional(), offset: z.number().int().min(0).optional() } },
    async ({ q, offset }) => {
      const all = await feedback.scored(scope.companyId);
      const { page, range } = pageFeatures(all.features, q, offset);
      return text(JSON.stringify({ ...range, features: page.map((f) => ({ id: f.id, title: f.title, status: f.status, rank: f.rank, horizon: f.horizon, column: featureHorizon(f), demand: f.demand, priority: f.priority, link: `#/features/${scope.companyId}/${f.id}` })) }));
    },
  );

  server.registerTool(
    "create_feature",
    {
      description: "Add a feature to the company's feature requests (it starts as an idea, and goes on the feedback portal by default unless it reads as security work). Give a title and a description: the problem, who it's for, what done looks like, what's out of scope and the risk. Pass objectiveId or milestoneId from board when it serves one. If it should be held off the portal for a reason other than security, pass keepOffPortal true and a short keepOffReason: the owner is asked whether to keep it off or publish it. Pass the returned id as featureId to create_ticket to deliver it. A released feature is baselined: an enhancement to it is a new feature (this tool), not another ticket on the old one; only a bug fix that restores what it promised joins it, with update_ticket exceptionReason.",
      inputSchema: { title: z.string().min(1).max(200), description: z.string().max(10_000).optional(), objectiveId: z.string().uuid().optional(), milestoneId: z.string().uuid().optional(), keepOffPortal: z.boolean().optional(), keepOffReason: z.string().trim().max(500).optional() },
    },
    async (input) => {
      const existing = (await feedback.scored(scope.companyId)).features.find((f) => f.title.toLowerCase() === input.title.toLowerCase());
      if (existing) return text(`Feature ${existing.id} "${existing.title}" already exists; use its id as featureId.`);
      try {
        const f = await feedback.createFeature(scope.companyId, { title: input.title, description: input.description ?? null, objectiveId: input.objectiveId ?? null, milestoneId: input.milestoneId ?? null, keepOffPortal: input.keepOffPortal ?? false, keepOffReason: input.keepOffReason ?? null, createdByAgentId: scope.agentId });
        return text(`Created feature ${f.id} "${f.title}": #/features/${scope.companyId}/${f.id}${await relatedTicketsNote(db, scope.companyId, `${input.title}\n${input.description ?? ""}`, { embedder: services.ticketEmbedder })}`);
      } catch (err) {
        if (err instanceof FeedbackError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "link_tickets",
    {
      description: "Make one ticket wait on another: ticketId can't start until waitsOnTicketId is merged on main (the default, the same as create_ticket and update_ticket waitsOn), or until it is done with until \"done\". A ticket with an after-merge watch of a day or more is done only when the watch ends, so waiting on it until done needs untilReason (one line, kept on the link); the waiting ticket's assignee is woken once when the other ticket merges, to confirm it still needs done.",
      inputSchema: {
        ticketId: z.string().uuid(),
        waitsOnTicketId: z.string().uuid(),
        until: z.enum(["merged", "done"]).optional().describe("When the wait ends: the other ticket's merge on main (merged, the default) or its done state (done)."),
        untilReason: z.string().trim().min(1).max(240).optional().describe("With until done: one line on why the wait must last until done. Required when the other ticket has an after-merge watch of a day or more."),
      },
    },
    async ({ ticketId, waitsOnTicketId, until, untilReason }) => {
      if (!(await ownTicket(ticketId))) return fail("No such ticket in this company.");
      try {
        const dep = await work.addDependency(ticketId, { ticketId: waitsOnTicketId, until, untilReason }, scope.agentId);
        return text(`#/tickets/${ticketId} now waits on #/tickets/${waitsOnTicketId} until it is ${dep.until}.`);
      } catch (err) {
        return workFail(err);
      }
    },
  );

  server.registerTool(
    "set_milestone",
    { description: "Put a ticket in a milestone, or take it out with milestoneId null.", inputSchema: { ticketId: z.string().uuid(), milestoneId: z.string().uuid().nullable() } },
    async ({ ticketId, milestoneId }) => {
      if (!(await ownTicket(ticketId))) return fail("No such ticket in this company.");
      try {
        await work.updateTicket(ticketId, { milestoneId });
        return text(milestoneId ? `#/tickets/${ticketId} is in the milestone now.` : `#/tickets/${ticketId} has no milestone now.`);
      } catch (err) {
        return workFail(err);
      }
    },
  );

  return server;
}

export async function mcpRoutes(app: FastifyInstance, db: Db, services: Services, hooks: McpHooks = {}) {
  const handler = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    const [scope] = token
      ? await db
          .select({ companyId: runTokens.companyId, agentId: runTokens.agentId, runId: runTokens.runId })
          .from(runTokens)
          // A token works only while its own run is live (BOS-513): a copy left in a file stops working when the run ends. A token whose run row is missing is refused too (inner join).
          .innerJoin(runsTable, eq(runsTable.id, runTokens.runId))
          .where(and(eq(runTokens.tokenHash, hashToken(token)), gt(runTokens.expiresAt, new Date()), isNull(runsTable.endedAt)))
      : [];
    if (!scope) return reply.code(401).send({ error: "unknown_or_expired_run_token" });

    // Stateless: a fresh server and transport per request.
    const [run] = await db.select({ purpose: runsTable.purpose }).from(runsTable).where(eq(runsTable.id, scope.runId));
    // A PA gets its read-only server whatever woke it (R87).
    const [me] = scope.agentId ? await db.select({ duty: agents.duty, role: agents.role, template: agents.template, companyId: agents.companyId }).from(agents).where(eq(agents.id, scope.agentId)) : [];
    // BOS-3722: who is calling, for the tool table (an agent id from another company is no CEO here).
    const who: ToolCaller = me && me.companyId === scope.companyId ? { role: me.role, template: me.template ?? null, holdsBranchTicket: await holdsBranchTicket(db, scope.companyId, scope.agentId!) } : null;
    // The Scrum Master gets its restricted server for its own runs (BOS-58); the owner's chat with it keeps the chat tools.
    const retroAgent = !!scope.agentId && run?.purpose !== "chat" && me?.duty !== "assistant" && (await services.retro.isRetroAgent(scope.companyId, scope.agentId));
    // The server view is the CEO's alone (BOS-224). In chat, only the CEO also gets its run tools:
    // another agent's chat stays board-only, so it can't outgrow its run's restrictions (BOS-58).
    const ceo = who?.role === "ceo";
    const server =
      me?.duty === "assistant"
        ? buildPaServer(db, services, scope, { registerSharedTools, registerViewImage, registerBoard, registerListMyWork })
        : run?.purpose === "chat"
          ? buildChatServer(db, services, scope, hooks, ceo, me ? runCapabilities(me, true).chatTools === "worker" : false, who)
          : me?.duty === SCRUM_MASTER_DUTY
            ? buildServer(db, services, scope, hooks, SCRUM_MASTER_TOOLS, retroAgent, false, who)
            : buildServer(db, services, scope, hooks, undefined, retroAgent, ceo, who);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close().catch(() => undefined); // BOS-4031: a closing session never ends the process
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  app.post("/mcp", handler);
  app.get("/mcp", handler);
  app.delete("/mcp", handler);
}
