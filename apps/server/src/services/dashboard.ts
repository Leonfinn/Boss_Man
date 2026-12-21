// The dashboard (R74): what a company's agents are doing, the headline numbers, the last
// 14 days of runs and tickets, and what happened recently. One read, for the home screen.
import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, costEvents, decisions, fundingSources, notifications, reviewRequests, runners as runnersTable, runs, ticketDependencies, tickets, wakes } from "../db/schema.js";
import { liveRuns, runOriginQuery } from "./runs.js";
import { pricedCoverage } from "./cost-check.js";
import { servedByKind } from "./served-account.js";
import { cantMoveSql, isWorkingRun, waitsOnCheckFor } from "./agent-wip.js";
import { currentAgents } from "./agents.js";
import { passedReviewTickets } from "./review-kinds.js";
import { heldTicketIds } from "./review-holds.js";
import { derivedSignoff } from "./signoff.js";
import { hiddenWhileRechecked } from "./card-validity.js";
import { blockedSplit, parkedByDateSql, watchCounts } from "./go-live-note.js";
import type { LimitInForce } from "./deploy-wait-hold.js";

export const DAYS = 14;

/** How a run ended, for the charts: it finished its turn, it failed, or something else (stopped, interrupted). */
export function runResult(outcome: string | null): "succeeded" | "failed" | "other" {
  if (outcome === "end_turn") return "succeeded";
  if (outcome?.startsWith("error")) return "failed";
  return "other";
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The "Right now" strip's server-side lines (BOS-1507). A line that couldn't be read is null, and the screen says "not known". */
export type DashboardHealth = {
  runner: { registered: boolean; connected: boolean; lastSeenAt: string | null } | null;
  /** Agents whose wakes a subscription usage limit holds: how many, which accounts, the earliest reset. */
  usage: { agents: number; accounts: string[]; firstResetAt: string | null } | null;
  /** A server update waiting for a quiet machine, or null when none is. `undefined` from an older server never happens here. */
  update: { waiting: boolean; phase: string | null; deadline: string | null } | null;
  /** BOS-1634: agents at once across all companies, as saved and in force, with why when lower (scheduler.limitsInForce). */
  runLimit?: LimitInForce | null;
};

export function dashboardService(
  db: Db,
  deps: {
    now?: () => Date;
    decisions?: { queueTally: (opts: { companyId: string }) => Promise<{ open: number; waiting: number }> };
    /** Whether a runner is connected right now (the runner hub). */
    runnerConnected?: (runnerId: string) => boolean;
    /** The server update waiting for a quiet machine (BOS-420), if any. */
    updateWait?: () => Promise<{ on: boolean; phase?: string; deadline?: string }>;
    /** BOS-1634: the all-companies run limit as saved and in force (scheduler.limitsInForce). */
    runLimit?: () => Promise<LimitInForce>;
  } = {},
) {
  const now = deps.now ?? (() => new Date());
  /** Each line is read on its own, so one failure greys one line and nothing else. */
  const attempt = async <T>(read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch {
      return null;
    }
  };
  const readHealth = async (companyId: string): Promise<DashboardHealth> => {
    const runner = await attempt(async () => {
      const [r] = await db.select({ id: runnersTable.id, lastSeenAt: runnersTable.lastSeenAt }).from(runnersTable).where(eq(runnersTable.companyId, companyId));
      if (!r) return { registered: false, connected: false, lastSeenAt: null };
      return { registered: true, connected: deps.runnerConnected?.(r.id) ?? false, lastSeenAt: r.lastSeenAt ? r.lastSeenAt.toISOString() : null };
    });
    const usage = await attempt(async () => {
      const held = await db
        .select({ agentId: wakes.agentId, until: wakes.notBefore, account: fundingSources.name })
        .from(wakes)
        .innerJoin(agents, eq(agents.id, wakes.agentId))
        .leftJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId))
        .where(and(eq(wakes.companyId, companyId), eq(wakes.status, "deferred"), sql`${wakes.statusReason} like 'subscription %'`));
      const times = held.map((h) => h.until?.getTime()).filter((n): n is number => typeof n === "number" && n > now().getTime());
      return {
        agents: new Set(held.map((h) => h.agentId)).size,
        accounts: [...new Set(held.map((h) => h.account).filter((n): n is string => !!n))],
        firstResetAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
      };
    });
    const update = deps.updateWait
      ? await attempt(async () => {
          const w = await deps.updateWait!();
          return { waiting: w.on, phase: w.phase ?? null, deadline: w.deadline ?? null };
        })
      : null;
    const runLimit = deps.runLimit ? await attempt(deps.runLimit) : null;
    return { runner, usage, update, runLimit };
  };
  /**
   * Each agent's latest run, and why it started (BOS-407). The latest run is picked first, on the
   * runs table alone, and the origin subqueries run only on those rows: doing it the other way
   * round computed a nudge lookup for every run the company ever had, then threw them all away.
   * One `limit 1` per agent on runs_agent_started (BOS-672): DISTINCT ON read and sorted every run
   * of every agent (38 ms at 20k runs) to keep one row each. "nulls last" must match the index's
   * order or Postgres sorts the agent's runs instead of reading one (started_at is never null).
   */
  const latestRunPerAgent = (agentIds: string[]) => {
    const latest = db.select().from(runs).where(eq(runs.agentId, agents.id)).orderBy(sql`${runs.startedAt} desc nulls last`).limit(1).as("latest");
    return db
      .select({ agentId: latest.agentId, id: latest.id, ticketId: latest.ticketId, ticket: tickets.title, purpose: latest.purpose, startedAt: latest.startedAt, endedAt: latest.endedAt, outcome: latest.outcome, ...runOriginQuery("latest") })
      .from(agents)
      .innerJoinLateral(latest, sql`true`)
      .leftJoin(tickets, eq(tickets.id, latest.ticketId))
      .where(inArray(agents.id, agentIds));
  };
  return {
    async get(companyId: string) {
      const t = now();
      const since = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - (DAYS - 1)));
      const monthStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));

      const team = await db
        .select({
          id: agents.id,
          name: agents.name,
          role: agents.role,
          paused: agents.paused,
          duty: agents.duty,
          fundingKind: fundingSources.kind,
          // BOS-3652: the agent's current setup is what the Dashboard's cards show, never the last run's model.
          model: agents.model,
          agentKind: agents.agentKind,
          provider: fundingSources.provider,
          funding: fundingSources.name,
        })
        .from(agents)
        .leftJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId))
        // BOS-4055: retired agents stay on the Agents page only (R62), so they never appear as "Paused" here. Retirement
        // sets `paused` too, so filtering on `paused` alone would show them; the shared currentAgents() rule is the filter.
        .where(and(eq(agents.companyId, companyId), currentAgents()));
      // Each agent's latest run: the one going now, or the last one that ended.
      const latest = team.length ? await latestRunPerAgent(team.map((a) => a.id)) : [];
      const byAgent = new Map(latest.map((r) => [r.agentId, r]));
      const rank = { ceo: 0, manager: 1, worker: 2 } as const;
      const agentCards = team
        .map((a) => {
          const r = byAgent.get(a.id);
          return {
            id: a.id,
            name: a.name,
            role: a.role,
            paused: a.paused,
            duty: a.duty,
            // BOS-3652: null when the agent has no model set, so the card shows no line rather than an empty pill.
            model: a.model ?? null,
            agentKind: a.agentKind,
            provider: a.provider ?? null,
            funding: a.funding ?? null,
            run: r ? { id: r.id, ticketId: r.ticketId, ticket: r.ticket, purpose: r.purpose, origin: r.origin, originFrom: r.originFrom, originNote: r.originNote, wakeNote: r.wakeNote, runTicketId: r.runTicketId, startedAt: r.startedAt, endedAt: r.endedAt, result: r.endedAt ? runResult(r.outcome) : ("running" as const) } : null,
          };
        })
        .sort((x, y) => Number(!!y.run && !y.run.endedAt) - Number(!!x.run && !x.run.endedAt) || rank[x.role] - rank[y.role] || x.name.localeCompare(y.name));

      const states = await db
        .select({ state: tickets.systemState, n: sql<number>`count(*)::int` })
        .from(tickets)
        .where(eq(tickets.companyId, companyId))
        .groupBy(tickets.systemState);
      const count = (s: string) => states.find((x) => x.state === s)?.n ?? 0;
      const blockedCounts = await blockedSplit(db, companyId);
      const lane = await watchCounts(db, companyId);
      // BOS-1909: "Tasks in progress" is the counted work only (the WIP rule); the three groups that move by themselves are counted apart.
      const [groups] = await db
        .select({
          // BOS-2879: recurring tickets never count; one whose own quick check is queued or running counts as being checked.
          counted: sql<number>`(count(*) filter (where ${tickets.systemState} = 'in_progress' and not ${tickets.recurring} and not ${cantMoveSql} and not ${waitsOnCheckFor(tickets)}))::int`,
          nextUp: sql<number>`(count(*) filter (where ${tickets.systemState} = 'ready' and ${tickets.nextUpAt} is not null))::int`,
          beingChecked: sql<number>`(count(*) filter (where (${tickets.systemState} = 'review' and ${tickets.checkHoldAt} is not null) or (${tickets.systemState} = 'in_progress' and not ${tickets.recurring} and not ${cantMoveSql} and ${waitsOnCheckFor(tickets)})))::int`,
        })
        .from(tickets)
        .where(eq(tickets.companyId, companyId));
      // Of the tickets in review, those every reviewer has approved: only the merge (or the owner's sign-off) is left (BOS-667).
      const inReviewIds = count("review") ? (await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "review")))).map((r) => r.id) : [];
      const approved = (await passedReviewTickets(db, inReviewIds)).size;
      const [waiting] = deps.decisions
        ? []
        : await db
            .select({ n: sql<number>`count(*)::int` })
            .from(decisions)
            .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), eq(decisions.tier, "owner")));
      // "Need your answer" is the Decisions menu's own figure (BOS-969): the cards the owner can act
      // on now, from the same function that count comes from, so the home screen can't disagree with it.
      // Without that function (a test of this screen alone), the plain open owner-tier count stands in.
      const decisionsWaiting = deps.decisions ? (await deps.decisions.queueTally({ companyId })).open : (waiting?.n ?? 0);

      // Money is what API credit and pay-as-you-go cost. Subscription use isn't money spent, so
      // it's counted in tokens instead (R67), even though its cost events carry a list price.
      const [spent] = await db
        .select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
        .from(costEvents)
        .innerJoin(fundingSources, eq(fundingSources.id, costEvents.fundingSourceId))
        .where(and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, monthStart), ne(fundingSources.kind, "subscription")));
      // A run was on the subscription if the account that served it is one (served-account.ts, BOS-3390): its own
      // account, else the one its costs were booked to; never its agent's setting, which after a move to another account
      // says nothing about the runs before it. Only this month's runs are counted, so only cost events from then on can
      // name one (BOS-672: the unbounded lookup read every cost event ever). The day of slack covers a runner clock
      // behind the server's.
      const costsFrom = new Date(monthStart.getTime() - 86_400_000);
      const onSubscription = servedByKind("subscription", costsFrom);
      const [tokens] = await db
        .select({
          input: sql<string>`coalesce(sum(${runs.inputTokens}), 0)`,
          output: sql<string>`coalesce(sum(${runs.outputTokens}), 0)`,
          cacheRead: sql<string>`coalesce(sum(${runs.cachedReadTokens}), 0)`,
          cacheWrite: sql<string>`coalesce(sum(${runs.cachedWriteTokens}), 0)`,
          runs: sql<number>`count(*)::int`,
          unrecorded: sql<number>`count(*) filter (where ${runs.inputTokens} is null and ${runs.endedAt} is not null)::int`,
        })
        .from(runs)
        .where(and(eq(runs.companyId, companyId), gte(runs.startedAt, monthStart), onSubscription));
      const live = await liveRuns(db, companyId);

      // The last 14 days, one entry per day, oldest first.
      const days = Array.from({ length: DAYS }, (_, i) => day(new Date(since.getTime() + i * 86_400_000)));
      // Counted by UTC day in the database (BOS-672): reading every row and filtering it once per day
      // was O(rows x days) in JS, the dateIn freeze pattern (BOS-643). Same day key as day() above.
      const utcDay = (c: typeof runs.endedAt | typeof tickets.createdAt) => sql<string>`to_char(${c} at time zone 'UTC', 'YYYY-MM-DD')`;
      const ended = await db
        .select({ day: utcDay(runs.endedAt), outcome: runs.outcome, n: sql<number>`count(*)::int` })
        .from(runs)
        .where(and(eq(runs.companyId, companyId), gte(runs.endedAt, since)))
        .groupBy(sql`1`, runs.outcome);
      const made = await db
        .select({ day: utcDay(tickets.createdAt), state: tickets.systemState, n: sql<number>`count(*)::int` })
        .from(tickets)
        .where(and(eq(tickets.companyId, companyId), gte(tickets.createdAt, since)))
        .groupBy(sql`1`, tickets.systemState);
      const runTally = new Map(days.map((d) => [d, { succeeded: 0, failed: 0, other: 0 }]));
      for (const r of ended) {
        const tally = runTally.get(r.day);
        if (tally) tally[runResult(r.outcome)] += r.n;
      }
      const ticketTally = new Map(days.map((d) => [d, {} as Record<string, number>]));
      for (const x of made) {
        const tally = ticketTally.get(x.day);
        if (tally) tally[x.state] = (tally[x.state] ?? 0) + x.n;
      }
      const runsByDay = days.map((d) => ({ day: d, ...runTally.get(d)! }));
      const ticketsByDay = days.map((d) => ({ day: d, ...ticketTally.get(d)! }));

      // BOS-3162: a repeating job parked until its date carries that date (the same rule as the Board's "Parked until" lane), so the list does not tag it Blocked.
      const recentRows = await db
        .select({ id: tickets.id, title: tickets.title, state: tickets.systemState, outcome: tickets.outcome, assignee: agents.name, lastActivityAt: tickets.lastActivityAt, parked: parkedByDateSql, blockedUntil: tickets.blockedUntil, checkHoldAt: tickets.checkHoldAt, pullRequestUrl: tickets.pullRequestUrl })
        .from(tickets)
        .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
        .where(eq(tickets.companyId, companyId))
        .orderBy(desc(tickets.lastActivityAt))
        .limit(10);
      // BOS-3711: the Dashboard's recent list uses the same stage words as the Board and the ticket page, so it carries
      // each recent ticket's review sub-stage (being checked, approved and merging, passed and held) and whether its next
      // step is the owner's. The rules match the Board's lane signals in work.ts.
      const recentIds = recentRows.map((r) => r.id);
      const reviewIds = recentRows.filter((r) => r.state === "review").map((r) => r.id);
      const passed = await passedReviewTickets(db, reviewIds);
      const holds = await heldTicketIds(db, reviewIds);
      const cardDeps = recentIds.length
        ? await db
            .select({ blockedTicketId: ticketDependencies.blockedTicketId, blockerDecisionId: ticketDependencies.blockerDecisionId })
            .from(ticketDependencies)
            .where(and(inArray(ticketDependencies.blockedTicketId, recentIds), isNotNull(ticketDependencies.blockerDecisionId)))
        : [];
      const cardIds = [...new Set(cardDeps.map((d) => d.blockerDecisionId!))];
      const openOwnerCards = cardIds.length
        ? await db
            .select({ id: decisions.id, question: decisions.question, staleAt: decisions.staleAt, recheckStage: decisions.recheckStage, context: decisions.context, raisedByAgentId: decisions.raisedByAgentId })
            .from(decisions)
            .where(and(inArray(decisions.id, cardIds), eq(decisions.status, "open"), eq(decisions.tier, "owner")))
        : [];
      const hiddenCards = await hiddenWhileRechecked(db, openOwnerCards);
      const visibleCardIds = new Set(openOwnerCards.filter((c) => !hiddenCards.has(c.id)).map((c) => c.id));
      const cardWaiting = new Set(cardDeps.filter((d) => d.blockerDecisionId && visibleCardIds.has(d.blockerDecisionId)).map((d) => d.blockedTicketId));
      const reviewRequestsRows = reviewIds.length
        ? await db.select({ ticketId: reviewRequests.ticketId, status: reviewRequests.status, reviewerAgentId: reviewRequests.reviewerAgentId }).from(reviewRequests).where(inArray(reviewRequests.ticketId, reviewIds))
        : [];
      const pendingAny = new Set(reviewRequestsRows.filter((r) => r.status === "pending" || r.status === "approved").map((r) => r.ticketId));
      const unreviewed = new Set(reviewRequestsRows.filter((r) => r.status === "pending" && !r.reviewerAgentId).map((r) => r.ticketId));
      const reviewTicketRows = reviewIds.length ? await db.select().from(tickets).where(inArray(tickets.id, reviewIds)) : [];
      const signoffWaiting = new Set<string>();
      for (const rt of reviewTicketRows) {
        const d = await derivedSignoff(db, rt);
        if (d.state === "waiting") signoffWaiting.add(rt.id);
      }
      const withPr = new Set(recentRows.filter((r) => r.pullRequestUrl).map((r) => r.id));
      for (const r of recentRows) {
        if (r.state !== "review") continue;
        if (!r.checkHoldAt && !pendingAny.has(r.id) && !withPr.has(r.id) && !signoffWaiting.has(r.id) && !cardWaiting.has(r.id)) unreviewed.add(r.id);
      }
      const recentTickets = recentRows.map(({ parked, blockedUntil, checkHoldAt, pullRequestUrl, ...t }) => {
        const waitingOnOwner = t.state !== "done" && (cardWaiting.has(t.id) || (t.state === "review" && (signoffWaiting.has(t.id) || unreviewed.has(t.id))));
        const reviewStage = t.state !== "review" || waitingOnOwner ? null : checkHoldAt ? ("checking" as const) : holds.has(t.id) ? ("held" as const) : passed.has(t.id) || !!pullRequestUrl ? ("merging" as const) : ("awaiting_review" as const);
        return {
          ...t,
          ...(parked && blockedUntil ? { parkedUntil: blockedUntil.toISOString() } : {}),
          ...(waitingOnOwner ? { waitingOnOwner: true } : {}),
          ...(reviewStage ? { reviewStage } : {}),
        };
      });
      const recentActivity = await db
        .select({ id: notifications.id, title: notifications.title, body: notifications.body, link: notifications.link, level: notifications.level, agent: agents.name, createdAt: notifications.createdAt })
        .from(notifications)
        .leftJoin(agents, eq(agents.id, notifications.agentId))
        .where(eq(notifications.companyId, companyId))
        .orderBy(desc(notifications.createdAt))
        .limit(10);

      return {
        agents: agentCards,
        stats: {
          agents: team.length,
          running: new Set(live.filter(isWorkingRun).map((r) => r.agentId)).size,
          paused: team.filter((a) => a.paused).length,
          inProgress: count("in_progress"),
          inProgressCounted: groups?.counted ?? 0,
          nextUp: groups?.nextUp ?? 0,
          beingChecked: groups?.beingChecked ?? 0,
          // BOS-2934: the lane in two counts, each watch once: merged and waiting for go-live, and live with its check running.
          watching: lane.watching,
          waitingGoLive: lane.goLive,
          inReview: count("review"),
          // inReview split in two, so the owner sees whether reviewers or the merge line hold work up.
          awaitingReview: count("review") - approved,
          approvedToMerge: approved,
          open: states.reduce((n, s) => n + (s.state === "done" ? 0 : s.n), 0),
          // BOS-1636: only real blocks; merged work waiting for its live check is counted apart.
          blocked: blockedCounts.blocked,
          waitingLiveCheck: blockedCounts.liveCheck,
          // BOS-3106: recurring jobs parked until a date; not counted in blocked.
          ...(blockedCounts.parked ? { parkedUntil: blockedCounts.parked } : {}),
          // BOS-2467: how long the longest real block has lasted, and which ticket it is.
          oldestBlocked: blockedCounts.oldest ? { at: blockedCounts.oldest.at.toISOString(), ticketId: blockedCounts.oldest.ticketId, ref: blockedCounts.oldest.ref } : null,
          decisionsWaiting,
          monthCostMicros: Number(spent?.micros ?? 0),
          // BOS-3381: how much of this month's run money has a price, so the "Spent" stat never reads as a complete total.
          // The same runs the money total counts: subscription use isn't money (R67), so it is left out here too, or a
          // plan run on an unpriced model would raise a false "no price" note beside a correct API total (BOS-3381 review).
          monthCostCoverage: await pricedCoverage(db, and(eq(runs.companyId, companyId), gte(runs.startedAt, monthStart), sql`not ${onSubscription}`)),
          monthSubscriptionTokens: { input: Number(tokens?.input ?? 0), output: Number(tokens?.output ?? 0), cacheRead: Number(tokens?.cacheRead ?? 0), cacheWrite: Number(tokens?.cacheWrite ?? 0) },
          // Subscription runs this month, and how many ended before tokens were recorded.
          monthSubscriptionRuns: tokens?.runs ?? 0,
          monthSubscriptionUnrecorded: tokens?.unrecorded ?? 0,
        },
        runsByDay,
        ticketsByDay,
        recentTickets,
        recentActivity,
        health: await readHealth(companyId),
      };
    },
  };
}
