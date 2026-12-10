// BOS-4036: when a runner container's cgroup oom_kill counter rises, record it with the runs live at that moment
// and their sizes, and tell the CEO once with agent, ticket, model and GB.
import { and, eq, inArray } from "drizzle-orm";
import { formatMemoryBytes, type RunnerEvent } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, runs, tickets } from "../db/schema.js";
import { record } from "./activity.js";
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

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const gb = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`;

function sizeWords(r: { agentBytes: number; childrenBytes: number; agentPeakBytes: number; childrenPeakBytes: number }): string {
  // Prefer peak when larger than current: when the kernel OOM-kills a process its live RSS drops to 0,
  // while the sampled peak (or last live reading) holds the size it reached.
  const agent = Math.max(r.agentBytes, r.agentPeakBytes);
  const children = Math.max(r.childrenBytes, r.childrenPeakBytes);
  const total = agent + children;
  if (total <= 0) return "size not sampled yet";
  const totalText = total >= GIB / 10 ? gb(total) : formatMemoryBytes(total);
  if (children >= MIB) {
    return `${totalText} (${formatMemoryBytes(agent)} agent, ${formatMemoryBytes(children)} child programs)`;
  }
  return totalText;
}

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
        .sort(
          (a, b) =>
            Math.max(b.agentBytes + b.childrenBytes, b.agentPeakBytes + b.childrenPeakBytes) -
            Math.max(a.agentBytes + a.childrenBytes, a.agentPeakBytes + a.childrenPeakBytes),
        );

      const formatRun = (r: RecordedOomRun) => {
        const who = r.agent ?? "Unknown agent";
        const work = r.ticketRef ? `${r.ticketRef}${r.ticket ? ` (${r.ticket})` : ""}` : r.ticket ? r.ticket : "no ticket";
        const model = r.model ?? "default model";
        return `${who} · ${work} · ${model} · ${sizeWords(r)}`;
      };

      const kills = event.delta === 1 ? "a process" : `${event.delta} processes`;
      const limit = event.limitBytes ? ` (runner limit ${gb(event.limitBytes)})` : "";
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
        ? `Runs live at that moment:\n${recorded.map((r) => `- ${formatRun(r)}`).join("\n")}`
        : "No agent runs were live at that moment (a check job or another process in the runner container was killed for memory).";

      await deps.alert({
        companyId: runner.companyId,
        kind: "runner_oom_kill",
        cause: { companyId: runner.companyId, runnerId: runner.id },
        from: "ceo",
        why: "a process in the company's runner was killed for memory; only the CEO can look into it",
        question:
          `The runner had ${kills} killed for memory (memory-kill count ${event.total}${limit}). ` +
          `${lines}\n` +
          `Check each run's peak memory in Runs history to see whether the agent program or a command it started grew past the runner's limit.`,
        dedupeKey: `runner-oom:${runner.id}:${event.total}`,
      });
    },
  };
}
