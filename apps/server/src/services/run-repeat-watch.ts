// Report-only watch inside one live run (BOS-3667, from BOS-3639 item 1). The silent-run alert (BOS-217) sees a run that
// says nothing; the loop guards (loop-guards.ts) and run-changes.ts see a run only once it has ended. Nothing looked
// inside a run that is busy and getting nowhere. This reads what a live run already reports (each tool call is stored
// in runner_events with its title, a short redacted input summary, its status and a short result) plus the run's
// list-price cost rows and the ticket's last move or commit, and tells the CEO once per run when:
//  - the same call with the same input has run REPEAT_CALLS times,
//  - the same error has come back REPEAT_ERRORS times, or
//  - IDLE_MINUTES of working time, or IDLE_SPEND_MICROS at list price, has passed since the ticket last moved or got a commit.
// It never stops, slows or steers the run, and never raises a card: the CEO's wake is the whole output. Waiting on a
// check is honest: a check-script, vitest or tsc call, and the time the ticket's queued check spends in the line, are
// never counted as repeats or working time.
//
// The thresholds are fixed constants for now. The owner's Settings ceiling (item 2 of the feature) comes after two weeks
// of these notes; every crossing is kept as an activity row (kind RUN_REPEAT_KIND) with its figures as that evidence.
import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { recordsPlanCost, ticketRef, untrusted, UNTRUSTED_NOTE } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, checkJobs, companies, costEvents, fundingSources, runnerEvents, runs, settings, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { tellOnce } from "./tell-once.js";

/** The CEO's wake reason (class "waiting" in wake-classes.ts). */
export const RUN_REPEAT_REASON = "run repeating";
/** The activity row that marks a run as reported, with its figures (the once-per-run marker and the threshold evidence). */
export const RUN_REPEAT_KIND = "run_repeat_watch";
/** Runs that started before this time are never watched, so the first pass after go-live sends no burst about old repeats. */
export const RUN_REPEAT_SINCE_KEY = "run-repeat-watch:since";

/** Same call, same input: a run reading one file twice after an edit is normal; eight times is a loop. */
export const REPEAT_CALLS = 8;
/** Same error text: one retry or two after a fix is normal; five of the same failure means the fix isn't changing anything. */
export const REPEAT_ERRORS = 5;
/** Working time with no ticket move and no commit: a build run usually commits or moves well inside an hour. */
export const IDLE_MINUTES = 60;
/** List-price spend with no ticket move and no commit: catches a fast, costly loop that the minutes take too long to see. */
export const IDLE_SPEND_MICROS = 10_000_000;
/** Most runs reported to one company's CEO per UTC day; more are only logged, and the next day's first note counts them. */
export const DAILY_CAP = 8;
/** How often the watch reads the live runs. */
export const WATCH_EVERY_MS = 5 * 60_000;

/** A command that is the repo check script, which waits silently for the one-slot check lock (BOS-518). */
export const CHECK_SCRIPT = /(?:^|[\s/"';&|(])scripts\/check-(?:quick|all)\.sh(?![\w.-])/;
/** A by-path vitest run or a typecheck: the vitest guard and the check lock can hold either in the check line. */
const WAIT_COMMAND = /\b(?:vitest|tsc)\b/;
/** Boss Man's own check tools: asking for a check, or for a wake when it ends, is never a loop. */
// No leading \b: the tool's full name is "mcp__bossman__request_check", and "_" is a word character.
const CHECK_TOOL = /(?:request|schedule)_check(?![a-z_])/i;

const MIN = 60_000;
const DAY_MS = 86_400_000;

/** One tool call of the run, folded from its start and update events. */
export type ToolCall = { id: string; title: string | null; toolKind: string | null; input: string | null; inputHash?: string | null; status: string | null; result: string | null; firstAt: number; lastAt: number };

export type RunFacts = {
  now: number;
  /** The later of the run's start, the ticket's last move and its branch head's last change. */
  progressFrom: number;
  calls: ToolCall[];
  /** The ticket's checks in the shared line: queued at `from`, ended at `to` (null while queued or running). */
  checkSpans: Array<{ from: number; to: number | null }>;
  /** List-price spend since progressFrom; null when the run's provider has no list price during the run (Synthetic). */
  spendMicros: number | null;
};

export type RepeatFindings = {
  repeat: { what: string; count: number } | null;
  error: { text: string; count: number } | null;
  idle: { minutes: number; spendMicros: number | null; crossed: "minutes" | "spend" | "both" } | null;
};

/** A check or a check-held command: never a repeat, and its running time is a wait. */
export function isWaitCall(c: Pick<ToolCall, "title" | "input" | "toolKind">): boolean {
  const text = `${c.title ?? ""} ${c.input ?? ""}`;
  // vitest or tsc only as a command: reading vitest.config.ts is not a wait.
  return CHECK_SCRIPT.test(text) || ((c.toolKind === "execute" || c.toolKind === null) && WAIT_COMMAND.test(text));
}

const isCheckTool = (c: Pick<ToolCall, "title" | "input">) => CHECK_TOOL.test(`${c.title ?? ""} ${c.input ?? ""}`);

/** An error's text with what changes between tries (ids, numbers, times) evened out, so one failure counts as one. */
export function normaliseError(text: string): string {
  return text
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<hex>")
    .replace(/\d+(?:[.:]\d+)*/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** Working time in [from, now] with the wait spans taken off, overlaps merged so no wait counts twice. */
export function workingMs(from: number, now: number, waits: Array<{ from: number; to: number }>): number {
  const spans = waits
    .map((w) => ({ from: Math.max(w.from, from), to: Math.min(w.to, now) }))
    .filter((w) => w.to > w.from)
    .sort((a, b) => a.from - b.from);
  let waited = 0;
  let end = -Infinity;
  for (const s of spans) {
    if (s.to <= end) continue;
    waited += s.to - Math.max(s.from, end);
    end = s.to;
  }
  return Math.max(0, now - from - waited);
}

/** What crossed for one run; null when nothing did. Pure, so the sweep and the tests agree. */
export function evaluateRun(f: RunFacts): RepeatFindings | null {
  const counted = f.calls.filter((c) => !isWaitCall(c) && !isCheckTool(c));
  // not state: byInput and byError are this one call's tallies.
  const byInput = new Map<string, { what: string; count: number }>();
  for (const c of counted) {
    const what = [c.title, c.input].filter(Boolean).join(": ");
    if (!what) continue;
    // The input digest covers the whole raw input (BOS-4739), so different edits of one file are different calls;
    // an older runner that sends none falls back to the short input summary as before.
    const key = `${c.toolKind ?? ""}\u0000${c.title ?? ""}\u0000${c.inputHash ?? c.input ?? ""}`;
    const e = byInput.get(key) ?? { what, count: 0 };
    e.count++;
    byInput.set(key, e);
  }
  // not state: this call's tally of failed calls by error text.
  const byError = new Map<string, { text: string; count: number }>();
  for (const c of counted) {
    if (c.status !== "failed" || !c.result) continue;
    const key = normaliseError(c.result);
    if (!key) continue;
    const e = byError.get(key) ?? { text: c.result.slice(0, 200), count: 0 };
    e.count++;
    byError.set(key, e);
  }
  const top = <T extends { count: number }>(m: Map<string, T>, min: number) => [...m.values()].filter((e) => e.count >= min).sort((a, b) => b.count - a.count)[0] ?? null;
  const repeat = top(byInput, REPEAT_CALLS);
  const error = top(byError, REPEAT_ERRORS);

  const waits = [
    ...f.calls.filter(isWaitCall).map((c) => ({ from: c.firstAt, to: c.status === "completed" || c.status === "failed" ? c.lastAt : f.now })),
    ...f.checkSpans.map((s) => ({ from: s.from, to: s.to ?? f.now })),
  ];
  const minutes = Math.floor(workingMs(f.progressFrom, f.now, waits) / MIN);
  const overMinutes = minutes >= IDLE_MINUTES;
  const overSpend = f.spendMicros !== null && f.spendMicros >= IDLE_SPEND_MICROS;
  const idle = overMinutes || overSpend ? { minutes, spendMicros: f.spendMicros, crossed: overMinutes && overSpend ? ("both" as const) : overMinutes ? ("minutes" as const) : ("spend" as const) } : null;

  return repeat || error || idle ? { repeat, error, idle } : null;
}

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One plain line about one run: only Boss Man's own facts (agent, ticket number, run id, counts, minutes, spend). */
export function runHead(run: { runId: string; agentName: string; ref: string }, f: RepeatFindings): string {
  const parts: string[] = [];
  if (f.repeat) parts.push(`ran the same call ${f.repeat.count} times`);
  if (f.error) parts.push(`hit the same error ${f.error.count} times`);
  if (f.idle) {
    const spend = f.idle.spendMicros === null ? "spend not counted: its provider has no list price during the run" : `${usd(f.idle.spendMicros)} at list price`;
    parts.push(`has worked ${f.idle.minutes} minutes (${spend}) since the ticket last moved or got a commit, not counting check waits`);
  }
  return `- ${run.agentName} on ${run.ref} (run ${run.runId.slice(0, 8)}): ${parts.join("; ")}.`;
}

/**
 * The run's entry in the CEO note: the plain line, then the ticket title, the repeated call and the
 * repeated error inside an untrusted block. Those are written by an agent or are a tool's output (a web
 * page, a command's output), so a hostile page failing with a line aimed at the CEO must not read as
 * Boss Man's own words (security review, BOS-3667).
 */
export function runLine(run: { runId: string; agentName: string; ref: string; title: string }, f: RepeatFindings): string {
  const details = [`Ticket title: ${clip(run.title, 80)}`];
  if (f.repeat) details.push(`Repeated call: ${clip(f.repeat.what, 120)}`);
  if (f.error) details.push(`Repeated error: ${clip(f.error.text, 120)}`);
  return `${runHead(run, f)}\n${untrusted(`${run.ref} run's tool calls`, details.join("\n"))}`;
}

/** The CEO's note: report-only, so it says plainly that nothing was stopped and the owner needs no card. */
export function repeatNote(lines: string[], cappedYesterday: number): string {
  return [
    ...(cappedYesterday > 0 ? [`${cappedYesterday} more ${cappedYesterday === 1 ? "run" : "runs"} crossed yesterday after the daily limit of ${DAILY_CAP} notes; they are listed in the activity log (${RUN_REPEAT_KIND}).`] : []),
    `Report only: ${lines.length === 1 ? "a live run looks" : `${lines.length} live runs look`} busy with little to show. Boss Man has not stopped or slowed ${lines.length === 1 ? "it" : "them"}.`,
    ...lines,
    `Look at the run's trace. Nudge the agent or stop the run only if it is really stuck; waiting on a check is never counted here. The owner needs no card for this. You get one note per run.`,
    UNTRUSTED_NOTE,
  ].join("\n");
}

export type RunRepeatDeps = {
  wake: (input: { agentId: string; ticketId?: string | null; reason: string; note?: string | null }) => Promise<unknown>;
  log?: (message: string) => void;
};

/** The run's tool calls, one per tool-call id, folded from its stored start and update events (only the fields the watch reads). */
async function toolCalls(db: Db, runId: string): Promise<ToolCall[]> {
  const rows = await db
    .select({
      id: sql<string | null>`${runnerEvents.payload}->'update'->>'toolCallId'`,
      title: sql<string | null>`${runnerEvents.payload}->'update'->>'title'`,
      toolKind: sql<string | null>`${runnerEvents.payload}->'update'->>'toolKind'`,
      status: sql<string | null>`${runnerEvents.payload}->'update'->>'status'`,
      input: sql<string | null>`${runnerEvents.payload}->'update'->>'inputSummary'`,
      inputHash: sql<string | null>`${runnerEvents.payload}->'update'->>'inputHash'`,
      result: sql<string | null>`${runnerEvents.payload}->'update'->>'resultSummary'`,
      at: runnerEvents.occurredAt,
    })
    .from(runnerEvents)
    .where(and(eq(runnerEvents.type, "run.update"), sql`${runnerEvents.payload}->>'runId' = ${runId}`, sql`${runnerEvents.payload}->'update'->>'toolCallId' is not null`))
    .orderBy(runnerEvents.seq);
  // not state: this read's calls, folded by tool-call id.
  const calls = new Map<string, ToolCall>();
  for (const r of rows) {
    if (!r.id) continue;
    const at = new Date(r.at).getTime();
    const c = calls.get(r.id) ?? { id: r.id, title: null, toolKind: null, input: null, inputHash: null, status: null, result: null, firstAt: at, lastAt: at };
    c.title = r.title || c.title;
    c.toolKind = r.toolKind || c.toolKind;
    c.input = r.input || c.input;
    c.inputHash = r.inputHash || c.inputHash;
    c.status = r.status || c.status;
    c.result = r.result || c.result;
    c.lastAt = at;
    calls.set(r.id, c);
  }
  return [...calls.values()];
}

export type RepeatWatchRow = {
  id: string;
  at: string;
  ticket: string | null;
  agent: string | null;
  runId: string | null;
  sent: boolean;
  summary: string;
  repeat: RepeatFindings["repeat"];
  error: RepeatFindings["error"];
  idle: RepeatFindings["idle"];
};

/** The watch's activity rows in [from, to) for one company, newest first, with each crossing's signals and figures. */
export async function repeatWatchRows(db: Db, companyId: string, from: Date, to: Date, limit: number, offset: number): Promise<RepeatWatchRow[]> {
  const rows = await db
    .select({ id: activity.id, at: activity.at, detail: activity.detail, summary: activity.summary, number: tickets.number, prefix: companies.ticketPrefix, agent: agents.name })
    .from(activity)
    .leftJoin(tickets, eq(tickets.id, activity.ticketId))
    .leftJoin(companies, eq(companies.id, activity.companyId))
    .leftJoin(agents, eq(agents.id, activity.agentId))
    .where(and(eq(activity.companyId, companyId), eq(activity.kind, RUN_REPEAT_KIND), gte(activity.at, from), lt(activity.at, to)))
    .orderBy(desc(activity.at), desc(activity.id))
    .limit(limit)
    .offset(offset);
  return rows.map((r) => {
    const d = (r.detail ?? {}) as Partial<RepeatFindings> & { runId?: string; sent?: boolean };
    return {
      id: r.id,
      at: r.at.toISOString(),
      ticket: ticketRef(r.prefix, r.number),
      agent: r.agent ?? null,
      runId: d.runId ?? null,
      sent: d.sent === true,
      summary: r.summary,
      // The repeated call's title/input and the repeated error's output are written by an agent or a tool (web page,
      // command output), so they reach the reader inside an untrusted block, clipped as the CEO's note does (BOS-4548).
      repeat: d.repeat ? { ...d.repeat, what: untrusted("run's repeated tool call", clip(d.repeat.what, 120)) } : null,
      error: d.error ? { ...d.error, text: untrusted("run's repeated tool output", clip(d.error.text, 120)) } : null,
      idle: d.idle ?? null,
    };
  });
}

export function runRepeatWatch(db: Db, deps: RunRepeatDeps) {
  // shortcut: when the watch last read the runs, in this process only; lost on a restart, which only makes the first pass come sooner.
  let lastPassAt = 0;

  /** The watch's start time, written on its first pass and never moved, so a restart does not open a new window. */
  async function since(t: Date): Promise<Date> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUN_REPEAT_SINCE_KEY));
    const at = (row?.value as { at?: string } | undefined)?.at;
    if (at) return new Date(at);
    await db.insert(settings).values({ key: RUN_REPEAT_SINCE_KEY, value: { at: t.toISOString() } }).onConflictDoNothing();
    const [again] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUN_REPEAT_SINCE_KEY));
    return new Date((again?.value as { at?: string } | undefined)?.at ?? t.toISOString());
  }

  /** One pass. Reads at most every WATCH_EVERY_MS; returns how many runs it reported and how many it only logged. */
  async function run(t: Date): Promise<{ told: number; logged: number }> {
    const result = { told: 0, logged: 0 };
    if (t.getTime() - lastPassAt < WATCH_EVERY_MS) return result;
    lastPassAt = t.getTime();
    const from = await since(t);
    const live = await db
      .select({
        id: runs.id,
        companyId: runs.companyId,
        agentId: runs.agentId,
        ticketId: runs.ticketId,
        startedAt: runs.startedAt,
        model: runs.model,
        provider: fundingSources.provider,
        agentName: agents.name,
        agentRole: agents.role,
        number: tickets.number,
        title: tickets.title,
        stateChangedAt: tickets.stateChangedAt,
        progressAt: tickets.progressAt,
        prefix: companies.ticketPrefix,
      })
      .from(runs)
      .innerJoin(tickets, eq(tickets.id, runs.ticketId))
      .innerJoin(companies, eq(companies.id, runs.companyId))
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
      .where(and(isNull(runs.endedAt), gte(runs.startedAt, from), eq(companies.paused, false), sql`${runs.purpose} is distinct from 'chat'`));

    const dayStart = new Date(Math.floor(t.getTime() / DAY_MS) * DAY_MS);
    const byCompany = new Map<string, Array<{ run: (typeof live)[number]; findings: RepeatFindings; head: string; line: string }>>();
    for (const r of live) {
      // The CEO is the one told: a note about its own run would wake the run's own agent about itself.
      if (!r.agentId || r.agentRole === "ceo") continue;
      // Keyed on the run id, with a generous time margin rather than `at >= startedAt`: the marker is stamped with the
      // sweep pass's start time, which can be earlier than a run that started while that pass was running (BOS-4548).
      // The margin keeps the lookup bounded; the partial index activity_repeat_watch covers it.
      const [marked] = await db
        .select({ id: activity.id })
        .from(activity)
        .where(and(eq(activity.companyId, r.companyId), eq(activity.kind, RUN_REPEAT_KIND), gte(activity.at, new Date(r.startedAt.getTime() - DAY_MS)), sql`${activity.detail}->>'runId' = ${r.id}`))
        .limit(1);
      if (marked) continue;
      const progressFrom = Math.max(r.startedAt.getTime(), r.stateChangedAt.getTime(), r.progressAt?.getTime() ?? 0);
      const checks = await db
        .select({ from: checkJobs.queuedAt, to: checkJobs.endedAt })
        .from(checkJobs)
        .where(and(eq(checkJobs.ticketId, r.ticketId!), sql`(${checkJobs.endedAt} is null or ${checkJobs.endedAt} >= ${new Date(progressFrom).toISOString()}::timestamptz)`));
      // List price only: a provider whose dollar figure is a guess (Synthetic) records no cost rows, and its scaled
      // figure in the raw run.cost event is never read. Its list price needs the run's tokens, which arrive only at its end.
      const priced = recordsPlanCost(r.provider, r.model);
      let spendMicros: number | null = null;
      if (priced) {
        const [s] = await db
          .select({ total: sql<string | null>`sum(${costEvents.costMicros})` })
          .from(costEvents)
          .where(and(eq(costEvents.runId, r.id), gte(costEvents.occurredAt, new Date(progressFrom))));
        spendMicros = Number(s?.total ?? 0);
      }
      const findings = evaluateRun({
        now: t.getTime(),
        progressFrom,
        calls: await toolCalls(db, r.id),
        checkSpans: checks.map((c) => ({ from: c.from.getTime(), to: c.to?.getTime() ?? null })),
        spendMicros,
      });
      if (!findings) continue;
      const ref = ticketRef(r.prefix, r.number) ?? r.ticketId!;
      const list = byCompany.get(r.companyId) ?? [];
      const who = { runId: r.id, agentName: r.agentName ?? "An agent", ref, title: r.title };
      list.push({ run: r, findings, head: runHead(who, findings), line: runLine(who, findings) });
      byCompany.set(r.companyId, list);
    }

    for (const [companyId, found] of byCompany) {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
      if (!ceo) continue;
      const sentToday = await countRows(companyId, dayStart, t, true);
      const room = Math.max(0, DAILY_CAP - sentToday);
      const send = found.slice(0, room);
      const over = found.slice(room);
      const row = (f: (typeof found)[number], sent: boolean) =>
        record(db, {
          companyId,
          agentId: f.run.agentId,
          ticketId: f.run.ticketId,
          kind: RUN_REPEAT_KIND,
          summary: `Run repeat watch${sent ? "" : " (over the daily limit, not sent)"}: ${f.head.slice(2)}`.slice(0, 500),
          detail: { runId: f.run.id, sent, ...f.findings },
          at: t,
        });
      for (const f of over) {
        await row(f, false);
        result.logged++;
      }
      if (!send.length) continue;
      const cappedYesterday = sentToday === 0 ? await countRows(companyId, new Date(dayStart.getTime() - DAY_MS), dayStart, false) : 0;
      const told = await tellOnce(
        `run repeat watch: ${companyId}`,
        () => deps.wake({ agentId: ceo.id, ticketId: send[0]!.run.ticketId, reason: RUN_REPEAT_REASON, note: repeatNote(send.map((f) => f.line), cappedYesterday) }),
        deps.log,
      );
      // Marked only once the wake got through: a failed tell leaves the runs unmarked, so the next pass tries again.
      if (!told) continue;
      for (const f of send) {
        await row(f, true);
        result.told++;
      }
    }
    return result;
  }

  async function countRows(companyId: string, fromAt: Date, toAt: Date, sent: boolean): Promise<number> {
    const [c] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(activity)
      .where(and(eq(activity.companyId, companyId), gte(activity.at, fromAt), sql`${activity.at} < ${toAt.toISOString()}::timestamptz`, eq(activity.kind, RUN_REPEAT_KIND), sql`${activity.detail}->>'sent' = ${sent ? "true" : "false"}`));
    return Number(c?.n ?? 0);
  }

  return { run };
}
