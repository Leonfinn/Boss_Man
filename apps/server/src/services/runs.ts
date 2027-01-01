// Steering and stopping agents (R37). The owner, or a CEO for its own company, can send a
// message into a running agent's session or stop it. A message for a run that has already
// ended wakes the agent again on the same ticket with the message instead.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, agents, companies, costEvents, fundingSources, runnerEvents, runners, runs, tickets, wakes } from "../db/schema.js";
import { record } from "./activity.js";
import { servedAccounts } from "./served-account.js";
import { coverageFromRows, isLookingUp, isUnpricedCheck, pendingPrices, pricedCoverage } from "./cost-check.js";
import type { runnersService } from "./runners.js";

/** BOS-2780 / BOS-4583: stop reason when ending an idle run on a finished ticket so the agent's Ready ticket can start. */
export const IDLE_FINISHED_TICKET_STOP = "its ticket is in review or done and the agent has a Ready ticket waiting";

/**
 * How a run says what it was doing when it has no ticket (BOS-118): the reason it started,
 * the sender and words of the nudge that started it, and the ticket it was about without
 * being on it. A nudge's sender and why come through the wake the nudge delivered: a run's
 * wake is the one whose runId is the run.
 */
export function runOriginQuery(alias: string) {
  const table = sql.identifier(alias);
  return {
    origin: sql<string | null>`${table}."origin"`,
    originFrom: sql<string | null>`(select a."name" from "agents" a where a."id" = (select n."from_agent_id" from "nudges" n where n."wake_id" = (select w."id" from "wakes" w where w."run_id" = ${table}."id" limit 1) order by n."created_at" desc limit 1))`,
    originNote: sql<string | null>`(select n."why" from "nudges" n where n."wake_id" = (select w."id" from "wakes" w where w."run_id" = ${table}."id" limit 1) order by n."created_at" desc limit 1)`,
    // A review wake carries its tickets in the note; the card names them from here.
    wakeNote: sql<string | null>`(select w."note" from "wakes" w where w."run_id" = ${table}."id" limit 1)`,
    runTicketId: sql<string | null>`${table}."run_ticket_id"`,
    /** The account the run was paid from (BOS-1943): the one the scheduler picked at launch, else the agent's own. */
    account: sql<string | null>`coalesce((select f."name" from "funding_sources" f where f."id" = ${table}."funding_source_id"), (select f."name" from "funding_sources" f join "agents" ag on ag."funding_source_id" = f."id" where ag."id" = ${table}."agent_id"))`,
    /** The ticket's reference (HOL-12), for the "Working on" headline (BOS-254). */
    runTicketRef: sql<string | null>`(select case when t."number" is null then null else coalesce(nullif(c."ticket_prefix", ''), 'T') || '-' || t."number"::text end from "tickets" t left join "companies" c on c."id" = t."company_id" where t."id" = ${table}."ticket_id")`,
  };
}

/**
 * Every run going now in a company: the one source for "who is working", read by the Dashboard's
 * count and the board's cards, strip and count so the two cannot drift (BOS-155).
 */
export async function liveRuns(db: Db, companyId: string) {
  return db
    .select({ id: runs.id, agentId: runs.agentId, agent: agents.name, ticketId: runs.ticketId, ticket: tickets.title, purpose: runs.purpose, startedAt: runs.startedAt, ...runOriginQuery("runs") })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(tickets, eq(tickets.id, runs.ticketId))
    .where(and(eq(runs.companyId, companyId), isNull(runs.endedAt)))
    .orderBy(asc(runs.startedAt));
}

/** The Runs page's result filter. The same split as its Failed / Interrupted / Finished tags (Runs.tsx outcomeTag). */
export type RunResult = "finished" | "failed" | "interrupted";

export function resultWhere(result: RunResult) {
  const failed = sql`${runs.outcome} like 'error%'`;
  if (result === "failed") return failed;
  if (result === "interrupted") return eq(runs.outcome, "interrupted");
  // Finished is every other end (the tag's fallback), so a null outcome counts as finished too.
  return sql`not (coalesce(${runs.outcome}, '') like 'error%' or coalesce(${runs.outcome}, '') in ('interrupted', 'cancelled') or coalesce(${runs.outcome}, '') like 'stopped%' or coalesce(${runs.outcome}, '') like 'lost%')`;
}

/**
 * Whether a stored event's json runId names this run (BOS-3313). The same uuid written another way is still this
 * run: upper case, trimmed, braces, or hex only. A different id is not, even one whose hex ends in this one's hex,
 * so the whole of the id must be this run after normalising, never just its tail.
 */
export function costRunIdMatches(stored: string, runId: string): boolean {
  const text = stored.trim().toLowerCase();
  return text.replace(/[{}-]/g, "") === runId.toLowerCase().replace(/-/g, "");
}

export class RunError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type WakeHook = (input: { agentId: string; reason: string; note: string; ticketId?: string | null; priority?: number; causedByRunId?: string | null }) => Promise<unknown>;

/** How long a cancel may go unconfirmed by the runner before Boss Man ends the run itself. */
export const CANCEL_GUARD_MS = 60_000;

export function runsService(db: Db, deps: { runners: ReturnType<typeof runnersService>; now?: () => Date; log?: (msg: string) => void }) {
  let wake: WakeHook | null = null;
  const now = deps.now ?? (() => new Date());

  /** A queued or deferred wake of this company that has not started; else 404 (another company's wake looks missing). */
  async function waitingWake(companyId: string, wakeId: string) {
    const [w] = await db
      .select({ id: wakes.id, agentId: wakes.agentId, ticketId: wakes.ticketId, reason: wakes.reason })
      .from(wakes)
      .where(and(eq(wakes.id, wakeId), eq(wakes.companyId, companyId), inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId)));
    if (!w) throw new RunError(404, "That agent is not waiting to start any more.");
    return w;
  }

  async function load(runId: string, companyId?: string) {
    const [r] = await db.select().from(runs).where(eq(runs.id, runId));
    if (!r || (companyId && r.companyId !== companyId)) throw new RunError(404, "No such run.");
    const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, r.companyId));
    return { run: r, runnerId: runner?.id ?? null };
  }

  return {
    setWakeHook(hook: WakeHook) {
      wake = hook;
    },

    /**
     * Agents woken but not started yet (BOS-2320): the company's queued and deferred wakes in launch
     * order (priority, then age). The note is left out on purpose: it can hold a decision's answer.
     */
    async waiting(companyId: string) {
      return db
        .select({
          id: wakes.id,
          agentId: wakes.agentId,
          agent: agents.name,
          ticketId: wakes.ticketId,
          ticket: tickets.title,
          ticketRef: sql<string | null>`case when ${tickets.number} is null then null else coalesce(nullif((select ${companies.ticketPrefix} from ${companies} where ${companies.id} = ${wakes.companyId}), ''), 'T') || '-' || ${tickets.number}::text end`,
          reason: wakes.reason,
          status: wakes.status,
          statusReason: wakes.statusReason,
          notBefore: wakes.notBefore,
          createdAt: wakes.createdAt,
        })
        .from(wakes)
        .leftJoin(agents, eq(agents.id, wakes.agentId))
        .leftJoin(tickets, eq(tickets.id, wakes.ticketId))
        .where(and(eq(wakes.companyId, companyId), inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId)))
        .orderBy(desc(wakes.priority), asc(wakes.createdAt));
    },

    /**
     * Start a waiting wake now (BOS-2328): clears its not-before time and deferral so the scheduler's next
     * pass considers it. It changes no limit: the scheduler still applies run slots and company limits and
     * may defer it again with its reason. The owner's reason goes to the activity log.
     */
    async startWaiting(companyId: string, wakeId: string, reason?: string) {
      const w = await waitingWake(companyId, wakeId);
      await db.update(wakes).set({ status: "queued", statusReason: null, notBefore: null }).where(eq(wakes.id, w.id));
      await record(db, { companyId, kind: "wake_start_now", agentId: null, ticketId: w.ticketId, summary: `The owner started a waiting wake now${reason ? `: ${reason}` : ""}`, detail: { actor: "owner", wakeId: w.id, wakeAgentId: w.agentId, wakeReason: w.reason, why: reason ?? null } });
      return { id: w.id };
    },

    /** Remove a waiting wake that is no longer wanted (BOS-2328), with the owner's reason in the activity log. */
    async cancelWaiting(companyId: string, wakeId: string, reason?: string) {
      const w = await waitingWake(companyId, wakeId);
      await db.delete(wakes).where(eq(wakes.id, w.id));
      await record(db, { companyId, kind: "wake_cancelled", agentId: null, ticketId: w.ticketId, summary: `The owner cancelled a waiting wake${reason ? `: ${reason}` : ""}`, detail: { actor: "owner", wakeId: w.id, wakeAgentId: w.agentId, wakeReason: w.reason, why: reason ?? null } });
      return { id: w.id };
    },

    /** Where a waiting wake stands now, for the row after "Start now": still waiting, with why, or started. */
    async wakeState(companyId: string, wakeId: string) {
      const [w] = await db.select({ status: wakes.status, statusReason: wakes.statusReason, runId: wakes.runId }).from(wakes).where(and(eq(wakes.id, wakeId), eq(wakes.companyId, companyId)));
      return w ?? null;
    },

    /** Runs that have finished, newest first, with what they cost. */
    /** Why runs that ended in the last `days` days started: per wake reason, runs and cost, largest first (BOS-2437). */
    async reasonSummary(companyId?: string, days = 7, now = new Date()) {
      const since = new Date(now.getTime() - days * 86_400_000);
      const where = and(isNotNull(runs.endedAt), gt(runs.endedAt, since), companyId ? eq(runs.companyId, companyId) : undefined);
      const counts = await db
        .select({ reason: wakes.reason, runs: sql<number>`count(distinct ${runs.id})::int` })
        .from(runs)
        .leftJoin(wakes, eq(wakes.runId, runs.id))
        .where(where)
        .groupBy(wakes.reason);
      const costs = await db
        .select({ reason: wakes.reason, micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
        .from(runs)
        .leftJoin(wakes, eq(wakes.runId, runs.id))
        .innerJoin(costEvents, eq(costEvents.runId, runs.id))
        .where(where)
        .groupBy(wakes.reason);
      const costOf = new Map(costs.map((c) => [c.reason, Number(c.micros)]));
      // BOS-3381: how much of each reason's money has a price, so the cost column never reads as a complete total.
      const checkRows = await db
        .select({ reason: wakes.reason, check: runs.costCheck, model: runs.model, provider: fundingSources.provider, n: sql<number>`count(*)::int`, tokens: sql<string>`coalesce(sum(coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0)), 0)` })
        .from(runs)
        .leftJoin(wakes, eq(wakes.runId, runs.id))
        .leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
        .where(where)
        .groupBy(wakes.reason, runs.costCheck, runs.model, fundingSources.provider);
      const total = counts.reduce((n, r) => n + r.runs, 0);
      const pending = await pendingPrices(db); // BOS-3485
      return counts
        .map((r) => ({ reason: r.reason, runs: r.runs, costMicros: costOf.get(r.reason) ?? 0, share: total ? r.runs / total : 0, coverage: coverageFromRows(checkRows.filter((x) => x.reason === r.reason), pending) }))
        .sort((a, b) => b.runs - a.runs || b.costMicros - a.costMicros);
    },

    async recent(limit = 50, companyId?: string, filter: { agentId?: string; result?: RunResult; before?: Date; q?: string; reason?: string } = {}) {
      // "BOS-2250" (any case) finds the runs on that ticket by its ref; other text matches the ticket title.
      const text = filter.q?.trim();
      const ref = text ? /^([a-z][a-z0-9]*)-(\d+)$/i.exec(text) : null;
      const byTicket = !text
        ? undefined
        : ref
          ? sql`${tickets.number} = ${Number(ref[2])} and upper(coalesce((select ${companies.ticketPrefix} from ${companies} where ${companies.id} = ${tickets.companyId}), 'T')) = ${ref[1]!.toUpperCase()}`
          : sql`${tickets.title} ilike ${`%${text.replace(/[\\%_]/g, "\\$&")}%`}`;
      const rows = await db
        .select({ id: runs.id, companyId: runs.companyId, agent: agents.name, agentId: runs.agentId, ticketId: runs.ticketId, ticket: tickets.title, model: runs.model, startedAt: runs.startedAt, endedAt: runs.endedAt, outcome: runs.outcome , purpose: runs.purpose, reason: wakes.reason, note: wakes.note, ...runOriginQuery("runs"), inputTokens: runs.inputTokens, outputTokens: runs.outputTokens, cachedReadTokens: runs.cachedReadTokens, cachedWriteTokens: runs.cachedWriteTokens, peakAgentMemoryBytes: runs.peakAgentMemoryBytes, peakChildrenMemoryBytes: runs.peakChildrenMemoryBytes, fundingSourceId: runs.fundingSourceId, costCheck: runs.costCheck })
        .from(runs)
        .leftJoin(agents, eq(agents.id, runs.agentId))
        .leftJoin(tickets, eq(tickets.id, runs.ticketId))
        .leftJoin(wakes, eq(wakes.runId, runs.id))
        .where(
          and(
            isNotNull(runs.endedAt),
            companyId ? eq(runs.companyId, companyId) : undefined,
            filter.agentId ? eq(runs.agentId, filter.agentId) : undefined,
            filter.before ? lt(runs.endedAt, filter.before) : undefined,
            filter.result ? resultWhere(filter.result) : undefined,
            byTicket,
            filter.reason ? eq(wakes.reason, filter.reason) : undefined,
          ),
        )
        .orderBy(desc(runs.endedAt))
        .limit(limit);
      const costs = rows.length
        ? await db
            .select({ runId: costEvents.runId, micros: sql<string>`sum(${costEvents.costMicros})` })
            .from(costEvents)
            .where(inArray(costEvents.runId, rows.map((r) => r.id)))
            .groupBy(costEvents.runId)
        : [];
      const byRun = new Map(costs.map((c) => [c.runId, Number(c.micros)]));
      // How the account that SERVED the run is paid for decides whether the page shows tokens or money (R67), BOS-3390:
      // not the agent's setting, which after a move to another account says nothing about the runs before it.
      const served = await servedAccounts(db, rows);
      const pending = rows.some((r) => isUnpricedCheck(r.costCheck)) ? await pendingPrices(db) : [];
      return rows.map(({ fundingSourceId: _own, ...r }) => {
        const account = served.get(r.id);
        const priceLookingUp = isUnpricedCheck(r.costCheck) && !!r.model && isLookingUp(r.model, account?.provider ?? null, pending);
        return { ...r, costMicros: byRun.get(r.id) ?? 0, fundingKind: account?.kind ?? null, priceLookingUp };
      });
    },

    /**
     * A run's transcript after a given event, oldest first, at most `limit` items (R43). The
     * browser pages through it with `after`, so a long run is never sent whole.
     */
    async transcript(runId: string, opts: { after?: number; limit?: number } = {}) {
      const { run } = await load(runId);
      const [agent] = run.agentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, run.agentId)) : [];
      const [ticket] = run.ticketId ? await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, run.ticketId)) : [];
      // The account that served the run (BOS-1943, BOS-3390): the one stored on it, else the one its costs were booked
      // to; a run with neither shows no account ("not recorded"), never the agent's setting.
      const account = (await servedAccounts(db, [run])).get(run.id);
      const limit = Math.min(Math.max(opts.limit ?? 500, 1), 1000);
      const rows = await db
        .select({ id: runnerEvents.id, seq: runnerEvents.seq, type: runnerEvents.type, payload: runnerEvents.payload, at: runnerEvents.occurredAt })
        .from(runnerEvents)
        .where(
          and(
            sql`(${runnerEvents.payload}->>'runId') = ${runId}`,
            inArray(runnerEvents.type, ["run.started", "run.update", "run.workspace", "run.permission_request", "run.ended"]),
            opts.after != null ? gt(runnerEvents.seq, opts.after) : undefined,
          ),
        )
        .orderBy(asc(runnerEvents.seq))
        .limit(limit);
      const [spent] = await db.select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` }).from(costEvents).where(eq(costEvents.runId, runId));
      // BOS-3381: how much of this run's money has a price, so the run page says "no price known" instead of a bare $0.
      const coverage = await pricedCoverage(db, eq(runs.id, runId));
      return {
        run: { id: run.id, companyId: run.companyId, agent: agent?.name ?? null, account: account?.name ?? null, ticketId: run.ticketId, ticket: ticket?.title ?? null, model: run.model, startedAt: run.startedAt, endedAt: run.endedAt, outcome: run.outcome, costMicros: Number(spent?.micros ?? 0), inputTokens: run.inputTokens, outputTokens: run.outputTokens, cachedReadTokens: run.cachedReadTokens, cachedWriteTokens: run.cachedWriteTokens, peakAgentMemoryBytes: run.peakAgentMemoryBytes, peakChildrenMemoryBytes: run.peakChildrenMemoryBytes, fundingKind: account?.kind ?? null, pricedCoverage: coverage },
        items: rows.map((r) => ({ seq: r.seq, type: r.type, at: r.at, event: r.payload })),
        next: rows.at(-1)?.seq ?? opts.after ?? 0,
        more: rows.length === limit,
      };
    },

    /**
     * One run's cost records (BOS-3290): the per-turn `run.cost` deltas and the final `run.ended`
     * usage, oldest first. The `run.cost` and `run.ended` events are stored whole in runner_events but
     * the transcript read above leaves them out (it is a conversation view). The owner reads them here
     * to compare a run's recorded cost with the cost its tokens imply at list price. Read-only, and the
     * payloads carry only numbers and a model name: no prompt text and no secrets.
     */
    async costEvents(runId: string) {
      const { run } = await load(runId);
      // BOS-3313: a run's cost rows are read here, scoped to this run so the query stays small as the table grows.
      // The run id lives in the json payload, so the SQL filter compares it as text. A row stored by an older server
      // (or a re-sent batch) can name the id another way; it must still be found, by the same normalised text, and a
      // row that names a different run must not be pulled in even when its hex ends in this one's.
      const runEvents = sql`lower(${runnerEvents.payload}->>'runId')`;
      const bare = runId.toLowerCase().replace(/-/g, "");
      // The type filter keeps this to cost rows, and the text filter narrows them to the ones that can name this run.
      // The exact match is `costRunIdMatches` in code: it keeps a trimmed or upper-case id while dropping another run
      // whose hex only ends in this one's, so the SQL only has to narrow, never to decide.
      const rows = await db
        .select({ seq: runnerEvents.seq, type: runnerEvents.type, payload: runnerEvents.payload, at: runnerEvents.occurredAt })
        .from(runnerEvents)
        .where(and(inArray(runnerEvents.type, ["run.cost", "run.ended"]), or(sql`${runEvents} like ${`%${bare}`}`, sql`replace(${runEvents}, '-', '') = ${bare}`)))
        .orderBy(asc(runnerEvents.seq));
      const items = rows
        .filter((r) => {
          // PGlite and node-postgres can differ on whether jsonb comes back parsed; accept both.
          let payload = r.payload as unknown;
          if (typeof payload === "string") {
            try {
              payload = JSON.parse(payload);
            } catch {
              return false;
            }
          }
          const id = payload && (payload as { runId?: unknown }).runId;
          if (typeof id !== "string") return false;
          return costRunIdMatches(id, runId);
        })
        .map((r) => ({ seq: r.seq, type: r.type, at: r.at, event: r.payload }));
      // BOS-3313, why a per-turn row can be missing: say so on the read itself rather than showing a short list
      // as if the run never reported that turn. Scoped to this company, to this run. Kept to the type and the event's
      // position, never the error text.
      const lost = await db
        .select({ detail: activity.detail })
        .from(activity)
        .where(
          and(
            eq(activity.companyId, run.companyId),
            eq(activity.kind, "run_cost_lost"),
            sql`${activity.detail}->>'runId' = ${runId}`,
          ),
        )
        .orderBy(asc(activity.at));
      return {
        run: { id: run.id, companyId: run.companyId, model: run.model, inputTokens: run.inputTokens, outputTokens: run.outputTokens, cachedReadTokens: run.cachedReadTokens, cachedWriteTokens: run.cachedWriteTokens },
        items,
        lostEvents: lost
          .filter((l) => (l.detail as { runId?: unknown } | null)?.runId === runId)
          .map((l) => ({ type: (l.detail as { type?: string })?.type ?? null, seq: (l.detail as { seq?: number })?.seq ?? null })),
      };
    },

    /** Runs still going, newest first, with agent and ticket names. */
    async active(companyId?: string) {
      return db
        .select({ id: runs.id, companyId: runs.companyId, agent: agents.name, agentId: runs.agentId, ticketId: runs.ticketId, ticket: tickets.title, model: runs.model, startedAt: runs.startedAt, lastEventAt: runs.lastEventAt , purpose: runs.purpose, reason: wakes.reason, note: wakes.note, ...runOriginQuery("runs") })
        .from(runs)
        .leftJoin(agents, eq(agents.id, runs.agentId))
        .leftJoin(tickets, eq(tickets.id, runs.ticketId))
        .leftJoin(wakes, eq(wakes.runId, runs.id))
        .where(companyId ? and(isNull(runs.endedAt), eq(runs.companyId, companyId)) : isNull(runs.endedAt))
        .orderBy(desc(runs.startedAt));
    },

    /**
     * Sends a message into the run. Without interrupt it goes after the current turn;
     * with interrupt the turn stops first. An ended run is woken again with the message.
     */
    async message(runId: string, input: { text: string; interrupt?: boolean; from: string; companyId?: string; causedByRunId?: string | null }) {
      const { run, runnerId } = await load(runId, input.companyId);
      const text = `Message from ${input.from}: ${input.text}`;
      if (run.endedAt) {
        if (!run.agentId || !wake) throw new RunError(409, "That run has ended and has no agent to wake.");
        const told = await wake({ agentId: run.agentId, ticketId: run.ticketId, reason: "message", priority: 3, note: text, causedByRunId: input.causedByRunId });
        // BOS-3538: the owner may have set messages that name no ticket to wait for the agent's next run.
        return { delivered: (told as { outcome?: string } | null | undefined)?.outcome === "stepped_down" ? ("passed_on" as const) : ("woken" as const) };
      }
      if (!runnerId || !deps.runners.send(runnerId, { type: "run.message", runId, text, interrupt: input.interrupt ?? false })) {
        throw new RunError(409, "The company's runner is offline, so the message can't reach the agent. Try again when it's back.");
      }
      return { delivered: input.interrupt ? ("interrupted" as const) : ("queued" as const) };
    },

    /** `reason` is for a stop Boss Man starts itself (the run time limit, BOS-846): the run then ends as "stopped: <reason>". */
    async cancel(runId: string, companyId?: string, reason?: string) {
      const { run, runnerId } = await load(runId, companyId);
      if (run.endedAt) throw new RunError(409, "That run has already ended.");
      // BOS-4583: do not stop a run for "its ticket is in review or done" if the ticket has already moved back (e.g. to In progress) when the stop is applied.
      if (run.ticketId && reason === IDLE_FINISHED_TICKET_STOP) {
        const [ticket] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, run.ticketId));
        if (ticket && ticket.state !== "review" && ticket.state !== "done") return { cancelled: false };
      }
      if (reason) await db.update(runs).set({ stopReason: reason }).where(eq(runs.id, runId));
      if (!runnerId || !deps.runners.send(runnerId, { type: "run.cancel", runId })) {
        // Nobody can confirm, so the server ends the run itself.
        await deps.runners.endRun(runId, reason ? `stopped: ${reason}` : "stopped: runner offline", now());
        return { cancelled: true, endedHere: true };
      }
      await db.update(runs).set({ cancelRequestedAt: now() }).where(eq(runs.id, runId));
      return { cancelled: true };
    },

    /**
     * Ends every run going now, in every company, through the per-run cancel above (BOS-837): a runner that is
     * offline ends its run here with the same "stopped: runner offline". This is the owner's emergency stop, so
     * one run that fails to cancel never stops the rest (BOS-862): every live run is tried, and the failures are
     * logged with their run ids and returned. Returns how many it cancelled and which runs it could not end.
     * Runs that ended while this was working are left as they are, not counted.
     */
    async cancelAll() {
      const live = await db.select({ id: runs.id }).from(runs).where(isNull(runs.endedAt));
      let cancelled = 0;
      const failed: string[] = [];
      for (const { id } of live) {
        const r = await this.cancel(id).catch((err: unknown) => {
          // It ended on its own between the list and the cancel: exactly what the owner wanted, so not an error.
          if (err instanceof RunError && err.status === 409) return null;
          // Keep going: the remaining runs matter more than this one's failure. The message only, never the
          // whole error, so nothing from the runner's call can carry a token into the log.
          failed.push(id);
          deps.log?.(`ending all runs: run ${id} could not be ended: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        if (r) cancelled++;
      }
      // `failed` only when there are some, so a clean run answers exactly as it did before (BOS-837).
      return failed.length ? { cancelled, failed } : { cancelled };
    },

    /** Ends runs whose runner was told to stop them but never confirmed within the guard time. Called by the sweep. */
    async endUnconfirmedCancels(t: Date) {
      const waiting = await db.select({ id: runs.id, at: runs.cancelRequestedAt }).from(runs).where(and(isNull(runs.endedAt), isNotNull(runs.cancelRequestedAt)));
      for (const { id, at } of waiting) {
        if (t.getTime() - at!.getTime() >= CANCEL_GUARD_MS) await deps.runners.endRun(id, "stopped: runner didn't confirm", t);
      }
    },
  };
}
