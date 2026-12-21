// BOS-4522: what a run did, read back from the events the runner stored (runner_events), for an agent whose
// previous run on a ticket ended without finishing, and for the CEO's read-only runs action.
//
// Every harness (Claude, OpenCode, Codex) reaches the server as the same ACP `run.update` events
// (apps/runner/src/session-manager.ts), so one reader covers all three. The runner's outbox keeps every event on
// disk until the server acknowledges it, so a run that died with the network still delivers its events after the
// reconnect; whatever arrived is read here. A call with no completed/failed update is "sent, no result": the
// runner sent it, and Boss Man cannot say whether it ran. It is never worded as "not started".
//
// Titles and statuses only: no command input and no tool output, which can hold file text. The title is redacted
// again here (it was redacted on the runner and when stored) and clipped.
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import { redact } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { runnerEvents, runs } from "../db/schema.js";

export type TraceCall = { tool: string; target: string; at: string; result: "completed" | "failed" | "sent, no result" };

const TITLE_MAX = 120;
/** How many calls a wake lists (the newest); the rest are counted. */
export const WAKE_TRACE_MAX = 40;

/** A run that ended some way other than finishing its turn. Same split as runs.ts resultWhere's "finished". */
export function endedWithoutFinishing(outcome: string | null): boolean {
  const o = outcome ?? "";
  return o.startsWith("error") || o === "interrupted" || o === "cancelled" || o.startsWith("stopped") || o.startsWith("lost");
}

type Row = { id: string | null; title: string | null; kind: string | null; status: string | null; kindToolKind: string | null; at: Date | string };

/** The run's tool calls, oldest first, one per tool-call id (a call's updates are folded into it). */
export async function toolCallsOfRun(db: Db, runId: string): Promise<TraceCall[]> {
  const rows: Row[] = await db
    .select({
      id: sql<string | null>`${runnerEvents.payload}->'update'->>'toolCallId'`,
      title: sql<string | null>`${runnerEvents.payload}->'update'->>'title'`,
      kind: sql<string | null>`${runnerEvents.payload}->'update'->>'kind'`,
      status: sql<string | null>`${runnerEvents.payload}->'update'->>'status'`,
      kindToolKind: sql<string | null>`${runnerEvents.payload}->'update'->>'toolKind'`,
      at: runnerEvents.occurredAt,
    })
    .from(runnerEvents)
    .where(and(eq(runnerEvents.type, "run.update"), sql`${runnerEvents.payload}->>'runId' = ${runId}`, sql`${runnerEvents.payload}->'update'->>'kind' in ('tool_call', 'tool_call_update')`))
    .orderBy(asc(runnerEvents.seq));
  // not state: this read's calls, folded by tool-call id.
  const calls: Array<{ tool: string; title: string; at: Date; status: string | null }> = [];
  const byId = new Map<string, (typeof calls)[number]>();
  for (const r of rows) {
    const at = new Date(r.at);
    const tool = r.kindToolKind || "tool";
    const prior = r.id ? byId.get(r.id) : undefined;
    if (prior) {
      if (r.title) prior.title = r.title;
      if (r.kindToolKind) prior.tool = r.kindToolKind;
      // A finished call stays finished whatever a late update says.
      if (r.status && prior.status !== "completed" && prior.status !== "failed") prior.status = r.status;
      continue;
    }
    const c = { tool, title: r.title ?? "", at, status: r.status };
    calls.push(c);
    if (r.id) byId.set(r.id, c);
  }
  return calls.map((c) => ({
    tool: c.tool,
    target: redact(c.title).replace(/\s+/g, " ").trim().slice(0, TITLE_MAX),
    at: c.at.toISOString(),
    result: c.status === "completed" ? "completed" : c.status === "failed" ? "failed" : "sent, no result",
  }));
}

/** The lines a wake shows for one dead run's calls, oldest first, the newest WAKE_TRACE_MAX of them. */
export function traceLines(calls: TraceCall[]): string[] {
  const shown = calls.slice(-WAKE_TRACE_MAX);
  const lines = shown.map((c, i) => `${calls.length - shown.length + i + 1}. ${c.at} ${c.tool}${c.target ? `: ${c.target}` : ""} (${c.result})`);
  return calls.length > shown.length ? [`(${calls.length - shown.length} earlier calls left out)`, ...lines] : lines;
}

/**
 * The note for an agent's next wake on a ticket when its latest ended run there did not finish; null when that
 * run finished, or there is none. `outcome` is why it ended, in Boss Man's own words.
 */
export async function previousRunNote(db: Db, agentId: string, ticketId: string): Promise<string | null> {
  const [prev] = await db
    .select({ id: runs.id, outcome: runs.outcome, endedAt: runs.endedAt })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), eq(runs.ticketId, ticketId), isNotNull(runs.endedAt)))
    .orderBy(desc(runs.startedAt))
    .limit(1);
  if (!prev || !endedWithoutFinishing(prev.outcome)) return null;
  const calls = await toolCallsOfRun(db, prev.id);
  const head = `Your previous run on this ticket ended without finishing (${redact(prev.outcome ?? "").slice(0, 200)}). What Boss Man stored of it:`;
  if (!calls.length) return `${head} no tool calls reached it. Check the ticket's branch and state before you redo anything.`;
  return [
    head,
    ...traceLines(calls),
    "\"sent, no result\" means the call was sent and no result arrived: it may have run, so check whether it happened (files, commits, tickets) before you redo it. Never take it for \"not started\".",
  ].join("\n");
}
