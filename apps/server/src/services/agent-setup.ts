// A colleague's model setup and the account their last runs were booked to (BOS-3921, cock-ups 7 Dec gaps 2 and 3).
// Zippy needed Freddy's model and paid-from account, a developer couldn't read either, and the owner was asked what the
// record already held. One read, used by the `agent_setup` tool (every agent) and by the owner-record check, so both say the
// same thing. Read-only. It holds the names a person sees on the Agents and Runs pages and token counts, and never a
// prompt, instruction, key, secret id, cost figure or id of a funding source.
import { and, desc, eq, inArray } from "drizzle-orm";
import { harnessLabel, providerLabel } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agentChanges, agents, fundingSources, runs } from "../db/schema.js";
import { currentAgents } from "./agents.js";
import { runOriginQuery } from "./runs.js";

/** How many of an agent's latest runs come back by default, and the most a caller may ask for. */
export const AGENT_SETUP_RUNS_DEFAULT = 5;
export const AGENT_SETUP_RUNS_MAX = 10;

export type AgentSetupRun = {
  startedAt: string;
  /** Null while the run is still going. */
  endedAt: string | null;
  outcome: string | null;
  model: string | null;
  /** The funding source's name the run was booked to (the one the scheduler picked at launch, else the agent's own); null when neither is set. */
  bookedTo: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
};

export type AgentSetup = {
  name: string;
  role: string;
  harness: string;
  harnessLabel: string;
  /** The provider of the paid-from source; null when the agent has none. */
  provider: string | null;
  providerLabel: string | null;
  model: string;
  /** The thinking level the agent is set to ("default" when none is set). If the model doesn't offer it, the run uses the model's default. */
  thinking: string;
  /** For one named agent: when the level was last changed (ISO time) and by whom ("owner" or the agent's name), from the saved history; "no change recorded" when it has no such history; null when several agents are listed. */
  thinkingChanged: { at: string; by: string } | "no change recorded" | null;
  /** The funding source the agent is paid from now: its name and kind, nothing else of it. */
  paidFrom: { name: string; kind: string } | null;
  /** Newest first. */
  runs: AgentSetupRun[];
};

/** The short name an agent is called in text: "Zippy - Developer" is "Zippy". */
export const shortAgentName = (name: string) => name.split(" - ")[0]!.trim();

/**
 * The setup of the live agents of one company. `only` (a name, a short name or an id, any case) narrows to one;
 * `runCount` is how many latest runs each carries (0 for none). Another company's agents are never read.
 */
export async function agentSetups(db: Db, companyId: string, opts: { only?: string; runCount?: number } = {}): Promise<AgentSetup[]> {
  const current = await currentAgents(db, companyId);
  const rows = current.length
    ? await db
        .select({ id: agents.id, name: agents.name, role: agents.role, harness: agents.agentKind, model: agents.model, thinking: agents.thinking, sourceName: fundingSources.name, sourceKind: fundingSources.kind, provider: fundingSources.provider })
        .from(agents)
        .leftJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId))
        .where(inArray(agents.id, current.map((a) => a.id)))
    : [];
  const want = opts.only?.trim().toLowerCase();
  const chosen = rows.filter((r) => !want || r.id.toLowerCase() === want || r.name.toLowerCase() === want || shortAgentName(r.name).toLowerCase() === want);
  const count = Math.min(Math.max(opts.runCount ?? 0, 0), AGENT_SETUP_RUNS_MAX);
  const out: AgentSetup[] = [];
  for (const r of chosen.sort((a, b) => (a.role === "ceo" ? -1 : b.role === "ceo" ? 1 : a.name.localeCompare(b.name)))) {
    const [lastThinking] = want
      ? await db
          .select({ at: agentChanges.createdAt, by: agents.name })
          .from(agentChanges)
          .leftJoin(agents, eq(agents.id, agentChanges.byAgentId))
          .where(and(eq(agentChanges.agentId, r.id), eq(agentChanges.field, "thinking")))
          .orderBy(desc(agentChanges.createdAt))
          .limit(1)
      : [];
    const latest = count
      ? await db
          .select({ startedAt: runs.startedAt, endedAt: runs.endedAt, outcome: runs.outcome, model: runs.model, bookedTo: runOriginQuery("runs").account, inputTokens: runs.inputTokens, outputTokens: runs.outputTokens, cachedReadTokens: runs.cachedReadTokens, cachedWriteTokens: runs.cachedWriteTokens })
          .from(runs)
          .where(and(eq(runs.companyId, companyId), eq(runs.agentId, r.id)))
          .orderBy(desc(runs.startedAt))
          .limit(count)
      : [];
    out.push({
      name: r.name,
      role: r.role,
      harness: r.harness,
      harnessLabel: harnessLabel(r.harness),
      provider: r.provider ?? null,
      providerLabel: r.provider ? providerLabel(r.provider) : null,
      model: r.model || "default", // an agent with no model of its own runs its harness's default, as the Agents page says
      thinking: r.thinking || "default",
      thinkingChanged: !want ? null : lastThinking ? { at: lastThinking.at.toISOString(), by: lastThinking.by ?? "owner" } : "no change recorded",
      paidFrom: r.sourceName && r.sourceKind ? { name: r.sourceName, kind: r.sourceKind } : null,
      runs: latest.map((x) => ({
        startedAt: x.startedAt.toISOString(),
        endedAt: x.endedAt ? x.endedAt.toISOString() : null,
        outcome: x.outcome ?? null,
        model: x.model ?? null,
        bookedTo: x.bookedTo ?? null,
        inputTokens: x.inputTokens ?? 0,
        outputTokens: x.outputTokens ?? 0,
        cachedReadTokens: x.cachedReadTokens ?? 0,
        cachedWriteTokens: x.cachedWriteTokens ?? 0,
      })),
    });
  }
  return out;
}
