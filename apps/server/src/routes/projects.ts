// Projects and the setup wizard (R16, R56–R58), owner only. Moved out of app.ts unchanged (BOS-298 step 15).
// The caller passes its owner scope, so requireOwner and the app's error handler still apply:
// this registers routes on that instance rather than through app.register, which would add a new scope.
// The board and a project's ticket routes stay in app.ts with the other ticket routes.
import type { FastifyInstance } from "fastify";
import { and, count, desc, eq, gte, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { GITHUB_CI_LABELS, GITHUB_CI_MODES, NO_CHECK, fullCheckAtGateOn, githubCiMode, STANDARD_CHECKS, SYSTEM_STATES, findCredential, parseRepoUrl, repoUrlAllowed, usdToMicros, type ClaudeCheckReason, type DetectResult, type GitCheckReason, type TokenCheckStatus } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, costEvents, fundingSources, projects, runners as runnersTable, runs as runsTable, secretGrants, secrets, settings, tickets } from "../db/schema.js";
import { GitHostError, type gitHostService } from "../services/git-hosts.js";
import { MAX_GITHUB_WRITES_PER_HOUR, type GithubWriteLimiter } from "../services/github-write-limiter.js";
import { DEFAULT_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, MIN_INTERVAL_MINUTES, WATCH_TOKEN_ENV, type githubWatchService } from "../services/github-watch.js";
import type { launcherService } from "../services/launcher.js";
import { record } from "../services/activity.js";
import { githubCiChanged, unchosenGithubCi, type GithubCiChangeDeps } from "../services/github-ci-setting.js";
import { parkedByDateSql } from "../services/go-live-note.js";
import { BRIEF_TITLES, autoBriefNote, briefSlug, briefTicketBody, findBrief, openBriefTicket } from "../services/project-brief.js";
import { summarizeCostChecks, listFlaggedRuns, pricedCoverage } from "../services/cost-check.js";
import { servedByKind } from "../services/served-account.js";
import { approveHeldCostRepair, COST_REPAIR_HELD, REPAIR_MONTHS, repairReadout, runCostRepairOnce, storedReadoutExtras } from "../services/cost-repair.js";
import { monthStartUtc, projectMonthlyTrend, projectPlanUse, projectSpendMicros } from "../services/project-spend.js";
import { validZone } from "../services/spend-report.js";
import type { checkPolicy as checkPolicyIn } from "../services/review-policy.js";
import { RunnerGone, RunnerTimeout, type runnersService } from "../services/runners.js";
import type { secretsService } from "../services/secrets.js";
import type { setupService } from "../services/setup.js";
import { importChecklist } from "../services/import-checklist.js";
import { instructionReviewsService, runnerReader } from "../services/instruction-reviews.js";
import { RecommendedError, type recommendedSetupService } from "../services/recommended-setup.js";
import { WorkError, type workService } from "../services/work.js";

const Uuid = z.string().uuid();
const IdParam = z.object({ id: Uuid });
const State = z.enum(SYSTEM_STATES);
const Column = z.object({ name: z.string().trim().min(1).max(60), systemState: State, wipLimit: z.number().int().positive().nullable().optional() });

export function projectRoutes(
  owner: FastifyInstance,
  db: Db,
  deps: {
    work: ReturnType<typeof workService>;
    launch: ReturnType<typeof launcherService>;
    gitHosts: ReturnType<typeof gitHostService>;
    setup: ReturnType<typeof setupService>;
    /** BOS-3265: the recommended-setup checklist for existing companies. */
    recommended: ReturnType<typeof recommendedSetupService>;
    runners: ReturnType<typeof runnersService>;
    secretsSvc: ReturnType<typeof secretsService>;
    /** The company review-policy check, bound to the db (app.ts uses it for the company routes too). */
    checkPolicy: (companyId: string, body: unknown) => ReturnType<typeof checkPolicyIn>;
    /** Notes new scope for the CEO's next run; app.ts uses it for objectives and milestones too. */
    teamCheck: (companyId: string, what: string) => Promise<void>;
    githubWatch: ReturnType<typeof githubWatchService>;
    /** BOS-4243: what a change of a project's GitHub CI setting does besides saving it. */
    githubCi: GithubCiChangeDeps;
    /** BOS-4423 / BOS-4424: re-read hourly GitHub write caps and wake queued writes when a project's cap or archive state changes. */
    githubWrites: Pick<GithubWriteLimiter, "refreshCaps">;
    now?: () => Date;
  },
) {
  const { work, launch, gitHosts, setup, runners, secretsSvc, checkPolicy, teamCheck, githubWatch } = deps;
  // BOS-3670: a connected project's own agent instruction files are read when it is connected, and reviewed before agents load them.
  const instructions = instructionReviewsService(db, {
    read: runnerReader(db, runners),
    createTicket: (projectId, input) => work.createTicket(projectId, input),
    closeReview: (ticketId, note, outcome) => work.updateTicket(ticketId, { state: "done", outcome, stateNote: note }),
    now: deps.now,
  });

  /** Where the project's own agent instruction files stand: not read yet, none, waiting for the review or the owner, allowed or blocked. */
  owner.get("/api/projects/:id/instruction-review", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    return instructions.view(id);
  });

  /** The project's own policy, or null when it uses the company's. */
  owner.get("/api/projects/:id/review-policy", async (req, reply) => {
    const [p] = await db.select({ policy: projects.reviewPolicy }).from(projects).where(eq(projects.id, IdParam.parse(req.params).id));
    return p ? { policy: p.policy } : reply.code(404).send({ error: "not_found" });
  });
  owner.put("/api/projects/:id/review-policy", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [proj] = await db.select({ companyId: projects.companyId, name: projects.name }).from(projects).where(eq(projects.id, id));
    if (!proj) return reply.code(404).send({ error: "not_found" });
    const p = await checkPolicy(proj.companyId, req.body);
    if (typeof p === "string") return reply.code(400).send({ error: "invalid_review_policy", message: p });
    await db.update(projects).set({ reviewPolicy: p }).where(eq(projects.id, id));
    // Logged like the company's policy (routes/policy.ts), so a change in who reviews can be traced (BOS-1969).
    await record(db, { companyId: proj.companyId, kind: "settings", summary: `Owner changed the review policy for project ${proj.name}` });
    return { policy: p };
  });
  owner.delete("/api/projects/:id/review-policy", async (req, reply) => {
    const [p] = await db.update(projects).set({ reviewPolicy: null }).where(eq(projects.id, IdParam.parse(req.params).id)).returning({ companyId: projects.companyId, name: projects.name });
    if (!p) return reply.code(404).send({ error: "not_found" });
    await record(db, { companyId: p.companyId, kind: "settings", summary: `Owner reset project ${p.name} to the company review policy` });
    return { policy: null };
  });

  // The GitHub watcher's setting (BOS-1393): owner only, never an agent tool. The token is a company secret
  // (GITHUB_WATCH_TOKEN); only whether it is there is shown, never its value.
  const WatchBody = z
    .object({
      enabled: z.boolean(),
      repo: z.string().trim().max(140).regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, "The repository must look like owner/name."),
      intervalMinutes: z.number().int().min(MIN_INTERVAL_MINUTES, `Check at most every ${MIN_INTERVAL_MINUTES} minutes.`).max(MAX_INTERVAL_MINUTES),
      watchAlerts: z.boolean(),
      watchIssues: z.boolean(),
      watchDiscussions: z.boolean(),
      skipLogins: z.array(z.string().trim().max(45)).max(20),
    })
    .partial();
  const watchView = async (projectId: string, companyId: string) => {
    const w = await githubWatch.get(projectId);
    // The grant's name only: reading it doesn't decrypt the token.
    const hasToken = (await secretsSvc.grantsForCompany(companyId)).some((g) => g.envName === WATCH_TOKEN_ENV && !g.deployTargetId);
    return {
      enabled: w?.enabled ?? false,
      repo: w?.repo ?? "",
      intervalMinutes: w?.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES,
      watchAlerts: w?.watchAlerts ?? true,
      // BOS-2126: the other project that holds this repo's alert watching (old data only), so the choice is never silent.
      alertsHeldBy: await githubWatch.alertsHeldBy(projectId, companyId),
      watchIssues: w?.watchIssues ?? true,
      watchDiscussions: w?.watchDiscussions ?? true,
      skipLogins: w?.skipLogins ?? [],
      status: w?.status ?? "idle",
      lastError: w?.lastError ?? null,
      lastRunAt: w?.lastRunAt ?? null,
      lastNewNotes: w?.lastNewNotes ?? 0,
      backoffUntil: w?.backoffUntil ?? null,
      hasToken,
      tokenName: WATCH_TOKEN_ENV,
    };
  };
  owner.get("/api/projects/:id/github-watch", async (req, reply) => {
    const [p] = await db.select({ id: projects.id, companyId: projects.companyId }).from(projects).where(eq(projects.id, IdParam.parse(req.params).id));
    return p ? watchView(p.id, p.companyId) : reply.code(404).send({ error: "not_found" });
  });
  owner.put("/api/projects/:id/github-watch", async (req, reply) => {
    const [p] = await db.select({ id: projects.id, companyId: projects.companyId }).from(projects).where(eq(projects.id, IdParam.parse(req.params).id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    await githubWatch.save(p.id, p.companyId, WatchBody.parse(req.body));
    return watchView(p.id, p.companyId);
  });
  owner.post("/api/projects/:id/github-watch/check-now", async (req, reply) => {
    const [p] = await db.select({ id: projects.id, companyId: projects.companyId }).from(projects).where(eq(projects.id, IdParam.parse(req.params).id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    await githubWatch.runOne(p.id, { force: true });
    return watchView(p.id, p.companyId);
  });

  owner.get("/api/companies/:id/projects", async (req) => {
    const { id } = IdParam.parse(req.params);
    return db.select().from(projects).where(eq(projects.companyId, id)).orderBy(projects.name);
  });

  // One summary per project for the Projects list in settings (BOS-2421): open work, points left, finished in 30 days, this month's spend
  // (the same projectSpendMicros the budget page uses), and the last merge. One request for the whole company.
  owner.get("/api/companies/:id/projects-summary", async (req) => {
    const { id } = IdParam.parse(req.params);
    const t = deps.now ? deps.now() : new Date();
    const monthStart = monthStartUtc(t);
    const since = new Date(t.getTime() - 30 * 86_400_000);
    const open = sql`${tickets.systemState} <> 'done'`;
    const rows = await db
      .select({
        projectId: projects.id,
        monthlyCap: projects.monthlyCapMicros,
        open: sql<string>`count(${tickets.id}) filter (where ${open})`,
        inReview: sql<string>`count(${tickets.id}) filter (where ${tickets.systemState} = 'review')`,
        // BOS-2463: really blocked, leaving out merged work only waiting for a live check (the Dashboard's split).
        // BOS-2532 (G2): points and unsized count the same set, so a task saved with a size of 0 is unsized here too, not
        // "no points and not unsized" (the forecast reads it the same way, via effectiveSize in planning.ts).
        blocked: sql<string>`count(${tickets.id}) filter (where ${tickets.systemState} = 'blocked' and not ${parkedByDateSql})`,
        points: sql<string>`coalesce(sum(greatest(${tickets.size}, 1)) filter (where ${open} and ${tickets.size} > 0), 0)`,
        unsized: sql<string>`count(${tickets.id}) filter (where ${open} and (${tickets.size} is null or ${tickets.size} <= 0))`,
        finished: sql<string>`count(${tickets.id}) filter (where ${tickets.systemState} = 'done' and ${tickets.outcome} is distinct from 'cancelled' and ${tickets.stateChangedAt} >= ${since})`,
        lastMergeAt: sql<Date | null>`max(${tickets.mergedAt})`,
      })
      .from(projects)
      .leftJoin(tickets, eq(tickets.projectId, projects.id))
      .where(eq(projects.companyId, id))
      .groupBy(projects.id, projects.monthlyCapMicros);
    const out = [];
    for (const r of rows) {
      out.push({
        projectId: r.projectId,
        open: Number(r.open),
        inReview: Number(r.inReview),
        blocked: Number(r.blocked),
        pointsLeft: Number(r.points),
        unsized: Number(r.unsized),
        finishedLast30Days: Number(r.finished),
        monthMicros: await projectSpendMicros(db, r.projectId, monthStart),
        // BOS-3381: how much of this month's run money has a price, so a project row in the Projects list never shows a
        // bare total that leaves out runs with no price. Subscription use isn't money (as projectSpendMicros), so it is
        // left out here too, or a plan run on an unpriced model would raise a false note beside a correct total.
        monthPricedCoverage: await pricedCoverage(db, and(sql`${runsTable.ticketId} in (select ${tickets.id} from ${tickets} where ${tickets.projectId} = ${r.projectId})`, gte(runsTable.startedAt, monthStart), sql`not ${servedByKind("subscription", monthStart)}`)),
        monthlyCapMicros: r.monthlyCap,
        lastMergeAt: r.lastMergeAt ? new Date(r.lastMergeAt).toISOString() : null,
      });
    }
    return { projects: out };
  });

  owner.post("/api/companies/:id/projects", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const body = z.object({ name: z.string().trim().min(1).max(80), columns: z.array(Column).optional() }).parse(req.body);
    const p = await work.createProject(id, body.name, body.columns);
    await teamCheck(id, `created a project, "${p.name}" (${p.id})`);
    return reply.code(201).send(p);
  });

  owner.patch("/api/projects/:id", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const b = z
      .object({
        name: z.string().trim().min(1).max(80),
        repoUrl: z
          .string()
          .trim()
          .max(500)
          .refine(repoUrlAllowed, "Give an https://, ssh://, git@ or local path address. Plain http:// works for a LAN address such as http://192.0.2.10:3003/you/repo.git.")
          .refine((u) => !findCredential(u), "The address looks like it contains a credential. Grant a GIT_TOKEN secret to the company instead.")
          .nullable(),
        defaultBranch: z.string().trim().min(1).max(200),
        verifyCommand: z.string().trim().min(1).max(1000).nullable(),
        deepVerifyCommand: z.string().trim().min(1).max(1000).nullable(),
        ticketCostCapUsd: z.number().positive().nullable(),
        starred: z.boolean(),
        monthlyCapUsd: z.number().positive().nullable(),
        archived: z.boolean(),
        landing: z.enum(["merge", "pull_request"]),
        githubCi: z.enum(GITHUB_CI_MODES),
        gitHost: z.enum(["github", "gitea"]).nullable(),
        gitApiBase: z
          .string()
          .trim()
          .max(500)
          .refine((u) => /^https:\/\//.test(u) || (u.startsWith("http://") && repoUrlAllowed(u)), "Give the API's https:// address, or http:// on a LAN address.")
          .nullable(),
        githubWritesPerHour: z.number().int().min(1, "Give at least 1 write an hour.").max(MAX_GITHUB_WRITES_PER_HOUR, `Give at most ${MAX_GITHUB_WRITES_PER_HOUR} writes an hour (GitHub's secondary limit).`).nullable(),
      })
      .partial()
      .parse(req.body);
    const { ticketCostCapUsd, monthlyCapUsd, archived, ...fields } = b;
    // Archiving hides the project from agents, so work still open in it would be stranded.
    if (archived) {
      const [open] = await db.select({ n: count() }).from(tickets).where(and(eq(tickets.projectId, id), ne(tickets.systemState, "done")));
      if (open!.n) return reply.code(409).send({ error: "open_tickets", message: `This project has ${open!.n} open task${open!.n === 1 ? "" : "s"}. Finish or cancel ${open!.n === 1 ? "it" : "them"} before archiving.` });
    }
    if (archived !== undefined) Object.assign(fields, { archivedAt: archived ? new Date() : null, ...(archived ? { starred: false } : {}) });
    // A new repo address finds its host (R59), unless the owner set one with it.
    if (fields.repoUrl !== undefined && fields.gitHost === undefined) {
      const found = fields.repoUrl ? await gitHosts.detect(fields.repoUrl) : null;
      Object.assign(fields, { gitHost: found?.gitHost ?? null, gitApiBase: found?.gitApiBase ?? null });
    }
    // The owner set this git address themselves, so its private address is meant (a LAN git server); the guard keeps it (BOS-708).
    if (fields.repoUrl !== undefined) Object.assign(fields, { allowPrivate: !!fields.repoUrl });
    const [before] =
      fields.githubCi !== undefined || fields.deepVerifyCommand !== undefined || fields.gitHost !== undefined || fields.repoUrl !== undefined || fields.defaultBranch !== undefined
        ? await db.select({ companyId: projects.companyId, githubCi: projects.githubCi, deepVerifyCommand: projects.deepVerifyCommand, gitHost: projects.gitHost, repoUrl: projects.repoUrl, defaultBranch: projects.defaultBranch }).from(projects).where(eq(projects.id, id))
        : [];
    // BOS-4243: "before a release only" is "the full check runs at the merge gate instead of GitHub". With no full check command
    // there is nothing to run, so the project would merge on its quick check alone with GitHub gone: refused, in plain words, in
    // both directions (choosing it with no command, and clearing the command while it is chosen).
    // BOS-4389: the setting only has an effect, and Settings only shows it, on a GitHub project. On any other host a stored
    // "before a release only" is inert, so it must not refuse clearing the command there (the owner cannot see the setting to
    // change it). A move back to GitHub with that stored value and no command, when the request does not choose a setting, resets it to
    // what a project nobody chose for gets (unchosenGithubCi) rather than refusing the move or landing on GitHub in a state it refuses.
    if (before) {
      const nextHost = fields.gitHost !== undefined ? fields.gitHost : before.gitHost;
      const nextDeep = fields.deepVerifyCommand !== undefined ? fields.deepVerifyCommand : before.deepVerifyCommand;
      if (fields.githubCi === undefined && before.gitHost !== "github" && fullCheckAtGateOn(nextHost, before.githubCi) && !nextDeep) fields.githubCi = await unchosenGithubCi(db, before.companyId);
      const nextMode = githubCiMode(fields.githubCi ?? before.githubCi);
      if (fullCheckAtGateOn(nextHost, nextMode) && !nextDeep) return reply.code(409).send({ error: "no_full_check", message: `"${GITHUB_CI_LABELS.before_release.label}" runs the project's full check at every merge, and this project has none. Fill in "For high-risk work, also" (the full check command) first, or choose "${GITHUB_CI_LABELS.off.label}" or "${GITHUB_CI_LABELS.every_merge.label}".` });
    }
    const [p] = await db
      .update(projects)
      .set({ ...fields, ...(ticketCostCapUsd !== undefined ? { ticketCostCapMicros: ticketCostCapUsd === null ? null : usdToMicros(ticketCostCapUsd) } : {}), ...(monthlyCapUsd !== undefined ? { monthlyCapMicros: monthlyCapUsd === null ? null : usdToMicros(monthlyCapUsd) } : {}) })
      .where(eq(projects.id, id))
      .returning();
    // A new repo address (or archiving) changes which git host the company's runner may reach.
    const repoChanged = fields.repoUrl !== undefined && fields.repoUrl !== (before?.repoUrl ?? null);
    const branchChanged = fields.defaultBranch !== undefined && fields.defaultBranch !== before?.defaultBranch;
    const syncedAllow = p && (fields.repoUrl !== undefined || archived !== undefined) ? launch.syncAllow(p.companyId).catch(() => undefined) : Promise.resolve();
    // BOS-3670: a repository was newly connected or changed (or its default branch changed): mark it pending synchronously
    // before returning so any run starting right away fails closed, then scan once the runner's egress allowlist is synced.
    if (p?.repoUrl && (repoChanged || branchChanged)) {
      await instructions.markConnecting(id);
      void syncedAllow.then(() => instructions.scan(id, "connect")).catch(() => undefined);
    }
    if (!p) return reply.code(404).send({ error: "not_found" });
    // Names the fields only, never their values: a repo address or command could carry something private (BOS-1987).
    const changed = Object.keys(b);
    if (changed.length) await record(db, { companyId: p.companyId, kind: "settings", summary: `Owner changed project ${p.name}: ${changed.join(", ")}` });
    // BOS-4632: with no repo its unmerged builds get no merge commit, so their checks stop waiting on one.
    if (fields.repoUrl === null) await work.alignProjectCheckLinks(p.id);
    // BOS-4243: leaving "every merge" releases what waited on GitHub and tells the owner what no longer happens.
    if (fields.githubCi !== undefined && before && p.gitHost === "github") await githubCiChanged(db, deps.githubCi, p, before.githubCi, fields.githubCi);
    // BOS-4423 / BOS-4424: a changed write cap or archive state can raise or lower the company's hourly cap and wake queued writes.
    if (fields.githubWritesPerHour !== undefined || archived !== undefined) await deps.githubWrites.refreshCaps();
    return p;
  });

  // What a project has cost (money only, as on the dashboard: subscription use is excluded). "This month" is the UTC calendar month.
  owner.get("/api/projects/:id/spend", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [p] = await db.select({ cap: projects.ticketCostCapMicros, monthlyCap: projects.monthlyCapMicros }).from(projects).where(eq(projects.id, id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    const t = deps.now ? deps.now() : new Date();
    const monthStart = monthStartUtc(t);
    const month = await projectSpendMicros(db, id, monthStart);
    const all = await projectSpendMicros(db, id);
    // Costliest tasks: pay-as-you-go money and plan (subscription) list-price estimate, ranked by the two together (BOS-1563).
    const sum = sql<string>`sum(${costEvents.costMicros})`;
    const paygSum = sql<string>`coalesce(sum(${costEvents.costMicros}) filter (where ${fundingSources.kind} <> 'subscription'), 0)`;
    const planSum = sql<string>`coalesce(sum(${costEvents.costMicros}) filter (where ${fundingSources.kind} = 'subscription'), 0)`;
    const top = await db
      .select({ id: tickets.id, title: tickets.title, micros: paygSum, planMicros: planSum })
      .from(costEvents)
      .innerJoin(fundingSources, eq(fundingSources.id, costEvents.fundingSourceId))
      .innerJoin(runsTable, eq(runsTable.id, costEvents.runId))
      .innerJoin(tickets, eq(tickets.id, runsTable.ticketId))
      .where(eq(tickets.projectId, id))
      .groupBy(tickets.id, tickets.title)
      .orderBy(desc(sum))
      .limit(10);
    const plan = await projectPlanUse(db, id, monthStart);
    // Tokens from every run on the project's tasks, subscription runs included (they have no money cost but still use the plan).
    const tokenSum = (since?: Date) =>
      db
        .select({ input: sql<string>`coalesce(sum(${runsTable.inputTokens}), 0)`, output: sql<string>`coalesce(sum(${runsTable.outputTokens}), 0)`, cacheRead: sql<string>`coalesce(sum(${runsTable.cachedReadTokens}), 0)`, cacheWrite: sql<string>`coalesce(sum(${runsTable.cachedWriteTokens}), 0)` })
        .from(runsTable)
        .innerJoin(tickets, eq(tickets.id, runsTable.ticketId))
        .where(since ? and(eq(tickets.projectId, id), gte(runsTable.startedAt, since)) : eq(tickets.projectId, id))
        .then(([r]) => ({ input: Number(r?.input ?? 0), output: Number(r?.output ?? 0), cacheRead: Number(r?.cacheRead ?? 0), cacheWrite: Number(r?.cacheWrite ?? 0) }));
    const tokens = { month: await tokenSum(monthStart), total: await tokenSum() };
    // The cost sanity check (BOS-1866): runs on this project's tasks whose recorded cost disagrees with their tokens at list price, and runs not checked.
    const costWhere = sql`${runsTable.ticketId} in (select ${tickets.id} from ${tickets} where ${tickets.projectId} = ${id})` as ReturnType<typeof and>;
    const costCheck = await summarizeCostChecks(db, costWhere);
    // The runs behind that count, so the owner can see which they are (BOS-3208: before, the "37 flagged runs" could not be read).
    const flaggedRuns = costCheck.outOfBand > 0 ? await listFlaggedRuns(db, costWhere) : [];
    // Month by month for the last 6 months, in the owner's time zone (the browser sends ?tz=, as the Spend page does; BOS-2369).
    const tz = (req.query as { tz?: string }).tz;
    const months = await projectMonthlyTrend(db, id, { timeZone: validZone(typeof tz === "string" ? tz : undefined), now: t });
    // BOS-3381: how much of this project's run money has a price, for the whole project and for this month, so neither
    // "This month" nor "All time" reads as a complete total when some runs on it have no price. Subscription use isn't
    // money (as projectSpendMicros), so it is left out, or a plan run on an unpriced model would raise a false note.
    const projectRuns = sql`${runsTable.ticketId} in (select ${tickets.id} from ${tickets} where ${tickets.projectId} = ${id}) and not ${servedByKind("subscription", monthStart)}`;
    const coverage = await pricedCoverage(db, projectRuns);
    const monthCoverage = await pricedCoverage(db, and(projectRuns, gte(runsTable.startedAt, monthStart)));
    return { months, costCheck, flaggedRuns, tokens, monthMicros: month, totalMicros: all, pricedCoverage: coverage, monthPricedCoverage: monthCoverage, ticketCostCapMicros: p.cap, monthlyCapMicros: p.monthlyCap, monthStart: monthStart.toISOString(), plan, topTickets: top.map((r) => ({ id: r.id, title: r.title, micros: Number(r.micros), planMicros: Number(r.planMicros) })) };
  });

  // The cost-data repair (BOS-3206), read-only: the dry run's figures and the step-0 checks, so the owner or the CEO can
  // see what the correction would change. ?months=2026-10,2026-11 picks the months (default: the two the ticket covers);
  // the correction itself is applied automatically at first start after the update (runCostRepairOnce), not from this page.
  owner.get("/api/projects/:id/cost-repair", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    // A month must be YYYY-MM with a real month (1-12): 2026-13 would otherwise reach the database as a date error (500),
    // and a list where every entry is invalid must not widen the scan to every month (BOS-3206 review, security).
    const monthsParam = (req.query as { months?: string }).months;
    const asked = monthsParam ? monthsParam.split(",").map((m) => m.trim()).filter((m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m)) : [];
    const months = asked.length ? asked : [...REPAIR_MONTHS];
    // A correction held back by the bounds check says so here, with the figure it saw (BOS-3206 review, infra round 2), so
    // the owner or the CEO can see on the page that it is waiting, not silently skipped.
    const [held] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_HELD));
    const heldOut = (held?.value as { at?: string; novMicros?: number } | undefined) ?? null;
    // BOS-3415: this page hung for minutes on the live database because it re-ran the full dry run on every request. The
    // correction has already run, and its dry-run figures never change again, so they are read from the settings row it
    // wrote (cost_repair_3206_figures) instead; a database that has no stored figures yet still does one dry run here.
    // BOS-4268: the audit/quota scans are never run inside this request. They are computed at server start (off the request
    // path) and read here; when they are not ready yet, audit is null and the panel says so instead of scanning and timing
    // out the browser (which is what the owner saw on live, not once but on every open).
    const [figures, extras] = await Promise.all([repairReadout(db, months), storedReadoutExtras(db)]);
    return { report: figures.report, audit: extras?.audit ?? null, quota: extras?.quota ?? null, figuresAt: figures.figuresAt, held: heldOut ? { at: heldOut.at ?? null, novMicros: heldOut.novMicros ?? null } : null };
  });

  // The owner-only apply route for a held correction (BOS-3206 review, round 5): a held correction cannot be released
  // by code (its figure is still outside the bounds) and there is no on-screen button yet, so a developer checks the
  // figure with the owner and the owner applies it here. The owner, having looked at the figure, records that they
  // accept it; it then applies the correction now (runCostRepairOnce). The reply says whether it applied, so a caller
  // never reports "applied" on a held or failed run; the approval stands and the next start retries.
  owner.post("/api/projects/:id/cost-repair/apply", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [p] = await db.select({ id: projects.id, companyId: projects.companyId, name: projects.name }).from(projects).where(eq(projects.id, id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    const res = await approveHeldCostRepair(db);
    if (!res.approved) return reply.code(409).send({ error: "not_held", message: "There is no held cost correction to apply." });
    await record(db, { companyId: p.companyId, kind: "settings", summary: `Owner chose to apply the held past-cost correction for project ${p.name} anyway (November at $${((res.novMicros ?? 0) / 1e6).toFixed(2)})` });
    // Apply it now rather than waiting for the next start; the approval makes runCostRepairOnce take the held path.
    const applied = await runCostRepairOnce(db, (m) => req.log.info(m));
    return { approved: true, applied: applied.applied, novMicros: res.novMicros, runsChanged: applied.runsChanged, rowsChanged: applied.rowsChanged };
  });

  // The setup wizard (R56): where the owner is in it, and what's still to do for a company.
  owner.get("/api/setup-progress", async () => setup.progress());
  owner.put("/api/setup-progress", async (req) => setup.save(z.object({ dismissed: z.boolean(), left: z.boolean(), step: z.number().int().min(0).max(10), companyId: Uuid.nullable(), work: z.enum(["docs", "code"]) }).partial().parse(req.body)));
  owner.get("/api/companies/:id/setup-checklist", async (req, reply) => (await setup.checklist(IdParam.parse(req.params).id)) ?? reply.code(404).send({ error: "not_found" }));
  // The starter team (BOS-3258): the roles a new company is offered after its purpose, and the one-press hire.
  owner.get("/api/companies/:id/starter-team", async (req, reply) => (await setup.starterTeam(IdParam.parse(req.params).id)) ?? reply.code(404).send({ error: "not_found" }));
  owner.post("/api/companies/:id/starter-team", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const { roleIds } = z.object({ roleIds: z.array(z.string().max(40)).max(20) }).parse(req.body);
    const r = await setup.hireStarterTeam(id, roleIds);
    if ("error" in r) {
      if (r.error === "not_found") return reply.code(404).send({ error: "not_found" });
      if (r.error === "no_purpose") return reply.code(409).send({ error: "no_purpose", message: "Pick the company's purpose first, then the starter team shows here." });
      if (r.error === "nothing_ticked") return reply.code(400).send({ error: "nothing_ticked", message: "Tick at least one role to hire." });
      if (r.error === "unknown_roles") return reply.code(400).send({ error: "unknown_roles", message: `These roles are not part of this purpose's starter team: ${r.unknown?.join(", ")}.` });
      if (r.error === "ceo_mismatch") return reply.code(409).send({ error: "ceo_mismatch", message: r.message });
      return reply.code(409).send({ error: "no_model", message: "Set what pays for the CEO first, so the starter team can run on the same account." });
    }
    return r;
  });

  // BOS-3265: the Recommended setup section of Settings. Listing changes nothing; a row changes only when its Apply is pressed.
  owner.get("/api/companies/:id/recommended-setup", async (req, reply) => (await deps.recommended.list(IdParam.parse(req.params).id)) ?? reply.code(404).send({ error: "not_found" }));
  for (const verb of ["apply", "undo"] as const) {
    owner.post(`/api/companies/:id/recommended-setup/${verb}`, async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const { key } = z.object({ key: z.string().min(1).max(100) }).parse(req.body);
      try {
        await deps.recommended[verb](id, key);
      } catch (err) {
        if (err instanceof RecommendedError) return reply.code(err.status).send({ error: "recommended_setup", message: err.message });
        throw err;
      }
      return deps.recommended.list(id);
    });
  }

  // BOS-3269: "Finish moving in", the one ordered list an import leaves the owner, each step ticked from live facts.
  // Null (404) for a company that wasn't imported after this change, so an older company never grows a new list.
  owner.get("/api/companies/:id/import-checklist", async (req, reply) => (await importChecklist(db, IdParam.parse(req.params).id)) ?? reply.code(404).send({ error: "not_found" }));
  // BOS-3269 review: the owner can hide the list when they've done what they want and left the rest on purpose.
  owner.post("/api/companies/:id/import-checklist/dismiss", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [c] = await db.update(companies).set({ importChecklistDismissedAt: new Date() }).where(and(eq(companies.id, id), isNotNull(companies.importedAt))).returning({ id: companies.id });
    return c ? { ok: true } : reply.code(404).send({ error: "not_found" });
  });
  // BOS-3269 review: a single step the owner chose not to do is skipped, so it stops holding the list open.
  owner.post("/api/companies/:id/import-checklist/skip", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const { step } = z.object({ step: z.enum(["secrets", "funding", "unpause", "network", "tickets"]) }).parse(req.body);
    const [c] = await db.select({ wishes: companies.importWishes, importedAt: companies.importedAt }).from(companies).where(eq(companies.id, id));
    if (!c || !c.importedAt) return reply.code(404).send({ error: "not_found" });
    const w = c.wishes ?? { secrets: [], funding: { agents: [] }, unpause: { agents: [] }, network: [], parkedTickets: [] };
    const skipped = [...new Set([...(w.skipped ?? []), step])];
    await db.update(companies).set({ importWishes: { ...w, skipped } }).where(eq(companies.id, id));
    return { ok: true, skipped };
  });

  // BOS-2814: what keeps this company's agents from starting (a working account, who pays for the CEO, a running workspace).
  owner.get("/api/companies/:id/start-block", async (req, reply) => (await setup.startBlock(IdParam.parse(req.params).id)) ?? reply.code(404).send({ error: "not_found" }));

  // The company-wide secret a check tested, so a pass only counts for the value it really tested (BOS-5087).
  const checkSecretRef = async (companyId: string, envName: string) => {
    const [g] = await db
      .select({ secretId: secretGrants.secretId, version: secrets.version })
      .from(secretGrants)
      .innerJoin(secrets, eq(secrets.id, secretGrants.secretId))
      .where(and(eq(secretGrants.companyId, companyId), eq(secretGrants.envName, envName), isNull(secretGrants.deployTargetId)));
    return g ? { secretId: g.secretId, version: g.version } : null;
  };

  // Is the company's git token good for this repo (R58, R56)? One read of the repo, with its permissions.
  owner.post("/api/projects/:id/check-git-token", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [p] = await db.select().from(projects).where(eq(projects.id, id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    type CheckResult = { ok: boolean; canPush: boolean; defaultBranch?: string; message: string; status: TokenCheckStatus; reason?: GitCheckReason; detail?: string; host?: "github" | "gitea"; repo?: string; retryAt?: string; actionsRefused?: boolean };
    const ref = await checkSecretRef(p.companyId, "GIT_TOKEN");
    const a = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    const kind: "github" | "gitea" | undefined = p.gitHost === "github" || p.gitHost === "gitea" ? p.gitHost : undefined;
    const host = kind === "github" ? "GitHub" : kind === "gitea" ? "Gitea" : "The git site";
    const repo = a ? `${a.owner}/${a.repo}` : undefined;
    let result: CheckResult;
    if (!a || !kind || !p.gitApiBase)
      result = { ok: false, canPush: false, status: "not_tested", reason: "no_host", message: "Not tested yet. Boss Man doesn't recognise the git site at this repo address. Check the address in step 2, then test it again." };
    else {
      const token = (await secretsSvc.resolveCompanyEnv(p.companyId, "check")).GIT_TOKEN;
      const scrub = (s: string | undefined) => (token && token.length >= 4 && s ? s.split(token).join("[removed]") : s);
      if (!token) result = { ok: false, canPush: false, status: "not_tested", reason: "no_token", host: kind, repo, message: "There is no git token saved yet. Add one first, then test it." };
      else if (/[\u0000-\u001f\u007f-\u009f]/.test(token))
        result = { ok: false, canPush: false, status: "refused", reason: "unauthorized", host: kind, repo, message: `${host} didn't accept this token. It may have expired, or part of it may be missing. Make a new one with the steps under "How do I get a token?" above.` };
      else
        try {
          result = await gitHosts.checkAccess({ kind, apiBase: p.gitApiBase, owner: a.owner, repo: a.repo, companyId: p.companyId, projectId: p.id, tokenName: "GIT_TOKEN" }, token);
        } catch (err) {
          // A rate-limit or host fault thrown as GitHostError is not a bad token; a network failure means the site couldn't be reached.
          if (err instanceof GitHostError && err.rateLimited)
            result = { ok: false, canPush: false, status: "not_tested", reason: "rate_limited", host: kind, repo, ...(err.retryAt ? { retryAt: err.retryAt.toISOString() } : {}), message: `${host} is limiting how often Boss Man can ask it things. Wait an hour, then test it again.` };
          else if (err instanceof GitHostError)
            result = { ok: false, canPush: false, status: "not_tested", reason: "host_fault", host: kind, repo, detail: err.message, message: `Not tested yet. ${host} had a problem of its own. Wait a few minutes, then test it again.` };
          else
            result = { ok: false, canPush: false, status: "not_tested", reason: "unreachable", host: kind, repo, detail: (err as Error).message, message: `Not tested yet. Boss Man couldn't reach ${host}. Check the repo address and your internet connection, then test it again.` };
        }
      // BOS-5087 security review: never store or show a token a host error quoted back.
      if (result.detail) result.detail = scrub(result.detail);
    }
    const stored = { status: result.status, message: result.message, ...(result.reason ? { reason: result.reason } : {}), ...(result.detail ? { detail: result.detail } : {}), ...(result.host ? { host: result.host } : {}), ...(result.repo ? { repo: result.repo } : {}), ...(result.retryAt ? { retryAt: result.retryAt } : {}), ...(result.actionsRefused ? { actionsRefused: true } : {}) };
    await setup.recordGitCheck(p.companyId, p.id, stored, ref);
    return result;
  });

  // Does the company's Claude setup-token work (R58)? Only Claude Code can tell, so the runner
  // runs one tiny prompt with it, which uses a little of the subscription allowance.
  owner.post("/api/companies/:id/check-claude", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, id));
    if (!c) return reply.code(404).send({ error: "not_found" });
    const ref = await checkSecretRef(id, "CLAUDE_CODE_OAUTH_TOKEN");
    if (!ref) {
      const result = { ok: false, status: "not_tested" as const, reason: "no_token" as const, message: "There is no Claude setup token saved yet. Add one first, then test it." };
      await setup.recordClaudeCheck(id, { status: result.status, reason: result.reason, message: result.message }, null);
      return result;
    }
    const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, id));
    type ClaudeResult = { ok: boolean; message: string; status: TokenCheckStatus; reason?: ClaudeCheckReason; detail?: string };
    const STOPPED = "The test stopped before Claude answered. Wait a minute, then test it again.";
    const RUNNER_OLD = "Your agents' workspace needs an update before it can run this test. Update the runner in Settings → Server and runner → Updates, then test it again.";
    let result: ClaudeResult;
    if (!runner || !runners.isConnected(runner.id)) result = { ok: false, status: "not_tested", reason: "runner_offline", message: "The test runs in your agents' workspace, which isn't connected. Once it is connected, test it again." };
    else
      try {
        const data = await runners.request<{ ok: boolean; message: string; status?: TokenCheckStatus; reason?: ClaudeCheckReason; detail?: string }>(runner.id, (requestId) => ({ type: "credential.check", requestId }), 2 * 60_000);
        // An older runner sends no status: treat only ok as a pass and anything else as not tested needing a runner update, never as a refused token.
        if (!data.status) result = data.ok ? { ok: true, status: "passed", message: "Claude answered, so your token works." } : { ok: false, status: "not_tested", reason: "runner_old", message: RUNNER_OLD, ...(data.message ? { detail: data.message } : {}) };
        else result = { ok: data.ok, status: data.status, ...(data.reason ? { reason: data.reason } : {}), message: data.ok ? "Claude answered, so your token works." : data.message, ...(data.detail ? { detail: data.detail } : {}) };
      } catch (err) {
        if (err instanceof RunnerGone) result = { ok: false, status: "not_tested", reason: "restarted", message: "Your agents' workspace restarted during the test. Wait a minute, then test it again." };
        else if (err instanceof RunnerTimeout) result = { ok: false, status: "not_tested", reason: "timeout", message: "Claude didn't answer in time. Make sure the computer running Boss Man can reach the internet, then test it again." };
        else if (/too old/i.test((err as Error).message)) result = { ok: false, status: "not_tested", reason: "runner_old", message: RUNNER_OLD };
        else result = { ok: false, status: "not_tested", reason: "other", message: STOPPED, detail: (err as Error).message };
      }
    await setup.recordClaudeCheck(id, { status: result.status, message: result.message, ...(result.reason ? { reason: result.reason } : {}), ...(result.detail ? { detail: result.detail } : {}) }, ref);
    return result;
  });

  // Merge check presets (R57): the runner proposes checks from the repo, alongside the standard ones.
  owner.post("/api/projects/:id/check-presets", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [p] = await db.select().from(projects).where(eq(projects.id, id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    const base = { standard: STANDARD_CHECKS, none: NO_CHECK };
    if (!p.repoUrl) return { ...base, detected: [], tools: null, error: "Set the project's git repo first." };
    const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, p.companyId));
    if (!runner || !runners.isConnected(runner.id)) return { ...base, detected: [], tools: null, error: "The company's runner isn't connected, so it can't look at the repo." };
    try {
      const r = await runners.request<DetectResult>(runner.id, (requestId) => ({ type: "workspace.detect", requestId, projectId: p.id, repoUrl: p.repoUrl!, baseRef: p.defaultBranch }), 2 * 60_000);
      return { ...base, detected: r.checks, tools: r.tools, error: null };
    } catch (err) {
      return { ...base, detected: [], tools: null, error: `The runner couldn't read the repo: ${(err as Error).message}` };
    }
  });

  owner.put("/api/projects/:id/columns", async (req) => {
    const { id } = IdParam.parse(req.params);
    return work.setColumns(id, z.array(Column).parse(req.body));
  });

  // The project brief: a wiki page the CEO writes from the code. One open brief ticket at a time.
  const briefStatus = async (projectId: string) => {
    const [p] = await db.select().from(projects).where(eq(projects.id, projectId));
    if (!p) return null;
    const b = await findBrief(db, p.companyId, p.id);
    return { p, exists: !!b, status: { slug: briefSlug(p.id), exists: !!b, commit: b?.commit ?? null, branch: b?.branch ?? null, updatedAt: b?.updatedAt ?? null, ticketId: (await openBriefTicket(db, p.id))?.id ?? null, autoNote: b ? null : await autoBriefNote(db, p.id) } };
  };
  owner.get("/api/projects/:id/brief", async (req, reply) => (await briefStatus(IdParam.parse(req.params).id))?.status ?? reply.code(404).send({ error: "not_found" }));
  owner.post("/api/projects/:id/brief", async (req, reply) => {
    const b = await briefStatus(IdParam.parse(req.params).id);
    if (!b) return reply.code(404).send({ error: "not_found" });
    const open = await openBriefTicket(db, b.p.id);
    if (open) return open;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, b.p.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (!ceo) throw new WorkError(400, "This company has no CEO to write the brief. Add one first.");
    const ticket = await work.createTicket(b.p.id, { title: b.exists ? BRIEF_TITLES[1]! : BRIEF_TITLES[0]!, body: briefTicketBody(b.p, b.exists), assigneeAgentId: ceo.id, noCode: true, createdBySystem: true });
    return reply.code(201).send(ticket);
  });
}
