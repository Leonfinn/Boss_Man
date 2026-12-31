// The ticket tools, moved out of mcp.ts unchanged (BOS-298 step 15): create_ticket, update_ticket,
// assign_ticket, set_ticket_state, set_ticket_risk, schedule_check and clear_check. Registered from the
// same places and in the same order as before, so every kind of run sees the same tools.
import { and, asc, eq, gt, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { EVENT_WATCH_DAYS, eventWatchEndsAt, eventWatchPhrase, longWatchPhrase, carriedCriteria as criteriaToCarry, addsUsabilityCriterion, hasLanded, holdEarlyAfterMergePasses, WATCH_DAILY_CHECKS, WATCH_TRIGGERS, WATCH_DEFAULT_DAYS, WATCH_MAX_DAYS, watchEndFor, watchEndsAt, REAL_USE_ASK, USABILITY_ADDED_NOTE, withUsabilityCriterion, goLiveWaitWords, type GoLiveWait, acceptanceCriteriaSchema, criterionText, pageClauseRefusal, pageClauses, runnerBlindRefusal, BLOCKED_UNTIL_MAX_DAYS, BLOCKED_UNTIL_MAX_MS, BLOCKED_DATE_MAX_DAYS, BLOCKED_DATE_MAX_MS, BLOCKED_UNTIL_REASON_MAX, criteriaText, isAfterMerge, isTaskSize, latestAfterMergeFails, readCriteria, missingVerdicts, planFirstByDefault, RISK_TIERS, SIZE_SCALE, ticketRef } from "@boss-man/shared";
import type { Db } from "./db/client.js";
import { agents, companies, decisions as decisionsTable, engagements as engagementsTable, features, projects, reviewRequests, runs as runsTable, ticketDependencies, ticketImages, tickets, workflowColumns } from "./db/schema.js";
import { record } from "./services/activity.js";
import { DAILY_WATCH_NOTE } from "./services/check-wording.js";
import { DUPLICATE_HELP, duplicateRefusal, similarTickets } from "./services/duplicate-titles.js";
import { ticketMeaningSearch } from "./services/ticket-meaning.js";
import { FIXES_LIVE_MAX, fixesLiveProblem } from "./services/decisions.js";
import { bookCeoCheckWatch, clearCeoCheckWatch, clearLiveFixTrusted, setLiveFixTrusted, trustedLiveFixTicketIds } from "./services/ceo-check-watch.js";
import { LINT_OVERRIDE_HELP, type LintOverrideInput, lintOverrideSchema, parseStoredOverride } from "./services/lint-override.js";
import { HOST_TOKEN_HELP, type OwnerSetupFacts, SETUP_LINE_MAX, ownerSetupFacts, ownerSetupShapeProblem, ownerSetupWriteCheck } from "./services/owner-setup-check.js";
import { loadCompanyFacts } from "./services/company-facts.js";
import { purposeToggleOn } from "./services/purpose.js";
import { approvedReview, moverReviewNote } from "./services/review-kinds.js";
import { NO_CODE_CHANGE_REASON_MAX, hasUnansweredChangeRequests, noCodeChangeReasonProblem, openChangeRequestsNote, openChangeRequestsOnHead, recordChangesAnsweredInWords, type OpenChangeRequest } from "./services/review-change-requests.js";
import { splitSteps } from "./services/runner-image.js";
import { EngagementError } from "./services/engagements.js";
import { baselineRefusal, carryAssignmentRefusal, criterionCarryRefusal, FOLLOW_UP_HELP, followUpCriteria, followUpLiveRefusal, followUpNotReadyRefusal, followUpsSchema, handOffRefusal, openFollowUps, resolveFollowUpAssignees } from "./services/hand-offs.js";
import { getHold, WRAP_UP } from "./services/maintenance.js";
import { NOTHING_CHANGED, ReviewError } from "./services/review.js";
import { NO_VISUAL_CHANGE_MAX, noVisualChangeProblem, noVisualChangeVsShotCriterion } from "./services/render-check-gate.js";
import { readVerdicts, authorNewWordsRefusal, describeRecurSchedule, parseRecurSchedule, HOW_TO_WAIT, settledFactRefusal } from "@boss-man/shared";
import { renderCheckForMove } from "./services/render-check-move.js";
import { siteCheckForMove } from "./services/site-shots-move.js";
import { NO_CHECK_COMMAND } from "./services/check-request.js";
import { otherProducts, projectNames, serverIsGoLive } from "./services/go-live-wait.js";
import { ownerFacingFiles, SURFACES_MAX, surfacesProblem, surfacesRefusal } from "./services/surfaces-gate.js";
import { figuresCardFiles, FIGURES_READING_MAX, figuresReadingProblem, figuresReadingRefusal, summaryHasFiguresReading } from "./services/figures-reading-gate.js";
import { termsOnBranch } from "./services/branch-owner-terms.js";
import { diffOnce, LIST_GUARD_WRONG_MAX, listGuardForMove, listGuardWrongProblem } from "./services/list-guard-move.js";
import { reviewTicketWriteRefusal } from "./services/skill-proposals.js";
import { unstartedReviewRefusal, wipQueuedNote } from "./services/agent-wip.js";
import { forgetMergeFix, startMergeCheckFix } from "./services/merge-check-fix.js";
import { moveTicket, needsPlanApproval, PLAN_APPROVAL_REFUSAL } from "./services/ticket-moves.js";
import { prepareTicketMilestones, syncNewTicketMilestones } from "./services/milestone-history.js";
import { keptMarkColumns } from "./services/kept-mark.js";
import { planSaveCheck } from "./services/plan-refs.js";
import { ceoMoveNote, ceoPlanText, IN_PROGRESS_BLOCKED_WARNING, leavesPlan, planHoldsAlerts, planMoveWarning, REVIEW_BLOCKED_REFUSAL, unexpiredPlan, urgentBackwards } from "./services/ceo-plan.js";
import { conflictNote } from "./services/merge-line-conflicts.js";
import { subscribeTicket, unsubscribeTicket } from "./services/event-subscriptions.js";
import { checkTicketDoneRefusal, closableChecks, holdableUnreported, longWatchNote, moveWatchToChecks, noteSkippedFollowUps, openCheckersOf, openLongWatchChecks, retieCheckLinks, retieChecks, retiedCheckNote, retiedNote, tiedCriteria, unreportedUntied } from "./services/after-merge-check-tickets.js";
import { CARD_CITE_REFUSAL, asksOutsideServiceResult, hostFactRefusal, noCriteriaOutsideServiceRefusal, outsideServiceEvidenceRefusal, ownerTextReceiptRefusal, ownSiteHosts, pageShotRefusal, submitReply, uncitedCardPasses } from "./services/host-fact-gate.js";
import { READBACK_MAX_MS, startReadback } from "./services/stuck-ledger.js";
import { addTicketDependency, blockedHolds, checkWaitsOnBuildMerge, doneLinkRefusal, openBlockers, openCardIds, openOwnerOnlyCard } from "./services/ticket-links.js";
import { MERGED_BLOCKED_REFUSAL, mergedOrChecksMerged, WATCHING_REFUSAL, WATCH_NAMES_NOTHING, watchingRule } from "./services/watching-state.js";
import { noteBlockedPark, refusalForNamedAgent, refusalForNamedTicket } from "./services/blocked-who-acts.js";
import { linkParkedWaits, undoParkedLinks, type ParkLinks } from "./services/park-waits.js";
import { githubOnlyMarkWarning } from "./services/line-holder.js";
import { OWNER_WAIT_REFUSAL, WAIT_LINK_REFUSAL, ticketHasOpenCard, waitsForNote, waitsOnOwnerNote } from "./services/owner-todo.js";
import { SIGNED_OFF_HEAD_REFUSAL, signedOffHeadOutsideReview } from "./services/signoff.js";
import { SETUP_CARD_RAISED, staleVersionMessage, startRefusal, WorkError } from "./services/work.js";
import { criteriaWarning, delegateTarget, findProject, fail, FINISHED_STAYS_IN_REVIEW, FIXES_LIVE_HELP, FIXES_MERGE_CHECK_HELP, managerIn, planningIn, REF, stagingTexts, stagingWarning, STATES, waitsOnAdvice, text, thinTicketWarning, treeRefusal, unbackedPromise, unbackedPromiseStateNoteHeld, unlinkedOrderWarning, type Scope } from "./mcp-common.js";
import type { McpHooks, Services } from "./mcp.js";
import { TOOL_AUDIENCE } from "./mcp-audience.js";
import { CHAT_REASON } from "./services/chat.js";
import { describeWait, resolveWaitFor, WAIT_EVENTS, WAIT_STATES } from "./services/event-waits.js";

/** BOS-3450: what a time-only schedule_check with no `outside` reason is told. */
export const TIME_ONLY_REFUSAL =
  "A re-check at a time only is for something Boss Man cannot see (an outside service), and needs `outside`: one line saying what it is. If you wait for a reply, a ticket's state change, a merge, a check result or a card to be answered, use waitFor instead (for example waitFor: { event: \"reply\", from: \"Morph\" }): Boss Man wakes you when it is recorded, and your time becomes the deadline.";
import { dueChatReport, raiseReportCard, setReportInChat } from "./services/chat-report-back.js";

/** The state note after update_ticket replaces the criteria: the old note's verdicts belong to the old list, so none carries over. */
const CRITERIA_REPLACED_NOTE = "The CEO replaced this ticket's acceptance criteria. Report each one again.";

// A run that had no ticket now works on one: say so on the run (BOS-254). Never blocks the tool.
/** BOS-2577: a run that passed an update hold (urgent / fixes-live) is never told to wrap up. */
const runPassedHold = async (db: Db, runId: string | undefined | null) => {
  if (!runId) return false;
  const [r] = await db.select({ p: runsTable.passedUpdateHold }).from(runsTable).where(eq(runsTable.id, runId));
  return !!r?.p;
};
const runTicketNoter =(scope: Scope, hooks: McpHooks) => (ticketId: string) => (scope.agentId ? Promise.resolve(hooks.onRunTicket?.(ticketId, scope.runId)).catch(() => undefined) : undefined);

/** The words every ownerSetup field adds to its help (DR-052). */
const SETUP_HELP = `${HOST_TOKEN_HELP} Each step is checked like an owner card when you write it; a vague host step (".env" with no path, "restart the add-on" with no command or button path) is refused. lintOverride (CEO only) lets a wrong finding through with a reason. With steps, also give ownerSetupWhy (what it changes for the owner) and ownerSetupIfSkipped (what happens if they skip it, or "nothing breaks"): the go-live card opens with them. No "If …", "Only if …", "Unless …" or "nothing to do" in a step: start a step that applies only sometimes with [when <fact>] (known facts: network guard allow line can go) and Boss Man keeps or drops it from its own record at go-live. Start a step whose result Boss Man can read back with [reread <fact>] (known facts: runner memory cap removed): about 15 minutes after the owner presses Done, Boss Man reads it, and if the old state still shows it opens the card again with what it read.`;
const LINT_OVERRIDE = lintOverrideSchema.optional().describe(`${LINT_OVERRIDE_HELP} The reason is for the owner, to let ownerSetup past a card-check finding you judge wrong. It can't let through a command that isn't copy-safe or a value Boss Man doesn't have. Rewriting the steps without it clears it.`);

/** BOS-1650: the two one-line fields the go-live card opens with. Required whenever a ticket has setup steps. */
const SETUP_WHY = z.string().max(SETUP_LINE_MAX).optional().describe("Required with ownerSetup: one line on what the setup changes for the owner (the go-live card opens with it).");
const SETUP_IF_SKIPPED = z.string().max(SETUP_LINE_MAX).optional().describe('Required with ownerSetup: one line on what happens if the owner skips it, or "nothing breaks" when that is true (the go-live card opens with it).');

/**
 * BOS-1650: the refusal when a ticket would have setup steps without a why or an if-skipped line, from what is
 * being written merged with what is stored; null when fine or when none of the three fields is being written.
 */
async function setupShapeFail(db: Db, ticketId: string | null, w: { ownerSetup?: string | null; why?: string; ifSkipped?: string }, always = false): Promise<string | null> {
  if (!always && w.ownerSetup === undefined && w.why === undefined && w.ifSkipped === undefined) return null;
  const [stored] = ticketId ? await db.select({ steps: tickets.ownerSetup, why: tickets.ownerSetupWhy, ifSkipped: tickets.ownerSetupIfSkipped }).from(tickets).where(eq(tickets.id, ticketId)) : [];
  const steps = splitSteps(w.ownerSetup !== undefined ? (w.ownerSetup ?? "") : (stored?.steps ?? ""));
  return ownerSetupShapeProblem(steps, w.why !== undefined ? w.why : stored?.why, w.ifSkipped !== undefined ? w.ifSkipped : stored?.ifSkipped);
}

/**
 * DR-052 point 1: the card check on a ticket's owner setup steps, as they are written. Blank steps (none) pass.
 * Returns the refusal, or the CEO override to store with the steps (null when none was needed).
 */
async function checkSetupWrite(db: Db, hostFacts: Services["hostFacts"] | undefined, scope: Scope, ownerSetup: string | null | undefined, lintOverride: LintOverrideInput | undefined) {
  const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
  const steps = splitSteps(ownerSetup ?? "");
  return ownerSetupWriteCheck(steps, await setupFacts(db, hostFacts, scope.companyId, steps), { lintOverride, byCeo: me?.role === "ceo" });
}

/** Host facts (DR-052) and other companies' records (DR-057) for a write-time setup check. */
async function setupFacts(db: Db, hostFacts: Services["hostFacts"] | undefined, companyId: string, steps: string[]): Promise<OwnerSetupFacts> {
  if (!steps.length) return {};
  const company = await loadCompanyFacts(db, companyId, steps);
  const products = await otherProducts(db, companyId);
  const projects = await projectNames(db, companyId);
  return { ...(hostFacts ? await ownerSetupFacts(hostFacts) : {}), ...(company ? { company } : {}), ...(products.length ? { products } : {}), ...(projects.length ? { projects } : {}) };
}

/**
 * BOS-2075: the reviewers whose approval let a ticket merge (the last round with an approval), so a correction of its
 * setup steps after merge reaches the people who passed the old ones. The caller is left out.
 */
async function approvingReviewers(db: Db, ticketId: string, except: string | null) {
  const rows = await db.select({ agentId: reviewRequests.reviewerAgentId, round: reviewRequests.round }).from(reviewRequests).where(and(eq(reviewRequests.ticketId, ticketId), eq(reviewRequests.status, "approved")));
  const last = Math.max(...rows.map((r) => r.round));
  return [...new Set(rows.filter((r) => r.round === last && r.agentId && r.agentId !== except).map((r) => r.agentId!))];
}

/** Where set_ticket_state sends a correction of a merged ticket's steps: update_ticket logs a reason and tells the reviewers. */
const MERGED_SETUP_VIA_UPDATE = 'This ticket is merged. Its setup steps can still be corrected until the owner\'s "Ready to use" card is raised, by its assignee or the CEO, with update_ticket ownerSetup and a reason: the steps are checked like an owner card again, the reason goes on the ticket, and the reviewers who approved are told. set_ticket_state can\'t change them now.';

/** assign_ticket, set_ticket_risk and create_ticket for a run. */
export function registerTicketAdmin(server: McpServer, db: Db, { work, engagements, feedback, hostFacts, review, ticketEmbedder }: Pick<Services, "work" | "engagements" | "feedback"> & Partial<Pick<Services, "hostFacts" | "ticketEmbedder">> & Pick<Services, "review">, scope: Scope, hooks: McpHooks = {}) {
  const resolveProject = (project?: string) => findProject(db, scope, project);
  const outsideTree = (ticketId: string | undefined) => treeRefusal(db, scope, ticketId);
  const isManager = () => managerIn(db, scope);

  server.registerTool(
    "assign_ticket",
    {
      description:
        "For CEOs and managers: hand one of your company's tickets to a colleague by name (ticketId, agent, note up to 240 characters saying why and what you expect). The colleague is woken to work on it and reads your note on the ticket. Pass expected_version (the ticket's version as you last saw it) so the move is refused if the ticket has changed since. A ticket Boss Man opened from a followUps entry with no criteria of its own (only the usability gate) or no size is refused until it has both (BOS-2927). In a project with a repo, a ticket becomes done by review and merge; the CEO or a manager can also set done on one with no changes of its own, when its change shipped on another ticket (name that ticket in the summary).",
      inputSchema: { ticketId: z.string().uuid(), agent: z.string().min(1), note: z.string().min(1).max(240), expected_version: z.number().int().optional() },
    },
    async ({ ticketId, agent, note, expected_version }) => {
      const out = await outsideTree(ticketId);
      if (out) return fail(out);
      const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, ticketId, scope.agentId);
      if (reviewWrite) return fail(reviewWrite);
      const to = await delegateTarget(db, scope, agent);
      if ("error" in to) return fail(to.error);
      const [t] = await db.select({ version: tickets.version, state: tickets.systemState, assignee: tickets.assigneeAgentId }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
      if (!t) return fail("No ticket with that ID in your company.");
      // An early answer only: updateTicket checks the version again inside the write (BOS-897).
      if (expected_version !== undefined && t.version !== expected_version) return fail(await staleVersionMessage(db, scope.companyId, ticketId, expected_version));
      if (t.assignee === to.id) return fail(`That ticket is already assigned to ${agent}.`);
      // BOS-2927: a follow-up Boss Man opened without criteria of its own or a size isn't ready to build, so nobody is woken for it.
      const notReady = await followUpNotReadyRefusal(db, ticketId);
      if (notReady) return fail(notReady);
      try {
        const u = await work.updateTicket(ticketId, { assigneeAgentId: to.id, stateNote: note.trim(), byAgentId: scope.agentId, expectedVersion: expected_version });
        return text(`Ticket ${ticketId} is now assigned to ${agent} (version ${u.version}); they are woken with your note.${await wipQueuedNote(db, ticketId)}`);
      } catch (err) {
        if (err instanceof WorkError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "set_ticket_risk",
    {
      description:
        "For CEOs and managers: rate the risk of one of your company's tickets (ticketId, risk: trivial, low, medium, high or critical, reason up to 240 characters). Rate unrated tickets when you review them. You can raise a rating but not lower one that is set; only the owner can. High and critical work is reviewed by the owner and planned first. The owner sees your rating and reason on the ticket.",
      inputSchema: { ticketId: z.string().uuid(), risk: z.enum(RISK_TIERS), reason: z.string().min(1).max(240) },
    },
    async ({ ticketId, risk, reason }) => {
      if (!(await isManager())) return fail(TOOL_AUDIENCE.set_ticket_risk!.refusal);
      const [t] = await db.select({ risk: tickets.risk, planFirst: tickets.planFirst }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
      if (!t) return fail("No ticket with that ID in your company.");
      if (t.risk && RISK_TIERS.indexOf(risk) < RISK_TIERS.indexOf(t.risk)) return fail(`Nothing changed: it is already rated ${t.risk}, and only the owner can lower a rating. Keep ${t.risk} or raise it.`);
      if (t.risk === risk) return text(`Ticket ${ticketId} is already rated ${risk}.`);
      try {
        // updateTicket also sets planFirst for tasks that haven't started; BOS-4900 keeps planning on when it is already on.
        const u = await work.updateTicket(ticketId, { risk, byAgentId: scope.agentId, ...(t.planFirst ? { planFirst: true } : {}) });
        const [me] = scope.agentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, scope.agentId)) : [];
        await record(db, { companyId: scope.companyId, agentId: scope.agentId, ticketId, kind: "risk", summary: `${me?.name ?? "An agent"} rated it ${risk}: ${reason.trim()}` });
        return text(`Ticket ${ticketId} is now rated ${risk} (version ${u.version}).`);
      } catch (err) {
        if (err instanceof WorkError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "create_ticket",
    {
      description:
        "Create a ticket in your company's backlog. Use it to record work you or your team should do. CEOs and managers can pass assignee (an agent's name) to hand it straight to that colleague, who is woken to work on it. Give the project by name when your company has more than one. Pass engagementId when the ticket does work another company engaged you for. Pass feature (a feature's id or exact title) when the task delivers a feature request. A released feature is baselined: its promised work is delivered, so new work on it is its own feature (create_feature) rather than a ticket that keeps it open forever; joining it is refused unless exceptionReason says what is broken (a bug fix that restores what it promised). Pass waitsOn (a task's id) to make this task wait until that one is merged (or done, with waitsOnUntil done), such as a QA task waiting on its build task: it starts, and its assignee is woken, when that point is reached. You can add or remove a wait later with update_ticket waitsOn. Set noCode to true for research, wiki, docs or deploy-only work that changes nothing in the repository; a ticket without it can't go to review until the repository has changed. Pass parent (a task's id) to make this a sub-task: use one when you need help from a colleague (say, a developer needing infra input) without handing over your own task. The parent waits on it and is woken when it is done; a sub-task can't have sub-tasks, and it joins the parent's project and feature. Rate its risk: trivial, low, medium (the default), high or critical; high and critical work is reviewed by the owner, gets the project's deeper check and goes to staging before production. High and critical tickets are planned and approved before anything changes unless you set planFirst to false; set it to true for other work that needs that. Size is required: 1, 2, 3, 5 or 8, relative to the tickets your team has finished. Size by comparison with the reference tickets sizing_guide gives you (\"like BOS-42, which was a 3\"), not by guessing hours. Developers don't change a size once it is set.",
      inputSchema: {
        title: z.string().min(1).max(200),
        body: z.string().max(10_000).optional(),
        project: z.string().optional(),
        // Checked in the handler so the refusal can name the scale and point at sizing_guide.
        size: z.number().optional().describe("Required. 1, 2, 3, 5 or 8. Call sizing_guide first and compare."),
        engagementId: z.string().uuid().optional(),
        risk: z.enum(RISK_TIERS).optional(),
        planFirst: z.boolean().optional(),
        featureId: z.string().uuid().optional(),
        feature: z.string().optional(),
        exceptionReason: z.string().trim().min(1).max(240).optional().describe("Only to join a released (baselined) feature: one line saying what is broken, for a bug fix that restores what the feature promised. Kept on the ticket and in Activity. Leave it off for new work: file that as a new feature (create_feature)."),
        parent: z.string().uuid().optional(),
        assignee: z.string().optional(),
        waitsOn: z.union([z.string().uuid(), z.array(z.string().uuid()).min(1).max(10)]).optional().describe("One ticket id, or a list of ids, this ticket waits on. If the text says it comes after BOS-n, link BOS-n here. The new ticket waits in Backlog with the link (nobody has started it, so it is not Blocked) and Boss Man moves it to Ready and wakes its assignee when the link is met."),
        waitsOnUntil: z.enum(["merged", "done"]).optional().describe("With waitsOn: when each wait ends, the other ticket's merge on main (merged, the default) or its done state (done)."),
        waitsOnUntilReason: z.string().trim().min(1).max(240).optional().describe("With waitsOnUntil done: one line on why the wait must last until done, kept on the link. Required when a ticket you wait on has an after-merge watch of a day or more (done comes only when the watch ends). Its assignee confirms once, when the ticket merges, that done is still needed."),
        acceptanceCriteria: acceptanceCriteriaSchema.optional().describe("What done looks like, as checks someone could run: a string each (checked before merge), or {text, after: \"merge\"} for a check only a live host can settle; up to 10. An after-merge criterion that needs a watch of a day or more (\"over 3 days live\", \"a week on\", \"for 48 hours\") or waits on a future event (\"after the next beta release\", \"on the next real runner update\", \"one real install\") stays on this ticket until it merges, when Boss Man opens it as its own check ticket so this ticket can close once it is live. A feature's ticket, or one with ownerSetup, gets a built-in \"Usability gate\" criterion added (does it deliver its value in real use without the owner on hand: day 1, after routine updates and restarts, a week on); don't write your own."),
        noCode: z.boolean().optional().describe("true for research, wiki, docs or deploy-only work that changes nothing in the repository; such a ticket can reach review and be closed with an empty diff. Leave it off for anything that changes code."),
        ownerSetup: z.string().max(4000).optional().describe(`What the owner has to do once this change is live (a setting, a secret, a button), in plain words by button path, one step per line, e.g. Settings → Funding → Add funding source. Boss Man raises their card with these steps only when the change goes live, not at merge. Leave it off when there is nothing for them to do. ${SETUP_HELP}`),
        ownerSetupWhy: SETUP_WHY,
        ownerSetupIfSkipped: SETUP_IF_SKIPPED,
        lintOverride: LINT_OVERRIDE,
        fixesLive: z.string().max(FIXES_LIVE_MAX).optional().describe(FIXES_LIVE_HELP),
        notDuplicateOf: z.string().max(40).optional().describe(DUPLICATE_HELP),
        notDuplicateReason: z.string().max(240).optional().describe("One line: why this is not a duplicate of the similar tickets create_ticket listed. Kept on the new ticket."),
        checksCriterion: z
          .object({ ticket: z.string().uuid(), criterion: z.number().int().min(1).max(10) })
          .optional()
          .describe("Make this the check for one after-merge criterion of another ticket (its id, and the criterion's number in its list), when that criterion needs a later event. That ticket's assignee, the CEO or a manager may do it. If that ticket has merged, it waits on this one until done; if not, this check waits on its merge. When this one is done, its pass or fail (fail if any of its own criteria failed, pass if all passed) is written on that criterion and that ticket's assignee is woken. Without acceptanceCriteria this ticket gets that criterion's text as its own."),
      },
    },
    async ({ title, body: bodyGiven, project, size, engagementId, risk, planFirst, feature, parent, assignee, exceptionReason, waitsOn: waitsOnGiven, waitsOnUntil, waitsOnUntilReason, acceptanceCriteria: criteriaGiven, noCode, ownerSetup, ownerSetupWhy, ownerSetupIfSkipped, lintOverride, fixesLive, checksCriterion, notDuplicateOf, notDuplicateReason, ...rest }) => {
      if (notDuplicateOf) {
        const m = REF.exec(notDuplicateOf.trim());
        if (!m) return fail(`notDuplicateOf must be a ticket ref like BOS-42; got "${notDuplicateOf}".`);
        const [existing] = await db.select({ id: tickets.id, number: tickets.number, title: tickets.title, state: tickets.systemState, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(and(eq(tickets.companyId, scope.companyId), eq(tickets.number, Number(m[1]))));
        if (!existing) return fail(`No ticket ${notDuplicateOf} in your company.`);
        return text(`No new ticket was created: ${ticketRef(existing.prefix, existing.number) ?? existing.id} (${existing.id}) "${existing.title}" (${existing.state}) already covers this. Work on that ticket instead.`);
      }
      const body = notDuplicateReason?.trim() ? `${bodyGiven ? `${bodyGiven}\n\n` : ""}**Not a duplicate (said when created):** ${notDuplicateReason.trim()}` : bodyGiven;
      // BOS-1794: a check split out of a ticket's after-merge criterion, linked so it reports back when it closes.
      let checked: { id: string; text: string; waitsOnMerge: boolean } | null = null;
      if (checksCriterion) {
        const [target] = await db.select().from(tickets).where(and(eq(tickets.id, checksCriterion.ticket), eq(tickets.companyId, scope.companyId)));
        if (!target) return fail(`No ticket ${checksCriterion.ticket} in your company for checksCriterion.`);
        if (target.systemState === "done") return fail("That ticket is already done, so it has no criterion left to check.");
        if (target.assigneeAgentId !== scope.agentId && !(await isManager())) return fail("Only that ticket's assignee, the CEO or a manager can split a check out of its criterion.");
        if (parent && parent !== target.id) return fail("A check ticket can be a sub-task only of the ticket it checks: leave parent off, or set it to that ticket.");
        const c = readCriteria(target.acceptanceCriteria)[checksCriterion.criterion - 1];
        if (!c) return fail(`That ticket has no criterion ${checksCriterion.criterion}.`);
        if (!isAfterMerge(c)) return fail(`Criterion ${checksCriterion.criterion} of that ticket ("${criterionText(c)}") is checked before merge, in review; only an after-merge criterion can be split out to a check ticket.`);
        checked = { id: target.id, text: criterionText(c), waitsOnMerge: await checkWaitsOnBuildMerge(db, target) };
      }
      const acceptanceCriteria = criteriaGiven?.length || !checked ? criteriaGiven : [checked.text];
      // BOS-3695: the settled-facts lint over the ticket's own words (title, body), not only owner cards and plans.
      const settledText = settledFactRefusal([title, body], { how: "ticket" });
      if (settledText) return fail(settledText);
      const waitsOn = [...new Set(typeof waitsOnGiven === "string" ? [waitsOnGiven] : (waitsOnGiven ?? []))];
      const badFix = fixesLive ? fixesLiveProblem(fixesLive) : null;
      if (badFix) return fail(badFix);
      const badPage = pageClauseRefusal(acceptanceCriteria ?? []) ?? runnerBlindRefusal(readCriteria(acceptanceCriteria ?? []));
      if (badPage) return fail(badPage);
      const setup = await checkSetupWrite(db, hostFacts, scope, ownerSetup, lintOverride);
      if (setup.error !== null) return fail(setup.error);
      const shapeFail = await setupShapeFail(db, null, { ownerSetup, why: ownerSetupWhy, ifSkipped: ownerSetupIfSkipped });
      if (shapeFail) return fail(shapeFail);
      if (scope.agentId && !isTaskSize(size)) return fail(`${size === undefined ? "A ticket you create needs a size" : `${size} is not a size`}: ${SIZE_SCALE}, relative to the tickets your team has finished. Call sizing_guide to see finished tickets of each size, pick the one yours is most like, then call create_ticket again with size.`);
      const out = await outsideTree(parent);
      if (out) return fail(`${out} Pass parent (a ticket in the tree) to add a sub-task.`);
      // Attaching a sub-task to an open skill-review task, or making a ticket wait on it, is a way
      // into the reviewer's tree: only the reviewer assigned to the review may do it (BOS-86, round 10).
      for (const linked of [parent, ...waitsOn]) {
        if (!linked) continue;
        const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, linked, scope.agentId);
        if (reviewWrite) return fail(reviewWrite);
      }
      const to = assignee ? await delegateTarget(db, scope, assignee) : null;
      if (to && "error" in to) return fail(to.error);
      let parentTask: Awaited<ReturnType<typeof work.parentOf>> | null = null;
      if (parent) {
        try {
          parentTask = await work.parentOf(parent, scope.companyId);
        } catch (err) {
          if (err instanceof WorkError) return fail(err.message);
          throw err;
        }
      }
      let featureId: string | null = parentTask ? parentTask.featureId : (rest.featureId ?? null);
      if (feature && !parentTask) {
        const fs = await db.select({ id: features.id }).from(features).where(and(eq(features.companyId, scope.companyId), or(sql`${features.id}::text = ${feature}`, sql`lower(${features.title}) = lower(${feature})`)));
        if (fs.length !== 1) return fail(fs.length ? `More than one feature is called "${feature}"; pass its id.` : `No feature "${feature}" in your company. The features tool lists them.`);
        featureId = fs[0]!.id;
      }
      if (featureId && !parentTask) {
        // BOS-2682: a released feature is baselined: joining it needs an exceptionReason (a bug fix that restores it).
        const [f] = await db.select({ id: features.id, title: features.title, status: features.status }).from(features).where(and(eq(features.id, featureId), eq(features.companyId, scope.companyId)));
        if (!f) return fail("No feature with that id in your company.");
        const baseline = baselineRefusal(f, exceptionReason);
        if (baseline) return fail(baseline);
      }
      const p = parentTask ? (await db.select().from(projects).where(eq(projects.id, parentTask.projectId)))[0] : await resolveProject(project);
      if (!p) {
        const names = (await db.select({ name: projects.name }).from(projects).where(and(eq(projects.companyId, scope.companyId), isNull(projects.archivedAt)))).map((r) => r.name);
        return fail(names.length ? `Name the project: one of ${names.join(", ")}.` : "Your company has no projects yet; ask your CEO to create one.");
      }
      if (engagementId) {
        try {
          await engagements.linkTicket(engagementId, scope.companyId);
        } catch (err) {
          if (err instanceof EngagementError) return fail(err.message);
          throw err;
        }
      }
      const blockers = waitsOn.length ? await db.select({ id: tickets.id, state: tickets.systemState, number: tickets.number }).from(tickets).where(and(inArray(tickets.id, waitsOn), eq(tickets.companyId, scope.companyId))) : [];
      for (const id of waitsOn) if (!blockers.some((b) => b.id === id)) return fail(`No task with the waitsOn id ${id} in your company.`);
      // BOS-3480: refused before the ticket exists, so a refused link leaves no unlinked ticket behind.
      for (const id of waitsOn) {
        const doneRefusal = await doneLinkRefusal(db, id, waitsOnUntil, waitsOnUntilReason);
        if (doneRefusal) return fail(`waitsOn ${id}: ${doneRefusal.replace("give an until reason", "give waitsOnUntilReason")}`);
      }
      // Safe to repeat (R42): a resumed run that calls this again gets the same open ticket back.
      if (scope.agentId) {
        const [same] = await db
          .select({ id: tickets.id })
          .from(tickets)
          .where(
            and(
              eq(tickets.projectId, p.id),
              eq(tickets.createdByAgentId, scope.agentId),
              sql`lower(${tickets.title}) = lower(${title})`,
              ne(tickets.systemState, "done"),
              gt(tickets.createdAt, new Date(Date.now() - 24 * 3_600_000)),
            ),
          );
        if (same) return text(`Ticket ${same.id} already exists in ${p.name}; no new ticket was created.`);
      }
      // BOS-2115: sub-tasks and check tickets are exempt; anything else with a similar open or recently done ticket is refused once.
      if (!parentTask && !checked && !notDuplicateReason?.trim()) {
        const similar = await similarTickets(db, scope.companyId, p.id, title);
        // BOS-2116: with meaning search on, tickets that say the same in other words are listed too. Any failure there leaves the word check as it was.
        const meaning = await ticketMeaningSearch(db, scope.companyId, `${title}\n${bodyGiven ?? ""}`, { embedder: ticketEmbedder, excludeIds: similar.map((s) => s.id) });
        const byMeaning = meaning.ok ? meaning.matches : [];
        if (similar.length || byMeaning.length) return fail(duplicateRefusal(similar, byMeaning));
      }
      // BOS-1571: a feature's ticket, or one with owner setup steps, carries the usability gate without anyone remembering it.
      // BOS-2563: a check split out of an after-merge criterion is a watch, not a code change: no code unless the creator says noCode false.
      const noCodeSet = noCode ?? !!checked;
      const gate = { featureId, ownerSetup, noCode: noCodeSet, gateNoCode: noCodeSet ? await purposeToggleOn(db, scope.companyId, "usabilityGateNoCode") : false };
      const gateAdded = addsUsabilityCriterion(acceptanceCriteria ?? [], gate);
      const criteria = withUsabilityCriterion(acceptanceCriteria ?? [], gate);
      const [t] = await db.transaction(async (tx) => {
        const ids = await prepareTicketMilestones(tx, { milestoneId: null, featureId });
        const rows = await tx
          .insert(tickets)
          .values({ companyId: scope.companyId, projectId: p.id, title, body, engagementId: engagementId ?? null, createdByAgentId: scope.agentId, risk: risk ?? null, size: isTaskSize(size) ? size : null, planFirst: planFirst ?? (risk ? planFirstByDefault(risk) : false), featureId, parentTicketId: parentTask?.id ?? null, ...(checked ? { checksTicketId: checked.id, checksCriterion: checksCriterion!.criterion } : {}), ...(criteria.length ? { acceptanceCriteria: criteria } : {}), ...(noCodeSet ? { noCode: true } : {}), ...(ownerSetup?.trim() ? { ownerSetup: ownerSetup.trim(), ownerSetupOverride: setup.override, ownerSetupWhy: ownerSetupWhy?.trim() || null, ownerSetupIfSkipped: ownerSetupIfSkipped?.trim() || null } : {}), ...(fixesLive?.trim() ? { fixesLive: fixesLive.trim(), ...(await keptMarkColumns(tx, { agentId: scope.agentId }, new Date())) } : {}) })
          .returning({ id: tickets.id });
        // BOS-4925: a ticket created inside a milestone (or a feature in one) joins it that day, with the agent as who did it.
        await syncNewTicketMilestones(tx, ids, new Date(), scope.agentId ? { kind: "agent", agentId: scope.agentId } : { kind: "system" });
        return rows;
      });

      // BOS-4234: setting fixesLive books the CEO a wake for the end of this ticket's next check (skip noCode tickets).
      // Only CEO/manager creates get automatic queue priority; a worker's mark still shows on the deploy card for review.
      if (fixesLive?.trim()) {
        if (await isManager()) await setLiveFixTrusted(db, t!.id, "manager");
        if (!noCodeSet) await bookCeoCheckWatch(db, { companyId: scope.companyId, ticketId: t!.id, trigger: "fixesLive" });
      }
      const isUnmergedOwnCheck = Boolean(checked?.waitsOnMerge && parentTask?.id === checked.id);
      // Held through moveTicket (DR-047 point 5, BOS-922): the column and the history line follow, not a blocked insert.
      // BOS-4565: a check ticket created as a sub-task of its own unmerged build must not block the build before merge;
      // the check waits on the build's merge below instead.
      if (parentTask && !isUnmergedOwnCheck) await work.waitOnSubtask(parentTask, t!.id, scope.agentId);
      // BOS-4565: a build that will get a merge commit and has none yet: the check waits on its merge, so the check never
      // holds the build's merge or blocks adding waitsOn. Otherwise (merged, noCode, no repo: checkWaitsOnBuildMerge) the
      // build waits on its check until done (a sub-task link already does that); mergeWaits ignores that link.
      if (checked) {
        if (!checked.waitsOnMerge) {
          if (parentTask?.id !== checked.id) {
            await work.addDependency(checked.id, { ticketId: t!.id, until: "done", untilReason: "The checked ticket closes only when its check reports." }, scope.agentId);
          }
        } else if (!waitsOn.includes(checked.id)) {
          await work.addDependency(t!.id, { ticketId: checked.id, until: "merged" }, scope.agentId);
        }
      }
      for (const id of waitsOn) await work.addDependency(t!.id, { ticketId: id, until: waitsOnUntil ?? "merged", untilReason: waitsOnUntilReason }, scope.agentId);
      // BOS-3890 (BOS-3886 did it for check tickets): a new ticket that waits on another ticket is work nobody has started, so it
      // waits in Backlog with its link, never in Blocked. The release sweep moves it to Ready, and wakes its assignee, when
      // the last blocker finishes; a blocker already merged (until merged) holds nothing (BOS-1458), so it stays where any
      // new ticket starts.
      await feedback.syncFeature(featureId);
      await record(db, { companyId: scope.companyId, agentId: scope.agentId, ticketId: t!.id, kind: "ticket_created", summary: `Created "${title}" in ${p.name}` });
      // BOS-2682: the reason for joining a released (baselined) feature stays on the ticket.
      if (featureId && !parentTask && exceptionReason?.trim()) await record(db, { companyId: scope.companyId, agentId: scope.agentId, ticketId: t!.id, kind: "reorganised", summary: `Joined the released feature "${(await db.select({ title: features.title }).from(features).where(eq(features.id, featureId)))[0]?.title ?? featureId}" as an exception: ${exceptionReason.trim()}` });
      if (to) await work.updateTicket(t!.id, { assigneeAgentId: to.id, byAgentId: scope.agentId });
      // A code ticket nobody can pick up cleanly gets a nudge, but it is still created (BOS-595).
      const thin = noCodeSet ? "" : thinTicketWarning(body, assignee);
      const checkNote = checked
        ? ` It is the check for criterion ${checksCriterion!.criterion} of ticket ${checked.id}${checked.waitsOnMerge ? " and waits for that ticket to merge" : ", which now waits on it until done"}; when it is done, its pass or fail is recorded on that criterion and that ticket's assignee is woken.${to ? "" : " Ask your CEO to assign it."}`
        : "";
      return text(`Created ticket ${t!.id} in ${p.name}${assignee ? `, assigned to ${assignee}` : ""}.${checkNote}${gateAdded ? ` ${USABILITY_ADDED_NOTE}` : ""}${await wipQueuedNote(db, t!.id)}${criteriaWarning(acceptanceCriteria)}${await stagingWarning(db, scope.companyId, stagingTexts(acceptanceCriteria, body))}${thin}${unlinkedOrderWarning([title, body], new Set(blockers.flatMap((b) => (b.number === null ? [] : [b.number]))))}`);
    },
  );
}

export function registerScheduleCheck(server: McpServer, db: Db, { work, review }: Pick<Services, "work" | "review">, scope: Scope, hooks: McpHooks) {
  const noteRunTicket = runTicketNoter(scope, hooks);
  server.registerTool(
    "schedule_check",
    {
      description:
        "Use this when you are waiting on something, instead of ending your turn without a plan. PREFER waitFor: name the event you wait for and Boss Man's code wakes you when it is recorded, so you are never woken just to look. waitFor is { event: \"reply\", from: a colleague's exact name or \"owner\" } (a reply on this ticket), { event: \"state_change\", ticketId?, state? } (a ticket moves, or moves to that state), { event: \"merge\", ticketId? } (a ticket merges), { event: \"check_result\", ticketId? } (a check passes or fails) or { event: \"card_answered\", decisionId } (the owner or the CEO answers a card); ticketId defaults to this ticket. The time you give (inMinutes 5 to 1440, or at as an ISO time) is then a DEADLINE: if it passes with the event still missing, Boss Man raises it to you once on the normal rungs and never wakes you on a clock for that wait again. A time-only re-check, with no waitFor, is only for something Boss Man cannot see (an outside service: a web page, a third-party status, a push notice's result) and must give `outside`, one line saying what it is; without it the call is refused. Only the ticket's assignee can use it, while the ticket is in progress, in review, blocked or watching (unfinished work that only waits belongs in Blocked: it does not count toward the in-progress limits; finished work stays in review). Calling it again replaces the earlier wait; clear_check ends it. note says what to do or re-check when you are woken. For a time-only check, maxChecks 1 to 20 (default 5) caps the wakes, then the owner is told. " + HOW_TO_WAIT,
      inputSchema: {
        ticketId: z.string().uuid(),
        note: z.string().min(1).max(500),
        inMinutes: z.number().int().min(5).max(1440).optional(),
        at: z.string().optional(),
        maxChecks: z.number().int().min(1).max(20).optional(),
        waitFor: z
          .object({
            event: z.enum(WAIT_EVENTS),
            from: z.string().min(1).max(100).optional(),
            ticketId: z.string().uuid().optional(),
            state: z.enum(WAIT_STATES).optional(),
            decisionId: z.string().uuid().optional(),
          })
          .optional(),
        outside: z.string().min(1).max(200).optional(),
      },
    },
    async ({ ticketId, note, inMinutes, at, maxChecks, waitFor, outside }) => {
      if (!scope.agentId) return fail("Only an agent can schedule a check.");
      if ((inMinutes === undefined) === (at === undefined)) return fail("Give exactly one of inMinutes or at.");
      if (waitFor && outside) return fail("Give waitFor (Boss Man records the event) or outside (it cannot), not both.");
      if (!waitFor && !outside?.trim()) return fail(TIME_ONLY_REFUSAL);
      if (outside && /[\r\n]/.test(outside)) return fail("outside is one line: say in a few words what Boss Man cannot see.");
      if (waitFor && maxChecks !== undefined) return fail("maxChecks is for a time-only check. A waitFor wake happens once, when the event is recorded.");
      const when = inMinutes !== undefined ? new Date(Date.now() + inMinutes * 60_000) : new Date(at!);
      // BOS-1879: polling a signed-off head outside review only makes the ticket look active.
      const [asked] = await db.select().from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
      if (asked && (await signedOffHeadOutsideReview(db, asked, (id) => review.diff(id, scope.companyId).then((d) => d.head || null)))) return fail(SIGNED_OFF_HEAD_REFUSAL);
      try {
        if (waitFor) {
          if (!asked) return fail("No ticket with that ID in your company.");
          const resolved = await resolveWaitFor(db, asked, waitFor);
          const u = await work.setMonitor(ticketId, { at: when, note, by: { agentId: scope.agentId, companyId: scope.companyId }, waitFor: resolved });
          await noteRunTicket(ticketId);
          return text(`You will be woken on ticket ${ticketId} when ${describeWait(resolved.event, resolved.spec)}, as soon as Boss Man records it. ${u.monitorAt!.toISOString()} is your deadline: if it passes with that still missing, Boss Man raises it to you once and does not wake you on a clock again for this wait.`);
        }
        const u = await work.setMonitor(ticketId, { at: when, note, maxChecks, by: { agentId: scope.agentId, companyId: scope.companyId }, outside: outside!.trim() });
        await noteRunTicket(ticketId);
        return text(`You will be woken on ticket ${ticketId} at ${u.monitorAt!.toISOString()} to re-check (check ${u.monitorAttempts + 1} of ${u.monitorMax}), because ${outside!.trim()} is outside what Boss Man can see.`);
      } catch (err) {
        if (err instanceof WorkError) return fail(err.message);
        throw err;
      }
    },
  );
}

export function registerClearCheck(server: McpServer, { work }: Pick<Services, "work">, scope: Scope) {
  server.registerTool(
    "clear_check",
    {
      description: "Cancel the check you scheduled on a ticket with schedule_check, for when what you were waiting on has resolved. Only the ticket's assignee can use it.",
      inputSchema: { ticketId: z.string().uuid() },
    },
    async ({ ticketId }) => {
      if (!scope.agentId) return fail("Only an agent can clear a check.");
      try {
        await work.clearMonitor(ticketId, { agentId: scope.agentId, companyId: scope.companyId });
        return text(`No check is scheduled on ticket ${ticketId}.`);
      } catch (err) {
        if (err instanceof WorkError) return fail(err.message);
        throw err;
      }
    },
  );
}

/**
 * Moving and reorganising tickets, in ticket runs and the owner chat. In chat only the CEO and
 * managers may: the owner asks them there to close or tidy work, and workers move their own
 * tickets from the ticket's run.
 */
export function registerTicketMoves(server: McpServer, db: Db, { review, work, feedback, hostFacts, checkRequests }: Pick<Services, "review" | "work" | "feedback" | "skillProposals"> & Partial<Pick<Services, "hostFacts" | "checkRequests">>, scope: Scope, hooks: McpHooks, chat: boolean) {
  const isManager = () => managerIn(db, scope);
  const resolveProject = (project?: string) => findProject(db, scope, project);
  const outsideTree = (ticketId: string | undefined) => treeRefusal(db, scope, ticketId);
  const log = hooks.log ?? ((message: string) => console.error(message));
  // In chat a worker may only start or pause its own ticket (BOS-1300): in_progress and blocked, so "the wait is over" can restart
  // a Blocked ticket. moveRefusal below still limits it to tickets assigned to it, and the WIP limit applies in moveTicket.
  const chatRefusal = async (state?: string) =>
    chat && !(await isManager()) && state !== "in_progress" && state !== "blocked"
      ? "In chat only your CEO or a manager can move tickets, except that you can start your own ticket (in_progress) or block it. Offer the owner to create a ticket for the work, or nudge your CEO."
      : null;
  const noteRunTicket = runTicketNoter(scope, hooks);

  server.registerTool(
    "update_ticket",
    {
      description:
        "For CEOs and managers (a product manager may use only featureId, to attach any ticket to a feature or take it out): reorganise one of your company's tickets. Move it to another project (project: name or id; its sub-tasks go with it; not while it is in progress or in review), put it under a feature (featureId, or null to take it out; a released feature is baselined, so joining it is refused unless exceptionReason says what is broken), make it a sub-task of a task (parentTicketId, or null to take it out; it joins the parent's feature and the parent waits on it), fix its title or description, or set who it is assigned to (assignee: an agent's name, or null to leave it unassigned; the new assignee is woken), or mark it as not needing code (noCode true for research, wiki, docs or deploy-only work, so it can reach review with an empty diff; false to clear it), or mark it urgent (urgent true: it always passes the subscription quota hold; false to clear it), or mark it as a standing, repeated job that stays on the board (recurring true: the board and ticket page show a Recurring label; false to clear it and any schedule), or give a regular job a schedule (recurSchedule: every N hours, a weekday and time, or a day of the month and time, in the server's time zone; Boss Man then reopens the ticket by itself when it is done or parked and wakes its assignee, so nobody books a re-check; recurPaused pauses and resumes it), or add or clear the owner's setup steps (ownerSetup: what they do once this is live, in plain words by button path; null to clear; the ticket's own assignee may also send ownerSetup alone; after merge only the assignee or the CEO may correct them, until the owner's card is raised at go-live), or mark that it fixes a live problem (fixesLive: one sentence naming the symptom; null to clear), or mark it as the fix for a broken merge check (fixesMergeCheck true: other approved work waits on it in review instead of being checked and sent back; false to clear), or change its size (1, 2, 3, 5 or 8; null to clear it; compare with sizing_guide first), or (CEO only) set a plan with a deadline (ceoPlan and ceoPlanDeadline: the looks-stuck alert and stale-blocker cards stay quiet until the deadline plus a grace, then one card says it passed; ceoPlan null clears it), or (CEO only, on its own) mark a merged ticket live (markLive: the commit sha or a short note), when your company puts its own work live rather than through the Boss Man server update. Give at least one change and a reason up to 240 characters; the reason is kept on the ticket. Pass expected_version so it is refused if the ticket changed since you read it. To close a duplicate, use set_ticket_state done with outcome cancelled.",
      inputSchema: {
        ticketId: z.string().uuid(),
        project: z.string().min(1).optional(),
        featureId: z.string().uuid().nullable().optional(),
        exceptionReason: z.string().trim().min(1).max(240).optional().describe("Only to join a released (baselined) feature: one line saying what is broken, for a bug fix that restores what it promised. Kept on the ticket and in Activity. Leave it off for new work: file that as a new feature."),
        parentTicketId: z.string().uuid().nullable().optional(),
        title: z.string().trim().min(1).max(200).optional(),
        body: z.string().max(10_000).optional(),
        assignee: z.string().min(1).nullable().optional(),
        noCode: z.boolean().optional(),
        ownerSetup: z.string().max(4000).nullable().optional().describe(`What the owner has to do once this change is live, in plain words by button path, one step per line. Null or an empty string clears it. The ticket's own assignee may send it alone (with ownerSetupWhy and ownerSetupIfSkipped). Once the ticket is merged, only its assignee or the CEO may correct it, and only until Boss Man raises the owner's "Ready to use" card from it at go-live: the steps are checked like an owner card again, your reason goes on the ticket, and the reviewers who approved are told. After that card is raised it is frozen; only the owner changes it on the ticket page. ${SETUP_HELP}`),
        ownerSetupWhy: SETUP_WHY,
        ownerSetupIfSkipped: SETUP_IF_SKIPPED,
        lintOverride: LINT_OVERRIDE,
        urgent: z.boolean().optional(),
        recurring: z.boolean().optional().describe("true marks a standing, repeated job that stays on the board for good (the board shows a Recurring label); false clears it. Without a schedule it is a label only: it changes no limit, alert or reopening. false also clears the schedule."),
        recurSchedule: z.union([z.object({ kind: z.literal("hours"), every: z.number() }), z.object({ kind: z.literal("weekly"), weekday: z.number(), time: z.string() }), z.object({ kind: z.literal("monthly"), day: z.number(), time: z.string() })]).nullable().optional().describe("A regular job's schedule, in the server's time zone: { kind: \"hours\", every: 48 }, { kind: \"weekly\", weekday: 1, time: \"09:00\" } (0 = Sunday) or { kind: \"monthly\", day: 1, time: \"09:00\" } (a short month uses its last day). Marks the ticket recurring. When the ticket is done or parked at that time, Boss Man moves it to Ready and wakes its assignee: nobody books a re-check. A job still being worked at that time is not reopened; the next time is counted as usual. Missed times while the server was down reopen it once. Null clears it."),
        recurPaused: z.boolean().optional().describe("true pauses a regular job's schedule (nothing reopens); false resumes it, counting the next time from now."),
        fixesLive: z.string().max(FIXES_LIVE_MAX).nullable().optional().describe(`${FIXES_LIVE_HELP} Null or an empty string clears it.`),
        size: z.number().nullable().optional(),
        fixesMergeCheck: z.boolean().optional().describe(FIXES_MERGE_CHECK_HELP),
        ceoPlan: z.string().trim().min(1).max(2000).nullable().optional().describe("The CEO's plan for this ticket, in plain words. Needs ceoPlanDeadline. While the plan stands the \"looks stuck\" alert and stale-blocker cards stay quiet; after the deadline plus a short grace one card says the deadline passed. Null clears the plan. Only the CEO sets it."),
        ceoPlanDeadline: z.string().datetime({ offset: true }).nullable().optional().describe("When the plan should be done (ISO 8601 with a time zone, in the future, within 30 days). Required with ceoPlan."),
        waitsOn: z.object({
          add: z.array(z.string().min(1).max(40)).max(10).optional().describe("Tickets (BOS-12 or id) this ticket should wait on."),
          addCards: z.array(z.string().uuid()).max(10).optional().describe("Ids of open question cards (decisions) this ticket waits on, for a wait that the owner's answer settles. When the card is answered, this ticket is released and its assignee woken with the answer, so use this rather than raising a second card or only writing the wait in a note (BOS-1591)."),
          remove: z.array(z.string().min(1).max(40)).max(10).optional().describe("Tickets (BOS-12 or id) this ticket should stop waiting on."),
          until: z.enum(["merged", "done"]).optional().describe("When the wait on the tickets in add ends: their merge on main (merged, the default) or their done state (done)."),
          untilReason: z.string().trim().min(1).max(240).optional().describe("With until done: one line on why the wait must last until done, kept on the link. Required when a ticket in add has an after-merge watch of a day or more (it is done only when the watch ends). The waiting ticket's assignee is woken once when that ticket merges, to confirm done is still needed."),
        }).optional().describe("Add or remove \"waits on\" links on this ticket. When the point in until is reached (merge commit on main, or done), this ticket's assignee is woken. On approved work in review, the link also holds the merge: it waits as \"Passed, held\" with its approvals kept and merges by itself once the linked ticket is merged and live. Besides the CEO and managers, the ticket's own assignee may use this on their own ticket."),
        acceptanceCriteria: acceptanceCriteriaSchema.optional().describe("Replaces the ticket's tracked acceptance criteria, in the shape create_ticket takes (a string, or {text, after: \"merge\"}); up to 10, empty clears them. Every criterion goes back to not reported (the old pass/fail verdicts in the state note are dropped), and the change and your reason are kept in the ticket history. If the ticket is in review, reviews are not re-requested: tell the assignee and reviewers."),
        markLive: z.string().max(300).optional().describe("CEO only, on its own: say a merged ticket is live, for a company that puts its own work live (not through the Boss Man server update). Give the evidence: the commit sha that went live, or a short note of how it went live. Its go-live wait ends and the assignee is woken to report the after-merge checks."),
        reportInChat: z.boolean().optional().describe("CEO only, on its own: true marks the ticket as asked for in chat, so when it closes or hands out follow-ups your chat is woken to report back to the owner there (and Boss Man posts a line if you don't); false clears the mark. Boss Man sets it by itself on a ticket a chat run creates or changes (R52)."),
        reason: z.string().trim().min(1).max(240),
        expected_version: z.number().int().optional(),
      },
    },
    async ({ ticketId, project, featureId, exceptionReason, parentTicketId, title, body, assignee, noCode, ownerSetup, ownerSetupWhy, ownerSetupIfSkipped, lintOverride, urgent, recurring, recurSchedule, recurPaused, fixesLive, size, fixesMergeCheck, acceptanceCriteria, waitsOn, ceoPlan, ceoPlanDeadline, markLive, reportInChat, reason, expected_version }) => {
      const recurGiven = recurring !== undefined || recurSchedule !== undefined || recurPaused !== undefined;
      const parsedSchedule = recurSchedule === undefined || recurSchedule === null ? null : parseRecurSchedule(recurSchedule);
      if (parsedSchedule && !parsedSchedule.ok) return fail(parsedSchedule.error);
      // R52: the CEO sets or clears "report back in chat" on one ticket, as its own call.
      if (reportInChat !== undefined) {
        const [me] = scope.agentId ? await db.select({ role: agents.role, name: agents.name }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId))) : [];
        if (me?.role !== "ceo" || !scope.agentId) return fail("Only the CEO sets or clears report-back-in-chat on a ticket.");
        if (!(await setReportInChat(db, scope.companyId, ticketId, reportInChat, scope.agentId))) return fail("No ticket with that ID in your company.");
        await record(db, { companyId: scope.companyId, agentId: scope.agentId, ticketId, kind: "reorganised", summary: `${me.name} ${reportInChat ? "marked it to be reported back in chat" : "cleared its report back in chat"}: ${reason}` });
        return text(reportInChat ? "Marked: when this ticket closes or hands out follow-ups, your chat is woken to report it to the owner." : "Cleared: this ticket is no longer reported back in chat.");
      }
      const badPage = acceptanceCriteria ? pageClauseRefusal(acceptanceCriteria) ?? runnerBlindRefusal(readCriteria(acceptanceCriteria)) : null;
      if (badPage) return fail(badPage);
      const manager = await isManager();
      const otherChange = project !== undefined || featureId !== undefined || parentTicketId !== undefined || title !== undefined || body !== undefined || assignee !== undefined || noCode !== undefined || ownerSetup !== undefined || urgent !== undefined || recurGiven || fixesLive !== undefined || size !== undefined || acceptanceCriteria !== undefined || ceoPlan !== undefined || ceoPlanDeadline !== undefined || fixesMergeCheck !== undefined;
      // BOS-1345: marking a merge live is its own call, CEO only: it ends the go-live wait of a company that puts its own work live.
      if (markLive !== undefined) {
        const [me] = scope.agentId ? await db.select({ role: agents.role, name: agents.name }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId))) : [];
        if (me?.role !== "ceo") return fail("Only the CEO marks a merged ticket live.");
        if (otherChange || waitsOn !== undefined) return fail("markLive goes on its own: mark the ticket live in one call, then make any other change in another.");
        const [cur] = await db.select({ version: tickets.version }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
        if (!cur) return fail("No ticket with that ID in your company.");
        if (expected_version !== undefined && cur.version !== expected_version) return fail(await staleVersionMessage(db, scope.companyId, ticketId, expected_version));
        try {
          const r = await review.markLive(ticketId, scope.companyId, { evidence: markLive, by: me.name });
          await record(db, { companyId: scope.companyId, agentId: scope.agentId, ticketId, kind: "reorganised", summary: `${me.name} marked it live: ${reason}` });
          return text(`Marked live. ${r.woken ? "The wait for go-live ended and the assignee was woken to report the after-merge checks." : r.waitingFor ? (r.unchecked ? "The merge is marked live, but the runner couldn't be asked yet whether its branch has later unmerged commits, so the wait for go-live continues and the assignee is not woken until it can be checked. Boss Man tries again by itself." : "The merge is marked live, but this ticket is only partly live: later commits on its branch aren't merged yet, so the wait for go-live continues and the assignee is not woken until then.") : r.wasWaiting ? "The wait for go-live ended; the assignee had nothing left to report." : "It wasn't waiting for go-live; the evidence is recorded on the ticket."}`);
        } catch (err) {
          if (err instanceof ReviewError) return fail(err.message);
          throw err;
        }
      }
      // BOS-2682: exceptionReason goes only with attaching to a feature, and it is not itself a change.
      if (exceptionReason !== undefined && featureId === undefined) return fail("exceptionReason goes with featureId: it is why a ticket may join a released feature.");
      // A ticket's own assignee may order their own ticket (BOS-989): waitsOn alone, nothing else.
      // A product manager may attach a task to a feature or detach it (BOS-1359): featureId alone, on any ticket; nothing else.
      const featureOnly = !manager && featureId !== undefined && (await planningIn(db, scope)) && project === undefined && parentTicketId === undefined && title === undefined && body === undefined && assignee === undefined && noCode === undefined && ownerSetup === undefined && urgent === undefined && !recurGiven && fixesLive === undefined && size === undefined && acceptanceCriteria === undefined && ceoPlan === undefined && ceoPlanDeadline === undefined && fixesMergeCheck === undefined && waitsOn === undefined;
      // BOS-2075: the assignee may also correct their own ticket's setup steps (with their why and if-skipped lines) alone,
      // the way to fix a merged ticket's steps before the owner's card is raised; work.ts decides whether they're frozen.
      const setupOnly = !manager && ownerSetup !== undefined && project === undefined && featureId === undefined && parentTicketId === undefined && title === undefined && body === undefined && assignee === undefined && noCode === undefined && urgent === undefined && !recurGiven && fixesLive === undefined && size === undefined && acceptanceCriteria === undefined && ceoPlan === undefined && ceoPlanDeadline === undefined && fixesMergeCheck === undefined && waitsOn === undefined;
      if (!manager && !featureOnly && !setupOnly && (otherChange || waitsOn === undefined || !scope.agentId)) return fail("Only your company's CEO or a manager can reorganise tickets. Your own ticket's assignee can change its waitsOn, or its ownerSetup alone. A product manager can attach a ticket to a feature or detach it (featureId alone).");
      if (setupOnly && !scope.agentId) return fail("Only an agent's run can change a ticket's setup steps here.");
      const planGiven = ceoPlan !== undefined || ceoPlanDeadline !== undefined;
      let planWarning = "";
      if (planGiven) {
        const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
        if (me?.role !== "ceo") return fail("Only the CEO sets a plan with a deadline on a ticket.");
        if (ceoPlan) {
          if (!ceoPlanDeadline) return fail("A plan needs ceoPlanDeadline: when it should be done.");
          const at = new Date(ceoPlanDeadline).getTime();
          if (at <= Date.now()) return fail("ceoPlanDeadline must be in the future.");
          if (at > Date.now() + 30 * 86_400_000) return fail("ceoPlanDeadline must be within 30 days.");
          // BOS-3953: a plan naming a card that is no longer open is refused; a done ticket is a warning in the reply.
          const planCheck = await planSaveCheck(db, scope.companyId, ceoPlan);
          if (planCheck.refusal) return fail(planCheck.refusal);
          planWarning = planCheck.warning;
        } else if (ceoPlanDeadline) return fail("ceoPlanDeadline goes with ceoPlan. To clear a plan, pass ceoPlan null.");
      }
      if (size !== undefined && size !== null && !isTaskSize(size)) return fail(`${size} is not a size: ${SIZE_SCALE}, or null to clear it.`);
      const out = await outsideTree(ticketId);
      if (out) return fail(out);
      const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, ticketId, scope.agentId);
      if (reviewWrite) return fail(reviewWrite);
      if (project === undefined && featureId === undefined && parentTicketId === undefined && title === undefined && body === undefined && assignee === undefined && noCode === undefined && ownerSetup === undefined && urgent === undefined && !recurGiven && fixesLive === undefined && size === undefined && acceptanceCriteria === undefined && waitsOn === undefined && fixesMergeCheck === undefined && !planGiven) return fail("Nothing to change: give project, featureId, parentTicketId, title, body, assignee, noCode, ownerSetup, urgent, recurring, recurSchedule, recurPaused, fixesLive, size, fixesMergeCheck, acceptanceCriteria, waitsOn or ceoPlan.");
      // BOS-3695: the settled-facts lint over a changed title or body (only what this call writes), before anything is written.
      if (title !== undefined || body !== undefined) {
        const settledText = settledFactRefusal([title, body], { how: "ticket" });
        if (settledText) return fail(settledText);
      }
      if (waitsOn !== undefined && !waitsOn.add?.length && !waitsOn.remove?.length && !waitsOn.addCards?.length) return fail("waitsOn needs add, addCards or remove: tickets (BOS-12 or id) or open card ids.");
      for (const cardId of waitsOn?.addCards ?? []) {
        const [card] = await db.select({ status: decisionsTable.status, kind: decisionsTable.kind }).from(decisionsTable).where(and(eq(decisionsTable.id, cardId), eq(decisionsTable.companyId, scope.companyId)));
        if (!card) return fail(`waitsOn addCards: no card ${cardId} in your company.`);
        if (card.status !== "open") return fail(`waitsOn addCards: card ${cardId} is already answered or closed, so there is nothing to wait for. Read its answer (decisions read) and act on it.`);
        if (card.kind !== "question") return fail(`waitsOn addCards: card ${cardId} is not a question card; only a question the owner answers can release a ticket.`);
      }
      if (waitsOn?.until && !waitsOn.add?.length) return fail("waitsOn until goes with add.");
      const [t] = await db.select({ version: tickets.version, state: tickets.systemState, assignee: tickets.assigneeAgentId, mergeCommit: tickets.mergeCommit, ownerSetup: tickets.ownerSetup, criteria: tickets.acceptanceCriteria }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
      if (!t) return fail("No ticket with that ID in your company.");
      if (!manager && !featureOnly && t.assignee !== scope.agentId) return fail(setupOnly ? "Only your company's CEO or a manager, or the ticket's own assignee, can change its setup steps." : "Only your company's CEO or a manager, or the ticket's own assignee, can change what a ticket waits on.");
      // BOS-2075: a merged ticket's steps changed before the owner's card (work.ts refuses it once the card is raised).
      const setupCorrected = ownerSetup !== undefined && !!t.mergeCommit && (ownerSetup?.trim() || null) !== (t.ownerSetup?.trim() || null);
      // Each named ticket in waitsOn resolves to an id in this company before anything is written.
      const waitIds = { add: [] as string[], remove: [] as string[] };
      for (const [list, key] of [[waitsOn?.add, "add"], [waitsOn?.remove, "remove"]] as const) {
        for (const given of list ?? []) {
          const byRef = REF.exec(given.trim());
          const found = byRef ? (await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, scope.companyId), eq(tickets.number, Number(byRef[1])))))[0]?.id : z.string().uuid().safeParse(given.trim()).success ? (await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, scope.companyId), eq(tickets.id, given.trim()))))[0]?.id : undefined;
          if (!found) return fail(`waitsOn: no ticket ${given} in your company. Use a reference like BOS-12 or an id.`);
          waitIds[key].push(found);
        }
      }
      if (expected_version !== undefined && t.version !== expected_version) return fail(await staleVersionMessage(db, scope.companyId, ticketId, expected_version));
      // BOS-3480: refused before any field is written.
      for (const id of waitIds.add) {
        const doneRefusal = await doneLinkRefusal(db, id, waitsOn?.until, waitsOn?.untilReason);
        if (doneRefusal) return fail(`waitsOn ${id}: ${doneRefusal.replace("give an until reason", "give waitsOn.untilReason")}`);
      }
      if (lintOverride !== undefined && ownerSetup === undefined) return fail("lintOverride goes with ownerSetup.");
      const setup = ownerSetup !== undefined ? await checkSetupWrite(db, hostFacts, scope, ownerSetup, lintOverride) : null;
      if (setup && setup.error !== null) return fail(setup.error);
      // BOS-1650: why and if-skipped travel with the steps here (a ticket with neither alone: set_ticket_state).
      if (ownerSetup === undefined && (ownerSetupWhy !== undefined || ownerSetupIfSkipped !== undefined)) return fail("ownerSetupWhy and ownerSetupIfSkipped go with ownerSetup here (send the steps again with them), or use set_ticket_state to change only those.");
      const shapeFail = await setupShapeFail(db, ticketId, { ownerSetup, why: ownerSetupWhy, ifSkipped: ownerSetupIfSkipped });
      if (shapeFail) return fail(shapeFail);
      const p = project !== undefined ? await resolveProject(project) : null;
      if (project !== undefined && !p) return fail(`No open project called ${project} in your company.`);
      let assigneeId: string | null | undefined;
      if (assignee) {
        const team_ = await db.select({ id: agents.id, name: agents.name, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, scope.companyId), isNull(agents.retiredAt), sql`${agents.duty} is distinct from 'assistant'`));
        const a = team_.find((x) => x.name.toLowerCase() === assignee.trim().toLowerCase());
        if (!a) return fail(`No active agent called ${assignee} in your company. Valid names: ${team_.map((x) => x.name).join(", ")}.`);
        if (a.paused) return fail(`${a.name} is paused, so they would not pick it up. Pick someone else.`);
        assigneeId = a.id;
      } else if (assignee === null) assigneeId = null;
      try {
        const fieldsGiven = project !== undefined || featureId !== undefined || parentTicketId !== undefined || title !== undefined || body !== undefined || assignee !== undefined || noCode !== undefined || ownerSetup !== undefined || urgent !== undefined || recurGiven || fixesLive !== undefined || size !== undefined || acceptanceCriteria !== undefined;
        const onlyPlan = planGiven && waitsOn === undefined && fixesMergeCheck === undefined && !fieldsGiven;
        const onlyMark = fixesMergeCheck !== undefined && !fieldsGiven && !planGiven && waitsOn === undefined;
        const noFieldWrite = onlyPlan || onlyMark || (waitsOn !== undefined && !otherChange);
        // BOS-3890: an assignment wake waits for the links this same call adds; a removed link may free the ticket.
        const holdAssignWake = waitIds.add.length > 0 && assigneeId != null && assigneeId !== t.assignee;
        const wasWaiting = waitIds.remove.length > 0 && (await openBlockers(db, ticketId)).length > 0;
        let u =noFieldWrite ?{ version: t.version } : await work.updateTicket(ticketId, { byAgentId: scope.agentId, expectedVersion: expected_version, ...(assigneeId !== undefined ? { assigneeAgentId: assigneeId } : {}), ...(p ? { projectId: p.id } : {}), ...(featureId !== undefined ? { featureId, ...(exceptionReason !== undefined ? { featureExceptionReason: exceptionReason } : {}) } : {}), ...(parentTicketId !== undefined ? { parentTicketId } : {}), ...(title !== undefined ? { title } : {}), ...(body !== undefined ? { body } : {}), ...(noCode !== undefined ? { noCode } : {}), ...(ownerSetup !== undefined ? { ownerSetup, ownerSetupOverride: setup?.error === null ? setup.override : null, ...(ownerSetupWhy !== undefined ? { ownerSetupWhy } : {}), ...(ownerSetupIfSkipped !== undefined ? { ownerSetupIfSkipped } : {}) } : {}), ...(urgent !== undefined ? { urgent } : {}), ...(recurring !== undefined ? { recurring } : {}), ...(recurSchedule !== undefined ? { recurSchedule: recurSchedule === null ? null : parsedSchedule!.schedule } : {}), ...(recurPaused !== undefined ? { recurPaused } : {}), ...(fixesLive !== undefined ? { fixesLive } : {}), ...(size !== undefined ? { size } : {}), ...(acceptanceCriteria !== undefined ? { acceptanceCriteria, stateNote: CRITERIA_REPLACED_NOTE } : {}) }, { holdAssignWake });
        // A new plan starts its own clock: the "deadline passed" card comes once per plan (BOS-612).
        if (planGiven) {
          // A plan-only call has no updateTicket write, so its own write carries the version check (BOS-897).
          const planned = await db.update(tickets).set({ ceoPlan: ceoPlan ?? null, ceoPlanDeadline: ceoPlan && ceoPlanDeadline ? new Date(ceoPlanDeadline) : null, ceoPlanAlertedAt: null }).where(and(eq(tickets.id, ticketId), onlyPlan && expected_version !== undefined ? eq(tickets.version, expected_version) : undefined)).returning({ id: tickets.id });
          if (!planned.length) return fail(await staleVersionMessage(db, scope.companyId, ticketId, expected_version!));
        }
        // The merge-check mark (BOS-1173): alone, its own write carries the version check, as a plan's does.
        if (fixesMergeCheck !== undefined) {
          const marked = await db.update(tickets).set({ fixesMergeCheck, ...(fixesMergeCheck ? await keptMarkColumns(db, { agentId: scope.agentId }, new Date()) : {}) }).where(and(eq(tickets.id, ticketId), onlyMark && expected_version !== undefined ? eq(tickets.version, expected_version) : undefined)).returning({ id: tickets.id });
          if (!marked.length) return fail(await staleVersionMessage(db, scope.companyId, ticketId, expected_version!));
          if (!fixesMergeCheck) await forgetMergeFix(db, ticketId);
        }
        // The ordering links go in once the ticket's own fields were written, so a stale version refuses the whole call.
        const waitsLines: string[] = [];
        let removed = false;
        try {
          for (const id of waitIds.remove) if (await work.removeDependency(ticketId, id, scope.agentId)) { removed = true; waitsLines.push(`no longer waits on ${id}`); }
          for (const id of waitIds.add) {
            const dep = await work.addDependency(ticketId, { ticketId: id, until: waitsOn?.until ?? "merged", untilReason: waitsOn?.untilReason }, scope.agentId);
            waitsLines.push(`waits on ${id} until ${dep.until}`);
          }
          for (const cardId of waitsOn?.addCards ?? []) {
            const [has] = await db.select({ id: ticketDependencies.id }).from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, ticketId), eq(ticketDependencies.blockerDecisionId, cardId))).limit(1);
            if (!has) await addTicketDependency(db, { companyId: scope.companyId, blockedTicketId: ticketId, blockerDecisionId: cardId, actor: { type: "agent", agentId: scope.agentId ?? null }, hold: true });
            waitsLines.push(`waits on card ${cardId}`);
          }
        } finally {
          // After the adds, so swapping one link for another wakes nobody.
          if (holdAssignWake) await work.assigned(ticketId);
          if (wasWaiting && removed) {
            await work.releaseUnlinked(ticketId);
            const [freed] = await db.select({ version: tickets.version }).from(tickets).where(eq(tickets.id, ticketId));
            u = { version: freed!.version };
          }
        }
        // BOS-3036: first any open checks follow their criterion's words to its new number, so a reorder opens no second check.
        const retied = acceptanceCriteria !== undefined ? await retieChecks(db, ticketId, t.criteria, { byAgentId: scope.agentId }) : [];
        // BOS-4278: on a check ticket, its own links move by text with the criteria and removed ones let go (with a word to their source).
        const retiedLinks = acceptanceCriteria !== undefined ? await retieCheckLinks(db, ticketId, t.criteria, { byAgentId: scope.agentId }) : [];
        const [nowAssigned] = acceptanceCriteria !== undefined ? await db.select({ id: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, ticketId)) : [];
        // BOS-3016 / BOS-4460: on an already-merged build, new watch criteria open check tickets now; unmerged builds wait until merge.
        const longWatches = acceptanceCriteria !== undefined ? await openLongWatchChecks(db, work, ticketId, { byAgentId: scope.agentId, assigneeAgentId: nowAssigned?.id ?? null }) : [];
        const [me] = scope.agentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, scope.agentId)) : [];
        await record(db, { companyId: scope.companyId, agentId: scope.agentId, ticketId, kind: "reorganised", summary: `${me?.name ?? "An agent"} reorganised it${!planGiven ? "" : ceoPlan ? ` (plan set, due ${ceoPlanDeadline})` : " (plan cleared)"}${noCode === undefined ? "" : noCode ? " (marked no code)" : " (no longer marked no code)"}${urgent === undefined ? "" : urgent ? " (marked urgent)" : " (no longer urgent)"}${recurring === undefined ? "" : recurring ? " (marked recurring)" : " (no longer marked recurring)"}${recurSchedule === undefined ? "" : recurSchedule === null ? " (schedule cleared)" : ` (regular job: ${describeRecurSchedule(parsedSchedule!.schedule)})`}${recurPaused === undefined ? "" : recurPaused ? " (schedule paused)" : " (schedule resumed)"}${fixesLive === undefined ? "" : fixesLive?.trim() ? ` (fixes live: ${fixesLive.trim()})` : " (no longer marked fixes live)"}${fixesMergeCheck === undefined ? "" : fixesMergeCheck ? " (marked as fixing the merge check: approved work in the project waits on it in Passed, held)" : " (no longer marked as fixing the merge check)"}${size === undefined ? "" : size === null ? " (size cleared)" : ` (size ${size})`}${ownerSetup === undefined ? "" : setupCorrected ? ` (owner setup steps corrected after merge, before the owner's card; they passed the card check again${ownerSetup?.trim() ? "" : " and are now cleared"})` : ownerSetup?.trim() ? " (owner setup steps changed)" : " (owner setup steps cleared)"}${acceptanceCriteria === undefined ? "" : ` (acceptance criteria replaced: ${acceptanceCriteria.length ? acceptanceCriteria.map((c, i) => `${i + 1}. ${criteriaText([c])}`).join(" ") : "none now"})`}${waitsLines.length ? ` (${waitsLines.join("; ")})` : ""}: ${reason}` });
        await noteRunTicket(ticketId);
        // BOS-2075: the reviewers who passed the old steps hear of the correction, so one who thinks it wrong can say so before go-live.
        const told = setupCorrected ? await approvingReviewers(db, ticketId, scope.agentId) : [];
        for (const reviewerId of told) {
          await Promise.resolve(hooks.wake?.(reviewerId, { reason: "setup steps corrected", ticketId, causedByRunId: scope.runId, note: `${me?.name ?? "An agent"} corrected the owner's setup steps on a ticket you approved, after it merged and before the owner's card went out. Reason: ${reason}\nNew steps:\n${ownerSetup?.trim() || "(none: cleared)"}\nOld steps:\n${t.ownerSetup?.trim() || "(none)"}\nIf the new steps are wrong, say so on the ticket (ticket_reply) and tell the CEO; nothing else is needed.` })).catch(() => undefined);
        }
        // Marking it urgent (BOS-1411, warning 2): a real conflict with a ticket ahead in the merge queue is said here,
        // where the order gets chosen. Read-only; nothing is linked, and the merge is not held.
        const urgentNote = urgent === true ? await conflictWarning(review, ticketId).catch(() => "") : "";
        // R40: marking a main-CI ticket says what the mark will and won't hold. Advice only.
        const markNote = fixesMergeCheck === true ? await githubOnlyMarkWarning(db, ticketId).catch(() => "") : "";
        // BOS-4386: the fix is started by the mark itself: Backlog goes to Ready, its assignee is woken at once, the CEO is told.
        const startNote = fixesMergeCheck === true ? await startMergeCheckFix(db, hooks.wake, { ticketId, byAgentId: scope.agentId ?? null, runId: scope.runId ?? null }).catch((e) => `It is marked as the fix, but starting it failed (${e instanceof Error ? e.message : "unknown error"}): assign and wake its assignee by hand.`) : "";
        // The new title or body says "after BOS-n" with no link to it (BOS-1375): advice only, read after the links above are written.
        const orderWarn = title !== undefined || body !== undefined ? unlinkedOrderWarning([title, body], new Set((await db.select({ number: tickets.number }).from(ticketDependencies).innerJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId)).where(eq(ticketDependencies.blockedTicketId, ticketId))).flatMap((r) => (r.number === null ? [] : [r.number])))) : "";
        return text(`Ticket ${ticketId} updated (version ${u.version}).${setupCorrected ? ` The merged ticket's setup steps are corrected; the owner's card will be raised from them at go-live. ${told.length ? `The ${told.length === 1 ? "reviewer" : `${told.length} reviewers`} who approved ${told.length === 1 ? "was" : "were"} told.` : "No approving reviewer to tell."}` : ""}${waitsLines.length ? ` ${waitsLines.join("; ")}.` : waitsOn ? " No waitsOn link changed." : ""}${acceptanceCriteria !== undefined ? ` Its acceptance criteria are replaced and none is reported yet.${t.state === "review" ? " It is in review: reviews were NOT re-requested, so tell the assignee and reviewers the criteria changed." : ""}${criteriaWarning(acceptanceCriteria)}${retiedNote(retied)}${retiedCheckNote(retiedLinks)}${longWatchNote(longWatches)}` : ""}${acceptanceCriteria !== undefined || body !== undefined ? await stagingWarning(db, scope.companyId, stagingTexts(acceptanceCriteria, body)) : ""}${orderWarn}${urgentNote}${markNote}${startNote ? ` ${startNote}` : ""}${planWarning}`);
      } catch (err) {
        if (err instanceof WorkError) return fail(err.message);
        throw err;
      }
    },
  );

  server.registerTool(
    "set_ticket_state",
    {
      description: `Move one of your company's tickets to a new state. Call it with state "review" when your code is finished (commit first; do not wait in In progress for the quick check: Boss Man queues it, holds the ticket in Review as "Being checked", opens the reviews on a pass and sends it back to you with the failing step on a failure), or "done" when it is finished (a no-code ticket assigned to you can be closed by you); ending your turn does not move the ticket. Moving to review, done or blocked needs a summary (up to 240 characters): what you did, or what you are waiting on. Blocked is for a ticket that has not finished its own work and waits on something, and does not count toward the in-progress limits; a ticket whose work is finished and reviewed never goes to Blocked to wait for another ticket's merge (a move from review to Blocked for that reason is refused; it waits in review). Blocked is accepted for a waits-on ticket, an open card (plan cards too), or a blocked_until date at most ${BLOCKED_DATE_MAX_DAYS} days ahead (a longer wait goes to backlog with blocked_until as its re-check date); anything else is refused. A merged ticket with after-merge checks not yet reported, and a check ticket whose build merged, are in Watching (DR-080): Boss Man moves them there and closes them when the checks are reported or the watch ends (not observed, not a fail); Blocked is refused for them, and state watching is accepted only for them. If you are waiting on the owner (to run something, answer or sign off), call raise_decision with blocksTicketId first, and only after you have tried every way to do it yourself. Naming the owner in the summary does not reach them. It is kept on the ticket for whoever reads it next, so write it in plain words with no file paths unless essential. If the ticket has acceptance criteria to check before merge, the summary must say pass or fail for each; a criterion marked checked after merge is reported once the work is live, and the ticket cannot be marked done until it is, unless the work is live and that criterion is tied to an open check ticket (create_ticket checksCriterion): then it can close, the check reports its result here later, and this ticket's watch moves to the check. Pass expected_version (the ticket's version as you last saw it) so the move is refused if the ticket has changed since. When blocking on something with a known time (e.g. a scheduled deployment), pass blocked_until (a future date and time at most ${BLOCKED_DATE_MAX_DAYS} days ahead, ISO 8601 with a time zone) and optionally blocked_reason (one line, up to 240 characters): the Scrum Master watchdog then stays quiet until that time plus a grace period. Without blocked_until the normal blocked limit applies. ${HOW_TO_WAIT} ${FINISHED_STAYS_IN_REVIEW} Moving it back to review on code its reviews already passed keeps those approvals and the owner's sign-off; no new review round is opened. When you hand work on to someone else, pass followUps on review or done so it lands on their queue (the followUps parameter describes it in full). A move to done is refused when the summary or your last reply hands work on ("the CEO will", "for X to", "hand to", "next: someone") and neither followUps nor noFollowUpReason is given. The same refusal applies when they name a known edge case, limitation or "not handled" case with no ticket id in that sentence (BOS-2679). A summary on a move to review, blocked or done that promises later work ("I'll make sure…", "a follow-up will…", "I'll file…") is refused unless this run created a ticket, the summary names one (BOS-n), or the move carries followUps (BOS-4524).`,
      inputSchema: { ticketId: z.string().uuid(), state: z.enum(STATES), outcome: z.enum(["completed", "cancelled"]).optional(), expected_version: z.number().int().optional(), summary: z.string().max(240).optional(), watch_trigger: z.enum(WATCH_TRIGGERS).optional().describe("With watching_for: the event Boss Man knows that wakes you on this ticket: gate_ci_failed (a GitHub CI wait at the merge gate failed, on any ticket) or github_main_failed (a GitHub CI run failed on main) or host_script_live (the host's deployer script now matches the repo, so a host-script change is live) or server_update (a server update went in, failed or was switched back) or runner_update (a runner update's swap ended, or its build failed); an update wake names the commit, the times and whether a wrap-up was pressed for it. Words in watching_for never wake you; only this does. A watch names this or watch_outside (BOS-3707)."), watch_outside: z.string().max(200).optional().describe("With watching_for, instead of watch_trigger: one line naming what Boss Man cannot see that this watch waits for (for example: a panel only the owner can open, a third-party status page, a real image install on the owner's own machine). Only a watch with this gets a daily re-read. A time alone (a week of use) is not a reason: name the event or end the watch."), blocked_until: z.string().datetime({ offset: true }).optional(), blocked_reason: z.string().max(BLOCKED_UNTIL_REASON_MAX).optional(), watching_for: z.string().max(200).optional().describe("With state watching, on a ticket that is merged with after-merge checks still unreported, or on a check ticket (create_ticket checksCriterion) whose build is merged and live: one line saying what you are watching for (e.g. a week of real use with no new stuck alerts). The board card shows it."), watch_until: z.string().datetime({ offset: true }).optional().describe(`With watching_for: when the watch ends (ISO 8601 with a time zone, at most ${WATCH_MAX_DAYS} days ahead). Left out, it is ${WATCH_DEFAULT_DAYS} days from go-live; on a ticket already in Watching, the watch keeps the end date it has. Nothing alerts before this date; after it Boss Man alerts you once, then the CEO. A watch on an event (a watch_trigger, or words like "the next real update") ends ${EVENT_WATCH_DAYS} days after go-live when you leave it out; an earlier date is fine, a later one needs watch_until_reason.`), watch_until_reason: z.string().max(200).optional().describe(`With watch_until on an event watch: one line on why the event may still come after ${EVENT_WATCH_DAYS} days from go-live. Needed only for a date later than that.`), ownerSetup: z.string().max(4000).optional().describe(`The owner's steps, for a ticket whose change needs them to do something once it is live (a setting, a secret, a button): plain words by button path, one step per line, e.g. Settings → Funding → Add funding source. Boss Man raises their card with these steps when the change goes live, not at merge. Pass an empty string to clear it. Only the ticket's own assignee, CEO or a manager may set it, and not here once the ticket is merged (until the owner's card is raised at go-live, the assignee or the CEO corrects them with update_ticket ownerSetup and a reason; after that only the owner changes them on the ticket page). ${SETUP_HELP}`), ownerSetupWhy: SETUP_WHY, ownerSetupIfSkipped: SETUP_IF_SKIPPED, lintOverride: LINT_OVERRIDE, fixesLive: z.string().max(FIXES_LIVE_MAX).optional().describe(`${FIXES_LIVE_HELP} An empty string clears it. Only the ticket's own assignee, CEO or a manager may set it here; a reviewer adds it with the review tool.`), followUps: followUpsSchema.optional().describe(`With state review or done. ${FOLLOW_UP_HELP}`), noFollowUpReason: z.string().max(240).optional().describe("With state done: why nothing is handed on although the summary or last reply sounds like it does."), noVisualChange: z.string().max(NO_VISUAL_CHANGE_MAX).optional().describe("With state review, on a branch that changes apps/web/src/styles.css or page/component JSX: one line on why the layout doesn't change (a handler, a label's wording). Without it such a move needs a *-render.test that measures geometry and before/after screenshots attached to the ticket (BOS-2511). Kept in the state note; the reviewer must agree."), surfaces: z.string().max(SURFACES_MAX).optional().describe("With state review, on a branch that changes owner-facing code (a non-test file under apps/web/src, or a server file that builds owner card text): one line naming every screen, card or command form you checked the change applies to (BOS-2733). Kept in the state note as \"Surfaces: …\"; the reviewer judges whether the list is complete."), figuresReading: z.string().max(FIGURES_READING_MAX).optional().describe("With state review, on a branch that adds or changes a figures card (a total and its parts: disk, Funding tokens, Spend page and the other TOTALS_CARDS cards, or the shared breakdown pieces): one reading on real data, \"parts + leftover = total, leftover N%\" (BOS-3472). Kept in the state note as \"Figures reading: ...\"; a summary that already holds a reading in that shape counts."), listGuardWrong: z.string().max(LIST_GUARD_WRONG_MAX).optional().describe("With state review, only after a move was refused for a list guard (BOS-2522) with an edit you are sure is wrong: one line on why. The move then goes ahead, the reason is kept in the state note, and the queued quick check still runs the real guards."), noCodeChangeReason: z.string().max(NO_CODE_CHANGE_REASON_MAX).optional().describe("With state review, when a review asked for changes and the code has not changed since: one line on why no code change is needed (for example, the review asked for a missing write-up). Without it that move is refused. The reason is kept in the state note, where the reviewers see it.") },
    },
    async ({ ticketId, state, outcome, expected_version, summary, watch_trigger, watch_outside, blocked_until, blocked_reason, watching_for, watch_until, watch_until_reason, ownerSetup,ownerSetupWhy, ownerSetupIfSkipped, lintOverride, fixesLive, followUps, noFollowUpReason, noVisualChange, surfaces, figuresReading, listGuardWrong, noCodeChangeReason }) => {
      if (followUps?.length && state !== "review" && state !== "done") return fail("followUps goes with state review or done.");
      const followUpManager = followUps?.length ? await managerIn(db, scope) : false;
      const followUpWho = followUps?.length ? await resolveFollowUpAssignees(db, scope.companyId, followUps, followUpManager) : null;
      if (followUpWho && "error" in followUpWho) return fail(followUpWho.error);
      const badFix = fixesLive ? fixesLiveProblem(fixesLive) : null;
      if (badFix) return fail(badFix);
      const no = await chatRefusal(state);
      if (no) return fail(no);
      // The state note is read by the reviewer as trusted text: on an open review ticket only the
      // reviewer assigned to it may write one (BOS-86, round 9).
      const reviewWrite = await reviewTicketWriteRefusal(db, scope.companyId, ticketId, scope.agentId);
      if (reviewWrite) return fail(reviewWrite);
      const notMine = await moveRefusal(db, scope, ticketId, state === "done" && outcome === "cancelled");
      if (notMine) return fail(notMine);
      // BOS-4900: refuse handing in an unapproved plan-first ticket before running repo/diff checks, pre-writes, or queueing a quick check/CI push.
      if (state === "review" || (state === "done" && outcome !== "cancelled")) {
        const [plan] = await db
          .select({ planFirst: tickets.planFirst, planApprovedAt: tickets.planApprovedAt, systemState: tickets.systemState, outcome: tickets.outcome })
          .from(tickets)
          .where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
        if (plan && needsPlanApproval(plan, state, { by: scope.agentId, outcome })) return fail(PLAN_APPROVAL_REFUSAL);
      }
      // In a project with a repo, a ticket is done when its branch is merged after review (R46, R47).
      if (state === "done") {
        const [t] = await db
          .select({ repoUrl: projects.repoUrl, mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, assignee: tickets.assigneeAgentId, systemState: tickets.systemState })
          .from(tickets)
          .innerJoin(projects, eq(projects.id, tickets.projectId))
          .where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
        // BOS-1837: a ticket that is already done and merged only gets its note replaced (the branch now equals main,
        // so the "no changes of its own" check would wrongly refuse the assignee). Moves that need a diff keep it.
        // BOS-2204: the same holds for a merged ticket Blocked for its after-merge checks: its branch equals main too, so
        // its own assignee closes it (the after-merge criteria are still checked below).
        // DR-080: Watching is that same merged watch, in its own state.
        const doneNoteOnly = !!t?.mergeCommit && (t.systemState === "done" || ((t.systemState === "blocked" || t.systemState === "watching") && !!scope.agentId && t.assignee === scope.agentId));
        // A ticket whose branch is already merged but stayed in review (e.g. waiting on the owner's yes) can be closed by a manager.
        const merged = !!t?.mergeCommit && (await managerIn(db, scope));
        // A no-code ticket never has a branch to merge, so its own assignee closes it once the work is
        // done (BOS-304): the CEO no longer has to move each research, wiki or docs task by hand.
        const ownNoCode = !!t?.noCode && !!scope.agentId && t.assignee === scope.agentId;
        // A ticket whose change shipped on another ticket has nothing of its own to merge; the CEO or a manager may close it.
        // BOS-3261: where the company's toggle says so, a ticket in a project with no repo needs an approved review before
        // it closes (a ticket already done only gets its note replaced). A company with no purpose closes as it always did.
        if (t && !t.repoUrl && outcome !== "cancelled" && t.systemState !== "done" && (await purposeToggleOn(db, scope.companyId, "documentsCloseWithoutRepo")) && !(await approvedReview(db, ticketId))) {
          return fail('This company needs a review before a ticket in a project with no repo can close, and this one has none approved yet: move the ticket to "review" instead. It can be closed once its review is approved.');
        }
        if (t?.repoUrl && outcome !== "cancelled" && !merged && !ownNoCode && !doneNoteOnly) {
          // No code at all means nothing to merge for anyone; otherwise only "nothing changed" can skip review.
          // A manager may still close either, as before, whatever the branch holds.
          const nothingOwn = !!t?.noCode || (await review.needsChanges(ticketId, scope.companyId).catch(() => false));
          if (!nothingOwn) return fail('This project has a repo: move the ticket to "review" instead. It becomes done when its branch is approved, checked and merged.');
          if (!(await managerIn(db, scope))) return fail("This ticket has no changes of its own, so it can't be merged. If its change shipped on another ticket, ask your CEO or manager to close it (set_ticket_state done, naming that ticket in the summary).");
        }
      }
      if ((blocked_until || blocked_reason) && state !== "blocked" && state !== "backlog") return fail("blocked_until and blocked_reason only go with state blocked or backlog.");
      if ((watching_for || watch_until) && state !== "watching") return fail("watching_for and watch_until only go with state watching (DR-080: merged work, or a check ticket whose build merged, waiting on its after-merge checks).");
      if (watch_trigger && !watching_for?.trim()) return fail("watch_trigger goes with watching_for: say in one line what you are watching for.");
      if (watch_until && !watching_for?.trim()) return fail("watch_until goes with watching_for: say in one line what you are watching for.");
      if (watching_for && /[\r\n]/.test(watching_for.trim())) return fail("watching_for must be one line.");
      // BOS-3707: a watch names the event that wakes it, or the one thing Boss Man cannot see that it waits for.
      if (watch_outside && !watching_for?.trim()) return fail("watch_outside goes with watching_for: say in one line what you are watching for.");
      if (watch_trigger && watch_outside?.trim()) return fail("Give watch_trigger (an event Boss Man records) or watch_outside (what it cannot see), not both.");
      if (watch_outside && /[\r\n]/.test(watch_outside.trim())) return fail("watch_outside is one line: say in a few words what Boss Man cannot see.");
      let eventWatchDefault = false;
      let keptEnd = false;
      let watchUntil = watch_until ? new Date(watch_until) : null;
      if (watch_until_reason && !watch_until) return fail("watch_until_reason goes with watch_until.");
      if (watchUntil && watchUntil.getTime() <= Date.now()) return fail("watch_until must be in the future.");
      if (watchUntil && watchUntil.getTime() > Date.now() + WATCH_MAX_DAYS * 24 * 60 * 60 * 1000) return fail(`watch_until can be at most ${WATCH_MAX_DAYS} days ahead. For a longer wait, report what you can and open a follow-up ticket for the rest.`);
      if (blocked_reason && !blocked_until) return fail("blocked_reason goes with blocked_until: give the date and time you are waiting for.");      if (blocked_reason && /[\r\n]/.test(blocked_reason.trim())) return fail("blocked_reason must be one line.");
      const until = blocked_until ? new Date(blocked_until) : null;
      if (until && until.getTime() <= Date.now()) return fail("blocked_until must be in the future.");
      if (state === "in_progress") {
        // A run can't start a ticket that still waits on unfinished work, or a Backlog ticket nobody
        // handed it (BOS-254). The owner, the CEO and managers override.
        const [current] = await db.select({ systemState: tickets.systemState, createdAt: tickets.createdAt, lastActivityAt: tickets.lastActivityAt }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
        if (current && current.systemState !== "in_progress") {
          const blockers = await openBlockers(db, ticketId);
          const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
          const refusal = startRefusal(current, blockers, { agentId: scope.agentId, role: me?.role ?? null });
          if (refusal) return fail(refusal);
        }
      }
      if (until && until.getTime() > Date.now() + BLOCKED_UNTIL_MAX_MS) return fail(`blocked_until can be at most ${BLOCKED_UNTIL_MAX_DAYS} days ahead. For a longer wait, block without a time and raise a decision for the owner.`);
      // DR-080: Blocked holds only near waits; a longer one is parked in Backlog with its re-check date (BOS-2997).
      if (state === "blocked" && until && until.getTime() > Date.now() + BLOCKED_DATE_MAX_MS) return fail(`blocked_until on Blocked can be at most ${BLOCKED_DATE_MAX_DAYS} days ahead. For a longer wait, move the ticket to backlog with blocked_until as its re-check date (up to ${BLOCKED_UNTIL_MAX_DAYS} days, BOS-2997), or link what it waits on (update_ticket waitsOn).`);
      if ((state === "review" || state === "done" || state === "blocked") && !summary?.trim()) return fail(`Moving a ticket to ${state} needs a summary (up to 240 characters): what you did, or what you are waiting on. Call set_ticket_state again with summary.`);
      // With criteria on the ticket, moving to review is only allowed once the state note reports
      // pass or fail for each of them; the refusal names the ones it can't find.
      const [withCriteria] = await db
        .select({ criteria: tickets.acceptanceCriteria, current: tickets.stateNote, prev: tickets.systemState, ceoPlan: tickets.ceoPlan, ceoPlanDeadline: tickets.ceoPlanDeadline, urgent: tickets.urgent, title: tickets.title, assigneeId: tickets.assigneeAgentId, featureId: tickets.featureId, ownerSetup: tickets.ownerSetup, noCode: tickets.noCode, checksTicketId: tickets.checksTicketId, checksCriterion: tickets.checksCriterion, watchingFor: tickets.watchingFor, watchUntil: tickets.watchUntil })
        .from(tickets)
        .where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
      if (withCriteria) {
        // BOS-2599: a follow-up that names a criterion has to name one that can be carried, refused before anything moves.
        if (followUps?.length) {
          const carryBad = criterionCarryRefusal(withCriteria.criteria, withCriteria.current, followUps);
          if (carryBad) return fail(carryBad);
          // BOS-2927: every handed-on criterion goes to exactly one follow-up (or to each with its own share).
          const assignBad = carryAssignmentRefusal(withCriteria.criteria, summary?.trim() ? summary : withCriteria.current, followUps, state);
          if (assignBad) return fail(assignBad);
          // BOS-2864: the follow-up would carry the criterion as its own, so it is refused the same way (reword it on this ticket first).
          const blindCarry = runnerBlindRefusal(followUps.flatMap((_, i) => followUpCriteria(withCriteria.criteria, withCriteria.current, followUps, i)));
          if (blindCarry) return fail(`A follow-up would carry a criterion nobody can observe from the runner. Reword it on this ticket (update_ticket acceptanceCriteria), then hand it on.\n${blindCarry}`);
          // BOS-3244: a follow-up's own before-merge criterion that needs the live host is refused once, with {text, after: "merge"} suggested.
          const liveBad = await followUpLiveRefusal(db, { companyId: scope.companyId, ticketId, agentId: scope.agentId }, followUps);
          if (liveBad) return fail(liveBad);
        }
      }
      if (!withCriteria) return fail("No ticket with that ID in your company.");
      // DR-080 (BOS-3108): merged work (or a check of merged work) waits in Watching, never Blocked; only it may be Watching.
      if (state === "blocked" && (await mergedOrChecksMerged(db, ticketId))) return fail(MERGED_BLOCKED_REFUSAL);
      if (state === "watching" && !(await watchingRule(db, ticketId))) return fail(WATCHING_REFUSAL);
      // BOS-3707: setting a watch, or moving a ticket into Watching, names the event that wakes it or an outside reason.
      // A note-only call on a ticket already in Watching keeps the watch it has.
      if (state === "watching" && (watching_for?.trim() || withCriteria.prev !== "watching") && !watch_trigger && !watch_outside?.trim()) return fail(WATCH_NAMES_NOTHING);
      if (watching_for?.trim()) {
        let [m] = await db.select({ mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, liveAt: tickets.liveAt, mergedAt: tickets.mergedAt, goLiveWait: tickets.goLiveWait }).from(tickets).where(eq(tickets.id, ticketId));
        // BOS-2967: a check ticket never merges; it watches on behalf of the build it checks, once that build is live,
        // and its watch ends from that build's go-live (the same rule event-check-end.ts applies to it).
        if (!hasLanded(m) && withCriteria.checksTicketId && withCriteria.checksCriterion) {
          const [p] = await db.select({ mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, liveAt: tickets.liveAt, mergedAt: tickets.mergedAt, goLiveWait: tickets.goLiveWait }).from(tickets).where(and(eq(tickets.id, withCriteria.checksTicketId), eq(tickets.companyId, scope.companyId)));
          if (!hasLanded(p)) return fail("A watch on a check ticket starts once the ticket it checks has merged and is live. That ticket has not merged yet.");
          if (p!.goLiveWait && !p!.liveAt) return fail("The ticket this checks has merged but is not live yet. Set the watch once it is live; Boss Man wakes you at go-live.");
          m = p;
        }
        if (!m || !hasLanded(m)) return fail("A watch is for a merged ticket whose after-merge checks wait for a later event. This ticket has not merged.");
        // BOS-3707: naming the event or outside reason of a watch that is already on keeps the end date it has.
        // BOS-4626: use the ticket's criteria-aware end (7-day event, 14-day duration floor) when it has landed.
        const held =
          !watchUntil && withCriteria.prev === "watching" && withCriteria.watchingFor
            ? await (async () => {
                const [own] = await db
                  .select({ mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, mergedAt: tickets.mergedAt, liveAt: tickets.liveAt, watchUntil: tickets.watchUntil, acceptanceCriteria: tickets.acceptanceCriteria, stateNote: tickets.stateNote })
                  .from(tickets)
                  .where(eq(tickets.id, ticketId));
                return own && hasLanded(own) ? watchEndFor(own).endsAt : watchEndsAt({ watchUntil: withCriteria.watchUntil, liveAt: m.liveAt, mergedAt: m.mergedAt });
              })()
            : null;
        if (held && held.getTime() > Date.now()) {
          watchUntil = held;
          keptEnd = true;
        }
        // BOS-2863: a watch on an event (a named trigger, or words like "the next real update") ends EVENT_WATCH_DAYS after go-live
        // by default; an earlier date is fine, a later one (up to WATCH_MAX_DAYS) needs a one-line reason.
        if (!keptEnd && (watch_trigger || (eventWatchPhrase(watching_for) && !longWatchPhrase(watching_for)))) {
          const day = 24 * 60 * 60 * 1000;
          const ends = eventWatchEndsAt(m);
          // Go-live more than a week ago: the default is a day from now, so the watch is still a real window.
          const defaultEnd = ends && ends.getTime() > Date.now() ? ends : new Date(Date.now() + day);
          if (!watchUntil) {
            watchUntil = defaultEnd;
            eventWatchDefault = true;
          } else if (watchUntil.getTime() > defaultEnd.getTime() && !watch_until_reason?.trim()) {
            return fail(`An event watch ends ${EVENT_WATCH_DAYS} days after go-live (${defaultEnd.toISOString()}). To watch longer (up to ${WATCH_MAX_DAYS} days), pass watch_until_reason: one line on why the event may still come after that.`);
          }
        }
      }
      // BOS-1879: a head the owner signed off may only sit in review, where the gate merges it.
      if ((state === "in_progress" || state === "blocked") && withCriteria.prev !== state) {
        const [full] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
        if (full && (await signedOffHeadOutsideReview(db, { ...full, systemState: state }, (id) => review.diff(id, scope.companyId).then((d) => d.head || null)))) return fail(SIGNED_OFF_HEAD_REFUSAL);
      }
      // BOS-1571 backstop: a gated ticket made by a path that didn't add the usability criterion (or before it existed)
      // gets it on the move to review, so its author reports it like any other; it is stored with the move.
      const moveGate = { featureId: withCriteria.featureId, ownerSetup: ownerSetup ?? withCriteria.ownerSetup, noCode: withCriteria.noCode, gateNoCode: state === "review" && withCriteria.noCode ? await purposeToggleOn(db, scope.companyId, "usabilityGateNoCode") : false };
      const gateAdded = state === "review" && withCriteria.prev !== "review" && addsUsabilityCriterion(withCriteria.criteria, moveGate);
      if (gateAdded) withCriteria.criteria = withUsabilityCriterion(withCriteria.criteria, moveGate);
      // A merged ticket's setup steps are the ones review saw (BOS-443): a correction before go-live goes through update_ticket (BOS-2075).
      if (ownerSetup !== undefined) {
        const [mergedNow] = await db.select({ mergeCommit: tickets.mergeCommit, ownerSetup: tickets.ownerSetup, ownerSetupDecisionId: tickets.ownerSetupDecisionId }).from(tickets).where(eq(tickets.id, ticketId));
        const next = ownerSetup.trim() || null;
        if (mergedNow?.mergeCommit && next !== (mergedNow.ownerSetup?.trim() || null)) return fail(mergedNow.ownerSetupDecisionId ? SETUP_CARD_RAISED : MERGED_SETUP_VIA_UPDATE);
      }
      if (lintOverride !== undefined && ownerSetup === undefined) return fail("lintOverride goes with ownerSetup.");
      // Same state again (DR-010): only the note changes. No enter-state hooks, no new review round.
      const sameState = withCriteria.prev === state;
      // BOS-4524: a state note that promises later work needs a ticket behind it, just like a reply. A move carrying
      // followUps backs it (except a same-state move, which opens no follow-ups); a ticket created in this run or named
      // in the note is checked by unbackedPromise.
      if ((state === "review" || state === "blocked" || state === "done") && summary && !(followUps?.length && !sameState)) {
        const promise = await unbackedPromise(db, scope, summary);
        if (promise) return fail(unbackedPromiseStateNoteHeld(promise));
      }
      // BOS-1755: the owner's own question on this ticket is unanswered, so closing it as completed would lose their answer.
      if (state === "done" && !sameState && outcome !== "cancelled") {
        const card = await openOwnerOnlyCard(db, ticketId);
        if (card) return fail(`Card ${card} is the owner's question about this ticket and is still open. Keep the ticket in review (it waits there as "Passed, held") and it closes once the owner answers.`);
      }
      // BOS-1361: closing with "X will do the rest" and nothing on X's queue loses the work.
      if (state === "done" && !sameState && outcome !== "cancelled") {
        const handOff = await handOffRefusal(db, ticketId, summary, { followUps, noFollowUpReason });
        if (handOff) return fail(handOff);
      }
      // BOS-2679: a known edge case named in the summary or last reply needs a ticket before review too.
      if (state === "review" && !sameState) {
        const edge = await handOffRefusal(db, ticketId, summary, { followUps, noFollowUpReason }, true);
        if (edge) return fail(edge);
      }
      // DR-052 point 1: setup steps are checked like an owner card when they are written, and the stored ones again
      // on the move to review (host facts may have changed, or they were written before this check existed). A CEO
      // override given with the steps still covers them.
      const setup = ownerSetup !== undefined ? await checkSetupWrite(db, hostFacts, scope, ownerSetup, lintOverride) : null;
      if (setup && setup.error !== null) return fail(setup.error);
      // BOS-1650: steps need their why and if-skipped lines, from what is written now merged with what is stored; the
      // stored ones are checked again on the move to review, so a ticket written before this can't slip through.
      const shapeFail = await setupShapeFail(db, ticketId, { ownerSetup, why: ownerSetupWhy, ifSkipped: ownerSetupIfSkipped }, state === "review" && !sameState);
      if (shapeFail) return fail(`${shapeFail}\nSet them with set_ticket_state ownerSetupWhy and ownerSetupIfSkipped${state === "review" ? ", then move to review again" : ""}.`);
      if (!setup && state === "review" && !sameState) {
        const [stored] = await db.select({ ownerSetup: tickets.ownerSetup, override: tickets.ownerSetupOverride }).from(tickets).where(eq(tickets.id, ticketId));
        const steps = splitSteps(stored?.ownerSetup ?? "");
        const again = steps.length ? ownerSetupWriteCheck(steps, await setupFacts(db, hostFacts, scope.companyId, steps), { lintOverride: parseStoredOverride(stored?.override), byCeo: true, strict: false }) : null;
        if (again && again.error !== null) return fail(`${again.error}\nFix them with set_ticket_state ownerSetup, then move to review again.`);
      }
      // BOS-2076: an after-merge criterion can't be checked before the work is live, so a pass on one given now is
      // stored as "not yet checked" and the reply says so. A done move needs the ticket live already (checked above).
      let heldEarly: string[] = [];
      if (summary && state !== "done" && withCriteria.criteria.some(isAfterMerge)) {
        const [lv] = await db.select({ liveAt: tickets.liveAt, liveMarkedAt: tickets.liveMarkedAt, mergedAt: tickets.mergedAt, wait: tickets.goLiveWait }).from(tickets).where(eq(tickets.id, ticketId));
        const isLive = !!(lv?.liveAt || lv?.liveMarkedAt || (lv?.mergedAt && !lv.wait));
        if (!isLive) {
          const held = holdEarlyAfterMergePasses(withCriteria.criteria, summary);
          heldEarly = held.held;
          summary = held.note;
        }
      }
      const note = summary ?? withCriteria.current;
      // The done gate also reads the state note already on the ticket: the owner's answer on a linked card
      // records its pass or fail there (DR-024 #5), so a short closing summary mustn't hide it.
      const reported = state === "done" ? `${withCriteria.current ?? ""}\n${note ?? ""}` : note;
      // BOS-2417: an after-merge criterion an open check ticket settles later doesn't hold a merged, live ticket open
      // (the go-live wait is refused below); the check still writes its result here when it closes.
      const ties = state === "done" && !sameState && (outcome ?? "completed") === "completed" ? await closableChecks(db, ticketId) : [];
      const tied = tiedCriteria(withCriteria.criteria, ties);
      // A review only needs the before-merge criteria reported: an after-merge one can only be settled
      // once the work is live, so it must not bounce rounds of review (DR-024 #5). Once the work has
      // merged, the ticket can't be done until those after-merge criteria are reported pass or fail.
      if (state === "done") {
        // BOS-1021: the live checks can't be made before the merge is running; closing now would hide that.
        const [w] = await db.select({ wait: tickets.goLiveWait }).from(tickets).where(eq(tickets.id, ticketId));
        if (w?.wait) return fail(`This ticket's merge isn't live yet (${goLiveWaitWords(w.wait as GoLiveWait)}), so its after-merge checks can't be made. ${w.wait === "own" ? "Your company puts its own work live: once it is, the CEO marks it with update_ticket markLive and you are woken" : "Boss Man wakes you when it is live"}; then report them and close the ticket.`);
        // BOS-1586: a criterion with a fact clause is settled by the host's newest report taken after go-live, not by a "pass".
        // A cancel (the CEO's way out) and a repeated move are not held to it.
        if (!sameState && (outcome ?? "completed") === "completed") {
          const [live] = await db.select({ liveAt: tickets.liveAt, liveMarkedAt: tickets.liveMarkedAt, mergedAt: tickets.mergedAt }).from(tickets).where(eq(tickets.id, ticketId));
          if (hostFacts && withCriteria.criteria.some((c) => isAfterMerge(c))) {
            const refusal = hostFactRefusal(withCriteria.criteria, await hostFacts.sync(), live?.liveAt ?? live?.liveMarkedAt ?? live?.mergedAt ?? null, reported ?? "", tied);
            if (refusal) return fail(refusal);
          }
          // R37: a pass on a page-clause criterion must cite a screenshot attached since go-live and quote the page's words.
          if (withCriteria.criteria.some((c) => isAfterMerge(c) && pageClauses(criterionText(c)).length)) {
            const shots = await db.select({ id: ticketImages.id, createdAt: ticketImages.createdAt }).from(ticketImages).where(eq(ticketImages.ticketId, ticketId));
            const refusal = pageShotRefusal(withCriteria.criteria, shots, live?.liveAt ?? live?.liveMarkedAt ?? live?.mergedAt ?? null, reported ?? "");
            if (refusal) return fail(refusal);
          }
          // BOS-2076: a pass on an outside-service criterion (Google, Bing, a sitemap...) must carry a link, a screenshot or a quoted reading.
          // BOS-2598: every ticket, before or after merge, with or without a branch; a no-branch ticket's "since" is its start.
          const [own] = await db.select({ title: tickets.title, body: tickets.body, noCode: tickets.noCode, createdAt: tickets.createdAt }).from(tickets).where(eq(tickets.id, ticketId));
          if (own) {
            const none = noCriteriaOutsideServiceRefusal(own, withCriteria.criteria);
            if (none) return fail(none);
          }
          if (withCriteria.criteria.some((c) => asksOutsideServiceResult(criterionText(c)))) {
            const shots = await db.select({ id: ticketImages.id, createdAt: ticketImages.createdAt }).from(ticketImages).where(eq(ticketImages.ticketId, ticketId));
            const since = live?.liveAt ?? live?.liveMarkedAt ?? live?.mergedAt ?? own?.createdAt ?? null;
            const refusal = outsideServiceEvidenceRefusal(withCriteria.criteria, shots, since, reported ?? "", ownSiteHosts(own?.title, own?.body, withCriteria.criteria.map(criterionText).join("\n")));
            if (refusal) return fail(refusal);
          }
          // BOS-1867: a check ticket's result reaches its parent only through numbered verdicts on its own criteria.
          if (withCriteria.checksTicketId && withCriteria.checksCriterion) {
            const refusal = checkTicketDoneRefusal(withCriteria.criteria, reported, withCriteria.checksCriterion);
            if (refusal) return fail(refusal);
          }
          const uncited = uncitedCardPasses(withCriteria.criteria, `${withCriteria.current ?? ""}\n${note ?? ""}`, await openCardIds(db, ticketId));
          if (uncited.length) return fail(CARD_CITE_REFUSAL(uncited));
        }
      }
      // BOS-2599 (cock-ups G1): a ticket that never merged and has no changes of its own can't have shown a check on real
      // work, so a pass or fail it never wrote would close it on nothing (BOS-2069 closed done with four "[not reported]").
      // Every criterion is held there, after-merge ones included; see holdableUnreported.
      let holdAll = false;
      if (state === "done" && !sameState && (outcome ?? "completed") === "completed" && !(await managerIn(db, scope))) {
        const [own] = await db.select({ mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, mergedAt: tickets.mergedAt }).from(tickets).where(eq(tickets.id, ticketId));
        holdAll = await holdableUnreported(db, { id: ticketId, mergeCommit: own?.mergeCommit ?? null, noCode: own?.noCode ?? null, mergedAt: own?.mergedAt ?? null, criteria: withCriteria.criteria, note: withCriteria.current }, await review.needsChanges(ticketId, scope.companyId).catch(() => false));
      }
      // G1: a done that hands a failed or not-reported criterion on closes the ticket and carries that criterion to the
      // follow-up, so closing is the way to finish a ticket whose outcome can't be settled now (a receipt, an owner step).
      const carried = state === "done" && !sameState && (outcome ?? "completed") === "completed" && followUps?.length ? criteriaToCarry(withCriteria.criteria, reported, followUps.flatMap((f) => (f.criterion !== undefined ? [f.criterion] : []))) : [];
      const carriedTexts: Set<string> = new Set((carried ?? []).map(criterionText));
      const missing = state === "review" ? missingVerdicts(withCriteria.criteria, note, "before") : state === "done" && (outcome ?? "completed") === "completed" ? (holdAll ? missingVerdicts(withCriteria.criteria, reported).filter((m) => !carriedTexts.has(m)) : unreportedUntied(withCriteria.criteria, reported, tied).filter((m) => !carriedTexts.has(m))) : [];
      if (missing.length)
        return fail(
          state === "done"
            ? holdAll
              ? `This ticket never merged and has no changes of its own, so none of its criteria can have been checked on real work, and it can't close with any of them not reported. Not reported: ${missing.map((m) => `"${m}"`).join(", ")}. Say whether each one passes or fails, with what you saw, then move it again. If one can't be checked yet (a service still processing it, or one only the owner can see), hand it on instead: move the ticket to done with followUps, and the follow-up gets the criterion as its own, so the outcome isn't lost.`
              : `This ticket's work is merged, and its after-merge acceptance criteria aren't reported yet. Not reported: ${missing.map((m) => `"${m}"`).join(", ")}. Say whether each one passes or fails, then move it again. If one can only be checked by the owner, put a card in front of them (raise_decision with blocksTicketId set to this ticket, and criterion set to that check's number): their answer records the check's pass or fail, so you can close it once they have. If one needs a later event (a week of use, a future run), split it out to a check ticket (create_ticket checksCriterion): a criterion tied to an open check ticket doesn't hold the close, and the check reports here when it is done. A fail still closes this ticket: Boss Man opens the follow-up for it, assigned to this ticket's assignee.`
            : `This ticket has acceptance criteria to report before it merges, and the summary must give pass or fail for each of them. Not reported: ${missing.map((m) => `"${m}"`).join(", ")}. Say whether each one passes or fails, then move it again. Numbered verdicts in criteria order work too and are shorter, e.g. "1 pass; 2 pass; 3 fail: reason".${withCriteria.criteria.some(isAfterMerge) ? " The after-merge criteria don't need a verdict at review." : ""}${gateAdded ? ` The last one, "Usability gate", is built in for feature tickets and tickets with owner setup steps (criterion ${withCriteria.criteria.length}): ${REAL_USE_ASK}` : ""}`,
        );
      // BOS-4466: going to Review without ever starting is a start; refused before the runner is asked or a check is queued.
      const overInHand = state === "review" && !sameState ? await unstartedReviewRefusal(db, ticketId) : null;
      if (overInHand) return fail(overInHand);
      // A code ticket with nothing changed in the repository can't be reviewed; research and wiki
      // tickets are marked "no code" and are not held to this.
      if (state === "review" && (await review.needsChanges(ticketId, scope.companyId).catch(() => false))) return fail(NOTHING_CHANGED);
      // BOS-3481: work committed on another branch (a reopened ticket's fix on a side branch) never reaches the ticket's branch,
      // so the gate would approve it and merge nothing. Refused here with the runner's reason and the fix.
      if (state === "review" && !sameState) {
        const stray = await review.unsyncedReason(ticketId, scope.companyId).catch(() => null);
        if (stray) return fail(`Not moved to review: the ticket's copy holds commits the ticket's branch doesn't have, so a review would approve them and the merge would bring in nothing. ${stray}. Put the work on the ticket's branch, commit, then move the ticket to review again.`);
      }
      // BOS-4619: uncommitted files are not on the branch, so a review would read code the check never tested and the
      // merge would send it back. No-code tickets skip this; Boss Man's own moves and the owner's hand moves use moveTicket directly.
      if (state === "review" && !sameState && !withCriteria.noCode) {
        const dirty = await review.uncommittedRefusal(ticketId, scope.companyId).catch(() => null);
        if (dirty) return fail(dirty);
      }
      // BOS-1664: a branch that changes CI or image files needs GitHub's own jobs green (or marked not applicable) first.
      if (state === "review" && !sameState && checkRequests) {
        const ciHold = await checkRequests.reviewRefusal(scope.companyId, ticketId, scope.agentId).catch(() => null);
        if (ciHold) return fail(ciHold);
      }
      // BOS-2511: a layout change needs a geometry render test and before/after screenshots, or noVisualChange. A runner
      // that can't give the diff skips it (like the checks above), so an outage can't freeze every move; the reply says so.
      if (noVisualChange !== undefined && state !== "review") return fail("noVisualChange goes with state review.");
      if (noVisualChange !== undefined) {
        const bad = noVisualChangeProblem(noVisualChange);
        if (bad) return fail(bad);
        // BOS-3094: a criterion that asks for before/after shots, not yet marked pass in this move's summary or the note.
        const [own] = await db.select({ criteria: tickets.acceptanceCriteria, note: tickets.stateNote }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
        if (own && noVisualChange.trim()) {
          const shotBad = noVisualChangeVsShotCriterion(readVerdicts(own.criteria, summary?.trim() ? summary : own.note));
          if (shotBad) return fail(shotBad);
        }
      }
      // BOS-2522: the list guards (owner-controls, wake-classes, update-waits) on the changed files, refused with the exact
      // edits. listGuardWrong lets a wrong refusal through; the quick check still runs the real guards, so that costs no more
      // than before this check existed.
      if (listGuardWrong !== undefined && state !== "review") return fail("listGuardWrong goes with state review.");
      if (listGuardWrong !== undefined) {
        const bad = listGuardWrongProblem(listGuardWrong);
        if (bad) return fail(bad);
      }
      // BOS-4580: a move to review on the same head a reviewer asked for changes on is refused once, naming the open
      // requests; noCodeChangeReason lets it through when the request was answered in words, and reviewers see the reason.
      if (noCodeChangeReason !== undefined && state !== "review") return fail("noCodeChangeReason goes with state review.");
      if (noCodeChangeReason !== undefined) {
        const bad = noCodeChangeReasonProblem(noCodeChangeReason);
        if (bad) return fail(bad);
      }
      let sameHeadRequests: OpenChangeRequest[] = [];
      let sameHead: string | null = null;
      if (state === "review" && !sameState && (await hasUnansweredChangeRequests(db, ticketId))) {
        const head = await review.head(ticketId).catch(() => null);
        if (!head && noCodeChangeReason?.trim()) {
          return fail(
            withCriteria.noCode
              ? "Not moved to review: this ticket has no code, so it does not need noCodeChangeReason. Nothing was changed. Make the same move again without it."
              : "Not moved to review: Boss Man could not read your branch, so it could not record noCodeChangeReason. Nothing was changed. Make the same move again in a few minutes.",
          );
        }
        if (head) {
          const open = await openChangeRequestsOnHead(db, ticketId, head);
          if (open.length) {
            if (!noCodeChangeReason?.trim()) {
              return fail(
                `Not moved to review: the code has not changed since a review asked for changes (it is still at commit ${head.slice(0, 8)}). Still to answer:\n${openChangeRequestsNote(open)}\n\nChange the code and commit, then move the ticket again. If no code change is needed (for example, the review asked for a missing write-up), move it again with noCodeChangeReason saying why. The reviewers will see your reason.`,
              );
            }
            sameHeadRequests = open;
            sameHead = head;
            summary = `${summary?.trim() ?? ""}\nNo code change needed (author's reason): ${noCodeChangeReason.trim()}`.trim();
          }
        }
      }
      // BOS-2733: owner-facing code needs a surfaces line; the diff is the one the checks below read.
      if (surfaces !== undefined && state !== "review") return fail("surfaces goes with state review.");
      if (surfaces?.trim()) {
        const bad = surfacesProblem(surfaces);
        if (bad) return fail(bad);
      }
      // BOS-3472: a figures card needs one real-data reading; checked here for its shape, asked for below from the diff.
      if (figuresReading !== undefined && state !== "review") return fail("figuresReading goes with state review.");
      if (figuresReading?.trim()) {
        const bad = figuresReadingProblem(figuresReading);
        if (bad) return fail(bad);
      }
      let renderUnread = "";
      // BOS-3262: the four gates below match Boss Man's own folders, lists and screens (apps/web/src, owner-controls.ts,
      // its render tests), so they run only for the company whose merges this server deploys. Another company's repo
      // may use the same folder names for its own app, and was asked for Boss Man's Surfaces, render test and words.
      if (state === "review" && !sameState && !withCriteria.noCode && (await serverIsGoLive(db, scope.companyId))) {
        // All diff-based move checks share diffOnce so the runner is asked once. Refusals are given together.
        const reads = diffOnce(review);
        const [r, g, site] = await Promise.all([
          renderCheckForMove(db, reads, { ticketId, companyId: scope.companyId, noVisualChange }),
          listGuardForMove(db, reads, { ticketId, companyId: scope.companyId }),
          siteCheckForMove(db, reads, { ticketId, companyId: scope.companyId }),
        ]);
        const guardRefusal = listGuardWrong?.trim() ? undefined : g.refusal;
        // BOS-2733: the same cached diff; one that can't be read skips the check, like the others.
        const [withRepo] = surfaces?.trim() ? [] : await db.select({ url: projects.repoUrl }).from(tickets).innerJoin(projects, eq(projects.id, tickets.projectId)).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
        const ownerFacing = withRepo?.url ? ownerFacingFiles(await reads.diff(ticketId, scope.companyId).catch(() => ({ files: [] }))) : [];
        const surfacesRefused = ownerFacing.length ? surfacesRefusal(ownerFacing) : undefined;
        // BOS-3144: the "New words:" line the reviewer's approval needs (BOS-2709), asked of the author first. An unreadable diff skips it.
        // BOS-3283: a term the branch adds to owner-terms.ts counts, read from the branch's own copy of the file.
        const wordsRefused = await reads.diff(ticketId, scope.companyId).then(async (d) => {
          const paths = d.files.map((f) => f.path);
          const first = authorNewWordsRefusal(paths, summary);
          return first ? authorNewWordsRefusal(paths, summary, await termsOnBranch(reads, ticketId, scope.companyId)) : null;
        }, () => null);
        // BOS-3472: the same cached diff; one that can't be read skips the ask, like surfaces.
        const figuresRefused =
          figuresReading?.trim() || summaryHasFiguresReading(summary)
            ? undefined
            : await reads.diff(ticketId, scope.companyId).then((d) => {
                const files = figuresCardFiles(d);
                return files.length ? figuresReadingRefusal(files) : undefined;
              }, () => undefined);
        if (r.refusal || guardRefusal || surfacesRefused || wordsRefused || figuresRefused || site.refusal) return fail([r.refusal, guardRefusal, surfacesRefused, wordsRefused, figuresRefused, site.refusal].filter(Boolean).join("\n\n"));
        if (surfaces?.trim()) summary = `${summary?.trim() ?? ""}\nSurfaces: ${surfaces.trim()}`;
        if (figuresReading?.trim()) summary = `${summary?.trim() ?? ""}\nFigures reading: ${figuresReading.trim()}`;
        if (r.skipped) renderUnread = "\n\nThe branch's diff couldn't be read, so the screen-change check (BOS-2511) was skipped: if this changes a screen's layout, add a render test and before/after screenshots anyway; the reviewer will ask for them.";
        if (g.skipped && !r.skipped) renderUnread += "\n\nThe list-guard check (BOS-2522) couldn't run, so the queued quick check is the first to run the owner-controls, wake-classes and update-waits guards.";
        if (site.skipped) renderUnread += "\n\nThe website screenshot check (BOS-4147) was skipped because the branch's own changes couldn't be read or told apart from main's: if this changes apps/site/, attach Chromium and WebKit laptop and phone screenshots anyway; the reviewer will check them.";
        // Kept with the move so the reviewer reads it and agrees or not.
        if (r.layout && noVisualChange?.trim()) summary = `${summary?.trim() ?? ""}\nNo visual change (author's reason): ${noVisualChange.trim()}`;
        if (g.refusal && listGuardWrong?.trim()) summary = `${summary?.trim() ?? ""}\nList-guard check overruled (author's reason): ${listGuardWrong.trim()}`;
      }
      // A ticket waiting on the owner has to show in their Your review lane, which it only does through an open decision.
      // BOS-2967: the watch given with this move is stored by it, so a check ticket's watch counts as its hold already.
      const watchingNow = watching_for?.trim() ? true : undefined;
      // BOS-4304: parked by date, with a ticket or card named in words: link it, so its finish or answer wakes the assignee (the date is only the deadline).
      // It runs before the refusals below, which read the holds it makes; a refusal after it takes these links back (failParked), so a refused park leaves none.
      const parkMade = (state === "blocked" || state === "backlog") && until && scope.agentId
        ? await linkParkedWaits(db, { companyId: scope.companyId, ticketId, agentId: scope.agentId, text: `${summary ?? ""}\n${blocked_reason ?? ""}`, link: (blockerId) => work.addDependency(ticketId, { ticketId: blockerId, until: "merged" }, scope.agentId) }).catch(() => ({ lines: [], ticketIds: [], cardIds: [] }) as ParkLinks)
        : ({ lines: [], ticketIds: [], cardIds: [] } as ParkLinks);
      const parkLinked = parkMade.lines;
      const failParked = async (message: string) => {
        await undoParkedLinks(db, ticketId, parkMade).catch(() => undefined);
        return fail(message);
      };
      const blockedNow = state === "blocked" || state === "watching" ? await blockedHolds(db, ticketId, { blockedUntil: until ?? null, watching: watchingNow }) : [];
      if (state === "blocked" && !blockedNow.length) {
        return failParked(BLOCKED_REFUSAL);
      }
      // R36 (BOS-1679): a note that names a colleague needs a link to their ticket; a date only wakes this ticket's own agent.
      // DR-080: a Watching note too (BOS-2141 held it for the merged watch when that lived in Blocked).
      if (state === "blocked" || state === "watching") {
        const named = await refusalForNamedAgent(db, { companyId: scope.companyId, agentId: scope.agentId, text: `${summary ?? ""}\n${blocked_reason ?? ""}`, holds: blockedNow });
        if (named) return failParked(named);
        // BOS-2142: the same for a note that names only another ticket, on unmerged and merged-watch work alike.
        const namedTicket = await refusalForNamedTicket(db, { companyId: scope.companyId, ticketId, text: `${summary ?? ""}\n${blocked_reason ?? ""}`, holds: blockedNow });
        if (namedTicket) return failParked(namedTicket);
      }
      // BOS-2741 (R2): the state note is owner-facing text; a receipt as the result is held (a Blocked note may say it is waiting).
      if (summary) {
        const receiptHold = ownerTextReceiptRefusal(summary, { allowReceipt: state === "blocked" });
        if (receiptHold) return failParked(receiptHold);
      }
      // BOS-1576: a note that says the ticket waits on the owner needs a card in their queue, in any state.
      if (state !== "done" && waitsOnOwnerNote(summary) && !(await ticketHasOpenCard(db, ticketId))) return failParked(OWNER_WAIT_REFUSAL);
      // BOS-1591 (R21): a ticket parked in Backlog, Ready or Blocked for something needs a link to what settles it (a ticket, a card, an engagement or a date).
      if ((state === "backlog" || state === "ready" || state === "blocked") && waitsForNote(summary) && !(await blockedHolds(db, ticketId, { blockedUntil: until ?? null, watching: watchingNow })).length) return failParked(WAIT_LINK_REFUSAL);
      // BOS-1509: finished, reviewed work whose only wait is another ticket's merge stays in review ("Passed, held").
      let waitsOnMergeOnly = false;
      if (state === "blocked" && !sameState && !until && (withCriteria.prev === "review" || withCriteria.prev === "in_progress")) {
        const open = await openBlockers(db, ticketId);
        waitsOnMergeOnly = open.length > 0 && open.every((b) => b.kind === "ticket") && (await blockedHolds(db, ticketId)).every((h) => h.kind === "blocker");
        if (waitsOnMergeOnly && withCriteria.prev === "review") return failParked(REVIEW_BLOCKED_REFUSAL);
      }
      // The move itself is moveTicket's (DR-047): the column, the WIP limit, the field rules, the history line,
      // the merge line's "left" event, and the done, review and feature steps after a real change. This tool
      // only says whom to wake: the chain depth of this run goes with each wake.
      const at = new Date();
      // BOS-4234: when a manager/CEO moves to review and sets fixesLive in the same call, pre-write fixesLive and
      // live_fix_trusted (guarded by expected_version, rolled back if moveTicket fails) before holdForReview so
      // checkPlace reports the lifted position and there is no window before the trusted mark is stored.
      let preLiveFix: { prevFixesLive: string | null; hadTrusted: boolean } | null = null;
      if (state === "review" && !sameState && checkRequests && fixesLive?.trim() && (await managerIn(db, scope))) {
        const [cur] = await db.select({ fixesLive: tickets.fixesLive, version: tickets.version }).from(tickets).where(eq(tickets.id, ticketId));
        if (cur && (expected_version === undefined || cur.version === expected_version)) {
          const hadTrusted = (await trustedLiveFixTicketIds(db, [ticketId])).has(ticketId);
          const updated = await db
            .update(tickets)
            .set({ fixesLive: fixesLive.trim() })
            .where(expected_version === undefined ? eq(tickets.id, ticketId) : and(eq(tickets.id, ticketId), eq(tickets.version, expected_version)))
            .returning({ id: tickets.id });
          if (updated.length) {
            await setLiveFixTrusted(db, ticketId, "manager", at);
            preLiveFix = { prevFixesLive: cur.fixesLive, hadTrusted };
          }
        }
      }
      // BOS-1906: with no passing quick check on the head, Boss Man queues it and the ticket waits in review as "Being checked":
      // no review round opens and no reviewer is woken until it passes.
      const beingChecked = state === "review" && !sameState && checkRequests ? await checkRequests.holdForReview({ companyId: scope.companyId, agentId: scope.agentId, ticketId }) : { held: false as const };
      // BOS-3262: a project with no check and no check script: the move goes ahead unchecked, and the state note says so.
      const noCheck = !beingChecked.held && "noCheck" in beingChecked && !!beingChecked.noCheck;
      if (noCheck) summary = `${summary?.trim() ?? ""}\n${NO_CHECK_COMMAND}`.trim();
      let moved: Awaited<ReturnType<typeof moveTicket>>;
      try {
        moved = await moveTicket(db, ticketId, state, {
          by: scope.agentId,
          companyId: scope.companyId,
          expectedVersion: expected_version,
          outcome,
          note: summary,
          blockedUntil: state === "blocked" || state === "backlog" ? until : undefined,
          blockedUntilReason: blocked_reason?.trim() || null,
          fields: { ...(watching_for?.trim() ? { watchingFor: watching_for.trim(), watchUntil, watchTrigger: watch_trigger ?? null, watchOutside: watch_outside?.trim() || null } : {}), ...(beingChecked.held ? { checkHoldAt: at } : {}), ...(gateAdded ? { acceptanceCriteria: withCriteria.criteria } : {}), ...(summary?.trim() ? { stateNote: summary.trim(), stateNoteAt: at, stateNoteStaleAt: null, lastPostAt: at } : {}), ...(carried?.length ? { stateNote: reported, stateNoteAt: at, stateNoteStaleAt: null } : {}), ...(ownerSetup !== undefined ? { ownerSetup: ownerSetup.trim() || null, ownerSetupOverride: setup?.error === null && ownerSetup.trim() ? setup.override : null } : {}), ...(ownerSetupWhy !== undefined ? { ownerSetupWhy: ownerSetupWhy.trim() || null } : {}), ...(ownerSetupIfSkipped !== undefined ? { ownerSetupIfSkipped: ownerSetupIfSkipped.trim() || null } : {}), ...(fixesLive !== undefined ? { fixesLive: fixesLive.trim() || null, ...(fixesLive.trim() ? await keptMarkColumns(db, { agentId: scope.agentId }, at) : {}) } : {}) },
          hooks: {
            onDone: () => hooks.onTicketDone?.(ticketId, scope.runId),
            onReview: beingChecked.held ? undefined : () => hooks.onTicketReview?.(ticketId, scope.agentId, scope.runId),
            onFeature: (fid) => feedback.syncFeature(fid),
          },
          now: at,
        });
      } catch (e) {
        if (preLiveFix) {
          await db.update(tickets).set({ fixesLive: preLiveFix.prevFixesLive }).where(eq(tickets.id, ticketId)).catch(() => undefined);
          if (!preLiveFix.hadTrusted) await clearLiveFixTrusted(db, ticketId).catch(() => undefined);
        }
        await undoParkedLinks(db, ticketId, parkMade).catch(() => undefined);
        if (e instanceof WorkError) return fail(e.message);
        throw e;
      }
      if (sameHeadRequests.length && sameHead) {
        await recordChangesAnsweredInWords(db, { companyId: scope.companyId, ticketId, agentId: scope.agentId, head: sameHead, reason: noCodeChangeReason!.trim(), requests: sameHeadRequests, at }).catch((err) =>
          log(`BOS-4580: could not record noCodeChangeReason for ticket ${ticketId} on head ${sameHead}: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      // BOS-4234: setting fixesLive books the CEO a wake for the end of this ticket's next check; clearing drops a fixesLive booking.
      // Only CEO/manager sets grant automatic queue priority (assignee self-set marks do not jump the shared check queue).
      if (fixesLive !== undefined) {
        if (fixesLive.trim() && state !== "done" && !moved.ticket.mergeCommit) {
          if (!preLiveFix && (await managerIn(db, scope))) await setLiveFixTrusted(db, ticketId, "manager", at);
          if (!moved.ticket.noCode) await bookCeoCheckWatch(db, { companyId: scope.companyId, ticketId, trigger: "fixesLive" }, at);
        } else if (!fixesLive.trim()) {
          await clearLiveFixTrusted(db, ticketId);
          await clearCeoCheckWatch(db, ticketId, "fixesLive");
        }
      }
      // BOS-4743: marking a held ticket as a live fix re-checks its same-files hold at once.
      if (fixesLive?.trim() && moved.ticket.systemState === "review" && moved.ticket.reviewHeldAt) await hooks.reconsiderPriorityHold?.(ticketId).catch(() => undefined);
      // BOS-3249 (design 4F): a ticket parked on an outside service's receipt (Blocked, Watching or Done) gets a readback
      // deadline: the date the agent gave, at most 3 days. The ledger raises one fault to the assignee if it passes with no
      // result recorded. The reading it expects is the note's own words.
      if (moved.changed && (state === "blocked" || state === "watching" || state === "done")) {
        const receiptText = `${summary ?? ""}\n${blocked_reason ?? ""}`;
        if (submitReply(receiptText)) {
          const gave = state === "blocked" ? until : state === "watching" ? watchUntil : null;
          await startReadback(db, { companyId: scope.companyId, ticketId, state, what: summary?.trim() || `the ${state === "done" ? "" : `${state} `}ticket's outside-service reading`, startedAt: at, dueAt: gave ?? new Date(at.getTime() + READBACK_MAX_MS) }).catch(() => undefined);
        }
      }
      // BOS-3111: a watch that names an event subscribes to it (one row per ticket and event); a changed watch replaces the old rows.
      // A move out of Blocked (the watch is over, or the ticket is back at work) drops its rows. watch_trigger always comes with watching_for here.
      if (watching_for?.trim()) {
        await unsubscribeTicket(db, ticketId).catch(() => undefined);
        // BOS-3707: only a named trigger subscribes; the watch's words never do.
        await subscribeTicket(db, ticketId, watching_for.trim(), watch_trigger ?? null).catch(() => undefined);
      } else if (state !== "blocked") {
        await unsubscribeTicket(db, ticketId).catch(() => undefined);
      }
      // BOS-2179: record the branch's files and post any overlap notes owed. Advisory, not awaited: the move never waits on the runner for it.
      if (state === "review" && moved.changed) void review.recordFiles(ticketId).catch(() => undefined);
      // BOS-1209: Blocked on an open card needs a hold row, or answering the card has nothing to release.
      if (state === "blocked" && !sameState && !until) {
        for (const cardId of await openCardIds(db, ticketId)) {
          const [has] = await db.select({ id: ticketDependencies.id }).from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, ticketId), eq(ticketDependencies.blockerDecisionId, cardId))).limit(1);
          if (!has) await addTicketDependency(db, { companyId: scope.companyId, blockedTicketId: ticketId, blockerDecisionId: cardId, actor: { type: "agent", agentId: scope.agentId ?? null }, now: () => at }).catch(() => undefined);
        }
      }
      // R36 (BOS-1679): the third date-only park in a row, with no link between, wakes the CEO once with the ticket and its note.
      if (state === "blocked") {
        const parks = await noteBlockedPark(db, { companyId: scope.companyId, ticketId, agentId: scope.agentId, holds: await blockedHolds(db, ticketId, { blockedUntil: until ?? null, watching: watchingNow }), at }).catch(() => null);
        // BOS-2402: a CEO plan whose deadline (plus grace) is still ahead already explains the repeated parking.
        if (parks && hooks.wake && !planHoldsAlerts({ ceoPlan: withCriteria.ceoPlan, ceoPlanDeadline: withCriteria.ceoPlanDeadline }, at)) {
          const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, scope.companyId), eq(agents.role, "ceo")));
          if (ceo && ceo.id !== scope.agentId) {
            await Promise.resolve(hooks.wake(ceo.id, { reason: "parked by date again and again", ticketId, causedByRunId: scope.runId, note: `"${withCriteria.title}" has been parked by date ${parks} times in a row with no link to what settles it. Its note: ${summary?.trim() ?? "(none)"}. Whoever it waits on may not know. Find who acts, link their ticket (update_ticket waitsOn) or open one for them.` })).catch(() => undefined);
          }
        }
      }
      // A state note is a post: the run's silence is measured from it (BOS-314).
      if (summary?.trim() && scope.agentId) await db.update(runsTable).set({ lastPostAt: at }).where(eq(runsTable.id, scope.runId));
      await noteRunTicket(ticketId);
      // BOS-3690: a report the owner asked for in chat that a run closes gets its "Got it" card in the Decisions queue too
      // (done by an agent's own run here; done by a sweep through onDone in scheduler.onTicketDone). Independent of the chat wake.
      if (state === "done" && !sameState) await raiseReportCard(db, ticketId, at).catch(() => []);
      // BOS-2417: closed with criteria left to open check tickets: the watch goes with them, and the reply says where.
      let tieNote = "";
      if (state === "done" && !sameState && moved.changed && tied.size) {
        const left = ties.filter((o) => tied.has(o.criterion - 1));
        const took = await moveWatchToChecks(db, ticketId, left).catch(() => [] as typeof left);
        const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, scope.companyId));
        const ref = (o: (typeof left)[number]) => ticketRef(co?.prefix, o.number) ?? o.id;
        const unassigned = left.filter((o) => !o.assigneeAgentId);
        tieNote = `\n\nClosed with ${left.map((o) => `criterion ${o.criterion} left to ${ref(o)}`).join(", ")}. Each still writes its pass or fail on this ticket when it closes; a fail wakes the CEO, a pass wakes nobody.${took.length ? ` This ticket's watch moved to ${took.map(ref).join(", ")}: its trigger now wakes ${took.length > 1 ? "their assignees" : "that ticket's assignee"}, not you.` : ""}${unassigned.length ? ` ${unassigned.map(ref).join(", ")} ${unassigned.length > 1 ? "have" : "has"} no assignee, so nobody is woken for ${unassigned.length > 1 ? "them" : "it"}: ask your CEO to assign ${unassigned.length > 1 ? "them" : "it"}.` : ""}`;
      }
      let followUp = "";
      // Only on a real state change: repeating a move must not open the same follow-ups again.
      if (followUps?.length && sameState) followUp += "\n\nThe ticket was already in that state, so no follow-ups were opened.";
      if (followUps?.length && !sameState && followUpWho && "ids" in followUpWho) {
        const opened = await openFollowUps(db, work, ticketId, followUps, followUpWho.ids, scope.agentId, { isManager: followUpManager, suggested: followUpWho.suggested }).catch(() => null);
        // R52: a ticket asked for in chat that hands out follow-ups is reported back in that chat (done does it too, in onTicketDone).
        if (opened?.length) {
          const owed = await dueChatReport(db, ticketId, new Date(), scope.runId).catch(() => null);
          if (owed) await Promise.resolve(hooks.wake?.(owed.agentId, { reason: CHAT_REASON, note: "", priority: 4, causedByRunId: scope.runId })).catch(() => undefined);
        }
        // BOS-2855: a follow-up an open check ticket already carries is not opened; say which ticket holds it.
        const joined = opened?.filter((o) => o.joined) ?? [];
        if (joined.length) followUp += `\n\n${joined.map((o) => `Follow-up "${o.title}" was not opened: open check ticket ${o.ref} (#/tickets/${o.id}) already carries ${o.carried.length === 1 ? "its criterion" : "its criteria"} (${o.carried.map((c) => `"${c}"`).join(", ")}) and reports the result on this ticket`).join("; ")}. If it was meant as separate work, create it with create_ticket.`;
        // BOS-4172: a follow-up is not opened when an open ticket in the project has a similar title; name it, as create_ticket does.
        const similar = opened?.filter((o) => o.similar) ?? [];
        if (similar.length) followUp += `\n\n${similar.map((o) => `Follow-up "${o.title}" was not opened: open ticket ${o.similar!.ref} (#/tickets/${o.similar!.id}) in this project has a similar title`).join("; ")}. If one of them already covers it, don't file it again; if yours is different, repeat the move with notDuplicateReason on that followUps entry (one line saying why), and the reason is kept on the new ticket.`;
        const made = opened?.filter((o) => !o.joined && !o.similar) ?? null;
        followUp += made && !made.length && (joined.length || similar.length)
          ? ""
          : made
          ? `\n\nBoss Man opened ${made.length === 1 ? "the follow-up" : "the follow-ups"}: ${made.map((o) => `${o.ref} (#/tickets/${o.id}) "${o.title}" for ${o.assignee}${o.feature ? `, kept under the unreleased feature "${o.feature}" because it carries its unfinished criterion` : ", filed with no feature (a delivered feature is baselined)"}${o.carried.length ? `, carrying ${o.carried.length === 1 ? "this criterion" : `these ${o.carried.length} criteria`}: ${o.carried.map((c) => `"${c}"`).join(", ")}` : ""}${o.checks.length ? `, with its long watch on check ticket${o.checks.length > 1 ? "s" : ""} ${o.checks.join(", ")}` : ""}`).join("; ")}. Don't create them again.`
          : `\n\nThe move worked, but Boss Man couldn't open the follow-ups. Create them with create_ticket.`;
      }
      // A live check that failed doesn't hold the merged ticket open: Boss Man opens a filled-in, owned
      // follow-up for it (DR-009 #5, BOS-575), so nobody files a bare title by hand. A cancel makes none.
      // BOS-3389: only for a criterion whose latest verdict is a fail, and that no open ticket already checks. It runs
      // after the followUps above, so a hand-on in this same move that carries the criterion counts (BOS-3340).
      const fails = state === "done" && !sameState && (outcome ?? "completed") === "completed" ? latestAfterMergeFails(withCriteria.criteria, withCriteria.current, note) : { failed: [], passedSince: [] };
      const covered = fails.failed.length ? await openCheckersOf(db, ticketId, fails.failed).catch(() => []) : [];
      const failedLive = fails.failed.filter((text) => !covered.some((c) => c.criterion === text));
      const skipped = await noteSkippedFollowUps(db, ticketId, scope.agentId, { passedSince: fails.passedSince, covered }).catch(() => [] as string[]);
      if (skipped.length) followUp += `\n\n${skipped.join("\n")}`;
      if (failedLive.length) {
        const f = await review.followUpFailedChecks(ticketId, failedLive, reported ?? "", scope.agentId).catch(() => null);
        followUp += f
          ? `\n\nAn after-merge check failed, so Boss Man opened the follow-up ${f.ref} (#/tickets/${f.id}) "${f.title}", assigned to ${f.assignee ?? "the CEO"}, and told the CEO. Don't create another one.`
          : `\n\nAn after-merge check failed, but Boss Man couldn't open its follow-up ticket. Create it with create_ticket: a description of what failed, a risk and an assignee, and this ticket's link.`;
      }
      // The check that counts is at the merge, but telling the agent now saves it waiting hours to
      // find out its migration number is taken (BOS-219). It never holds the move up.
      const warn = (state === "review" && !sameState ? await migrationWarning(review, ticketId, scope.companyId) : "") + renderUnread;
      // A reminder, not a refusal (DR-011 point 2): a code ticket with nothing written for the owner may well
      // have nothing for them to do, and the developer is the only one who knows.
      const [setupNow] = state === "review" && !sameState ? await db.select({ ownerSetup: tickets.ownerSetup }).from(tickets).where(eq(tickets.id, ticketId)) : [];
      const setupHint = state === "review" && !sameState && !setupNow?.ownerSetup?.trim() ? "\n\nIf the owner has to do anything once this is live (a setting, a secret, a button), add the steps in plain words by button path with set_ticket_state ownerSetup." : "";
      // BOS-734: a head that moves after the owner's sign-off card is raised can void it.
      const signoffHint = state === "review" && !sameState ? "\n\nWhile this waits on review or the owner's sign-off, don't merge main into the branch unless the merge gate says it clashes. Boss Man carries a sign-off over only when main was merged in automatically with no clashes and no new code; a hand-fixed merge or a new commit means the owner must sign off again." : "";
      if (moved.held) return text(`Ticket ${ticketId} did not start: ${moved.held} It is in Ready and starts by itself when there is room.`);
      // BOS-1958: still in review, so no new round opens; the reviewers who asked for changes and haven't seen the new code are asked again.
      const reAsked = state === "review" && sameState ? await review.reAskChangesRequested(ticketId, scope.companyId, scope.runId).catch(() => []) : [];
      // BOS-1509: the CEO's plan and urgent tickets. The move stands; the mover is told, and so is the CEO, once per move.
      let planNote = "";
      if (!sameState) {
        const now = new Date();
        const [me] = scope.agentId ? await db.select({ role: agents.role, name: agents.name }).from(agents).where(eq(agents.id, scope.agentId)) : [];
        const byCeo = me?.role === "ceo";
        const planned = unexpiredPlan(withCriteria, now) && leavesPlan(withCriteria.prev, state);
        const backwards = withCriteria.urgent && urgentBackwards(withCriteria.prev, state);
        // BOS-2737: the reply says the CEO was alerted only when this wake was actually sent.
        let ceoWokenAt: Date | null = null;
        if ((planned || backwards) && !byCeo && hooks.wake) {
          const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, scope.companyId), eq(agents.role, "ceo")));
          if (ceo && ceo.id !== scope.agentId) {
            const plan = planned ? ceoPlanText(withCriteria, now, 1000) : null;
            ceoWokenAt = await Promise.resolve(hooks.wake(ceo.id, { reason: "ticket moved off plan", ticketId, causedByRunId: scope.runId, note: ceoMoveNote({ title: withCriteria.title, ref: null, from: withCriteria.prev, to: state, mover: me?.name ?? "An agent", summary: summary?.trim() || null, plan, urgent: !!backwards }) })).then(() => now, () => null);
          }
        }
        if (planned) planNote = planMoveWarning(ceoPlanText(withCriteria, now, 1000)!, withCriteria.prev, state, byCeo, ceoWokenAt);
        if (state === "blocked" && withCriteria.prev === "in_progress" && waitsOnMergeOnly && (await db.select({ id: reviewRequests.id }).from(reviewRequests).where(eq(reviewRequests.ticketId, ticketId)).limit(1)).length) planNote += `\n\n${IN_PROGRESS_BLOCKED_WARNING}`;
      }
      // BOS-2288: a watch names the event that wakes it; with none named, a daily re-read is booked so it can't go silent.
      let watchNote = "";
      if (eventWatchDefault && watchUntil) watchNote = `\n\nThis is a watch on an event, so it ends ${EVENT_WATCH_DAYS} days after go-live (${watchUntil.toISOString()}) unless you gave a date.`;
      if (keptEnd && watchUntil) watchNote = `\n\nThe watch keeps its end date, ${watchUntil.toISOString()}. Pass watch_until to change it.`;
      if (watching_for?.trim()) {
        // BOS-3707: a watch with no outside reason any more keeps no daily re-read from the one before.
        if (!watch_outside?.trim()) await db.update(tickets).set({ monitorAt: null, monitorNote: null, monitorOutside: null, monitorAttempts: 0 }).where(and(eq(tickets.id, ticketId), like(tickets.monitorNote, `${DAILY_WATCH_NOTE}%`)));
        if (watch_trigger) watchNote += `\n\nWatch trigger: ${watch_trigger}. Boss Man wakes you on this ticket when it happens.`;
        else if (watch_outside?.trim()) {
          // BOS-3707: only a watch for what Boss Man can't see is re-read every day.
          const booked = await work.setMonitor(ticketId, { at: new Date(Date.now() + 24 * 60 * 60 * 1000), note: `${DAILY_WATCH_NOTE}${watching_for.trim()}`, maxChecks: WATCH_DAILY_CHECKS, by: { agentId: scope.agentId!, companyId: scope.companyId }, outside: watch_outside.trim() }).then(() => true).catch(() => false);
          watchNote += booked
            ? `\n\nOutside reason: ${watch_outside.trim()}. Boss Man booked a re-read of this watch once a day (up to ${WATCH_DAILY_CHECKS} times) and will wake you on it. Pass watch_trigger (${WATCH_TRIGGERS.join(" or ")}) to be woken by an event instead.`
            : `\n\nOutside reason: ${watch_outside.trim()}. Boss Man could not book the daily re-read. Call schedule_check yourself with outside, or pass watch_trigger (${WATCH_TRIGGERS.join(" or ")}).`;
        }
      }
      const heldNote = heldEarly.length ? `\n\nNot counted yet: ${heldEarly.map((h) => `"${h}"`).join(", ")} ${heldEarly.length > 1 ? "are checks" : "is a check"} for after the work is live, so the pass was stored as "not yet checked". Report it once the ticket is live.` : "";
      // BOS-3943 (companion to reversing R85's mover-skip): if the mover now holds one or more open reviews on this ticket (e.g. a stand-in review), name them in the tool result.
      let ownReviewNote = "";
      if (state === "review" && !sameState && !beingChecked.held && scope.agentId) {
        const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, scope.companyId));
        ownReviewNote = await moverReviewNote(db, moved.ticket, scope.agentId, ticketRef(co?.prefix, moved.ticket.number) ?? ticketId).catch(() => "");
      }
      return text(`Ticket ${ticketId} is now ${state}.${heldNote}${moved.urgentOver ? " It started in a kept place, past your usual limit, because the owner or the CEO marked it urgent, Boss Man opened it as one that can't wait, or it is the root of a wait." : ""}${beingChecked.held ? ` Boss Man queued its quick check (${beingChecked.where}), so it waits in Review as "Being checked" and no reviewer is woken until the check passes. A pass opens the reviews by itself; ${scope.agentId === moved.ticket.assigneeAgentId ? "you are woken only if it fails" : "its assignee is woken if it fails"}. End your turn; don't call request_check or poll.` : ""}${noCheck ? ` ${NO_CHECK_COMMAND} The reviews opened straight away.` : ""}${ownReviewNote}${sameState ? (reAsked.length ? ` It was already in review, so the note changed and no new round opened. ${reAsked.join(" and ")} asked for changes on earlier code and ${reAsked.length > 1 ? "were" : "was"} asked to review again; reviewers who approved were not asked.` : " It was already there, so only the note changed and no reviews were re-requested (no reviewer who asked for changes needed to look again).") : ""}${followUp}${tieNote}${watchNote}${planNote}${parkLinked.length ? `\n\n${parkLinked.join("\n")}` : ""}${warn}${setupHint}${signoffHint}${(await getHold(db)) && !(await runPassedHold(db, scope.runId)) ? ` ${WRAP_UP}` : ""}${waitsOnAdvice(summary)}`);
    },
  );
}

/**
 * A short note for the agent, when one of the ticket's new migration numbers is already on the
 * default branch (BOS-219). Only a clash with the default branch is worth saying at review time:
 * a clash with another open branch is not, because that branch hasn't merged and the agent can't
 * know whether it ever will (DR-037). Telling agents to rename against open branches caused about
 * 35 renumber commits and gaps on main, so that advice is gone.
 */
async function migrationWarning(review: Services["review"], ticketId: string, companyId: string): Promise<string> {
  const m = await review.migrations(ticketId, companyId).catch(() => null);
  if (!m?.needed) return "";
  return `\n\nHeads up (BOS-219): a migration number is already taken on the default branch: ${m.why.join("; ")}. The merge gate renumbers it (to ${String(m.next).padStart(4, "0")} or later) and keeps the SQL unchanged; don't rename it by hand. The merge will send it back only if the gate refuses.${m.others.length ? ` Other numbers taken: ${m.others.join("; ")}.` : ""}`;
}

/** The merge-line conflict warning for a mark-urgent (BOS-1411, warning 2): the same line the sign-off card gets. Empty when there is none. */
async function conflictWarning(review: Services["review"], ticketId: string): Promise<string> {
  const conflicts = await review.mergeLineClashes(ticketId);
  const note = conflictNote(conflicts);
  return note ? `\n\n${note}` : "";
}

/** What Blocked accepts (BOS-1171); the refusal names every kind. Blocked tickets never count toward the in-progress limits. */
export const BLOCKED_REFUSAL =
  `Blocked is for a ticket that only waits. It is accepted when the ticket: (1) waits on another ticket, a decision or an engagement (update_ticket waitsOn, or create_ticket with parent set to this ticket; its own after-merge check doesn't count, since that reports once this work is finished: finish it and move it to review); (2) has an open card on it, a plan card included (raise_decision with blocksTicketId, or a plan waiting for approval); or (3) waits for a known time at most ${BLOCKED_DATE_MAX_DAYS} days away: pass blocked_until with blocked_reason (for a longer wait, Backlog with blocked_until as its re-check date, up to ${BLOCKED_UNTIL_MAX_DAYS} days, BOS-2997). Merged work, and a check ticket whose build merged, is never Blocked: Boss Man keeps it in Watching (DR-080). A date only wakes you: if a colleague has to act, link their ticket (you can add waitsOn to your own ticket; ask the CEO to open one for them if none exists), and a note that names them is refused without it. Parked by date 3 times in a row wakes the CEO. If you need the owner, call raise_decision with blocksTicketId first: a note in the summary does not reach them. Once blocked you can still use schedule_check to re-check later.`;


/**
 * A worker moves only its own tickets (BOS-73): assigned to it, a sub-task of one assigned to it, or one it
 * created that nobody holds yet. Cancelling skips review and merge, so only the CEO or a manager may.
 */
async function moveRefusal(db: Db, scope: Scope, ticketId: string, cancelling: boolean): Promise<string | null> {
  if (await managerIn(db, scope)) return null;
  if (cancelling) return "Only your CEO or a manager can cancel a ticket. If it should be dropped, nudge them with the reason.";
  const [t] = await db.select({ assignee: tickets.assigneeAgentId, createdBy: tickets.createdByAgentId, parentId: tickets.parentTicketId }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, scope.companyId)));
  if (!t) return "No ticket with that ID in your company.";
  const me = scope.agentId;
  if (me && (t.assignee === me || (!t.assignee && t.createdBy === me))) return null;
  const [parent] = me && t.parentId ? await db.select({ assignee: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, t.parentId)) : [];
  if (me && parent?.assignee === me) return null;
  return "That ticket isn't yours: you can move only tickets assigned to you and sub-tasks of them. If it needs to move, tell its assignee or your CEO (ticket_reply on it, or nudge them).";
}
