// BOS-4036: when a runner container's cgroup oom_kill counter rises, record it with the runs live at that moment
// and their sizes, and tell the CEO once with agent, ticket, model and GB.
import { and, eq, inArray, ne } from "drizzle-orm";
import { formatMemoryBytes, type RunnerEvent } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, runs, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { runnerOomKey } from "./alert-kinds.js";
import type { AlertInput } from "./alert-ladder.js";

type OomEvent = Omit<Extract<RunnerEvent, { type: "runner.oom_kill" }>, "type">;

export type RecordedOomRun = {
  runId: string;
  agentId: string | null;
  agent: string | null;
  ticketId: string | null;
  ticketRef: string | null;
  ticket: string | null;
  model: string | null;
  agentBytes: number;
  childrenBytes: number;
  agentPeakBytes: number;
  childrenPeakBytes: number;
};

type Sizes = Pick<RecordedOomRun, "agentBytes" | "childrenBytes" | "agentPeakBytes" | "childrenPeakBytes">;

const MIB = 1024 ** 2;

/** Each part's highest size. When the kernel kills a process its live size drops to 0; the sampled peak holds what it reached. */
const peaksOf = (r: Sizes) => ({ agent: Math.max(r.agentBytes, r.agentPeakBytes), children: Math.max(r.childrenBytes, r.childrenPeakBytes) });

/** The two peaks side by side, never added up: they may have come at different moments, so their sum may never have been in use. */
function sizeWords(r: Sizes): string {
  const { agent, children } = peaksOf(r);
  if (agent + children <= 0) return "size not sampled yet";
  return children >= MIB ? `peak ${formatMemoryBytes(agent)} agent, peak ${formatMemoryBytes(children)} child programs` : `peak ${formatMemoryBytes(agent)} agent`;
}

/** Largest first, by the bigger of the two parts. */
const biggest = (r: Sizes) => Math.max(peaksOf(r).agent, peaksOf(r).children);

export function runnerOomAlerts(db: Db, deps: { alert: (input: AlertInput) => Promise<unknown> }) {
  return {
    async onOomKill(runner: { id: string; companyId: string }, event: OomEvent, at: Date) {
      const ids = event.runs.map((r) => r.runId);
      const [company] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, runner.companyId));
      const prefix = company?.prefix?.trim() || "T";
      // Scope strictly to this runner's company so a runner can never read another company's runs.
      const rows = ids.length
        ? await db
            .select({
              id: runs.id,
              agentId: runs.agentId,
              agent: agents.name,
              ticketId: runs.ticketId,
              ticketNumber: tickets.number,
              ticket: tickets.title,
              model: runs.model,
            })
            .from(runs)
            .leftJoin(agents, eq(agents.id, runs.agentId))
            .leftJoin(tickets, eq(tickets.id, runs.ticketId))
            .where(and(eq(runs.companyId, runner.companyId), inArray(runs.id, ids)))
        : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      const recorded: RecordedOomRun[] = event.runs
        .map((s) => {
          const meta = byId.get(s.runId);
          return {
            runId: s.runId,
            agentId: meta?.agentId ?? null,
            agent: meta?.agent ?? null,
            ticketId: meta?.ticketId ?? null,
            ticketRef: meta?.ticketNumber != null ? `${prefix}-${meta.ticketNumber}` : null,
            ticket: meta?.ticket ?? null,
            model: meta?.model ?? null,
            agentBytes: s.agentBytes,
            childrenBytes: s.childrenBytes,
            agentPeakBytes: s.agentPeakBytes,
            childrenPeakBytes: s.childrenPeakBytes,
          };
        })
        .sort((a, b) => biggest(b) - biggest(a));

      const formatRun = (r: RecordedOomRun) => {
        const who = r.agent ?? "Unknown agent";
        const work = r.ticketRef ? `${r.ticketRef}${r.ticket ? ` (${r.ticket})` : ""}` : r.ticket ? r.ticket : "no ticket";
        const model = r.model ?? "default model";
        return `${who} · ${work} · ${model} · ${sizeWords(r)}`;
      };

      const kills = event.delta === 1 ? "a process" : `${event.delta} processes`;
      const limit = event.limitBytes ? ` (runner limit ${formatMemoryBytes(event.limitBytes)})` : "";
      const summary = recorded.length
        ? `Runner killed ${kills} for memory (oom_kill=${event.total}): ${formatRun(recorded[0]!)}${recorded.length > 1 ? ` (+${recorded.length - 1} more)` : ""}`
        : `Runner killed ${kills} for memory (oom_kill=${event.total}) with no agent runs live`;

      await record(db, {
        companyId: runner.companyId,
        agentId: recorded[0]?.agentId ?? null,
        ticketId: recorded[0]?.ticketId ?? null,
        kind: "runner_oom_kill",
        summary,
        detail: {
          runnerId: runner.id,
          delta: event.delta,
          total: event.total,
          limitBytes: event.limitBytes ?? null,
          runs: recorded,
        },
        at,
      });

      const lines = recorded.length
        ? `Runs live at that moment, each with the highest memory seen so far for the agent program and for the programs it started:\n${recorded.map((r) => `- ${formatRun(r)}`).join("\n")}`
        : "No agent runs were live at that moment (a check job or another process in the runner container was killed for memory).";

      // The card's key is one per runner and unique among all cards, and answering the card doesn't free it: without this the
      // first answer would silence every later kill on this runner. An open card keeps its key, so repeats still fold into it.
      const key = runnerOomKey(runner.id);
      await db
        .update(decisions)
        .set({ dedupeKey: null })
        .where(and(eq(decisions.companyId, runner.companyId), eq(decisions.dedupeKey, key), ne(decisions.status, "open")));

      await deps.alert({
        companyId: runner.companyId,
        kind: "runner_oom_kill",
        cause: { companyId: runner.companyId, runnerId: runner.id },
        from: "ceo",
        why: "a process in the company's runner was killed for memory; only the CEO can look into it",
        question:
          `The runner had ${kills} killed for memory (memory-kill count ${event.total}${limit}). ` +
          `${lines}\n` +
          `Check each run's peak memory in Runs history to see whether the agent program or a command it started grew past the runner's limit. ` +
          `If this happens often, lower Agents at once or give the runner more memory. ` +
          `Work whose run was killed is picked up again by itself, at most twice an hour for each ticket; past that, or for a deploy, a card of its own says so.`,
        dedupeKey: key,
      });
    },
  };
}
