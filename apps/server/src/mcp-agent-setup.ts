// `agent_setup` (BOS-3921): what a colleague runs on and which account paid for their last runs, for every agent, read-only.
// model_options answers the same for the CEO only, and carries the funding-source and model lists too; this is the small
// view a developer needs ("which model does Freddy run on, and who paid for his last run?") so nobody asks the owner.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { AGENT_SETUP_RUNS_DEFAULT, AGENT_SETUP_RUNS_MAX, agentSetups } from "./services/agent-setup.js";
import { fail, text, type Scope } from "./mcp-common.js";

export const AGENT_SETUP_DESCRIPTION =
  `Read-only: what a colleague runs on, the thinking level they are set to, and which account their last runs were booked to. Before you ask the owner (or anyone) "what model does <agent> run on?" or "which account paid for <agent>'s run?", read it here. Give agent (a name, a short name like "Zippy", or an id) for one colleague, or leave it out for the whole company's setups without runs. For each agent you get the harness, provider, model, thinking level and paid-from source (its name and kind); with one agent named, also when the thinking level was last changed and by whom (thinkingChanged: {at, by}, where by is an agent's name or "owner", or "no change recorded"; null when several agents are listed), and their latest runs (runs, default ${AGENT_SETUP_RUNS_DEFAULT}, at most ${AGENT_SETUP_RUNS_MAX}; newest first): start and end, outcome, model, the account the run was booked to (bookedTo) and its token counts. This is the level that is set ("default" when none is set). If a model doesn't offer it, the run uses the model's default. It never shows cost figures (the Spend page has those), prompts, instructions or keys.`;

export function registerAgentSetup(server: Pick<McpServer, "registerTool">, db: Db, scope: Scope) {
  server.registerTool(
    "agent_setup",
    {
      description: AGENT_SETUP_DESCRIPTION,
      inputSchema: {
        agent: z.string().trim().min(1).max(100).optional(),
        runs: z.number().int().min(0).max(AGENT_SETUP_RUNS_MAX).optional(),
      },
    },
    async ({ agent, runs }) => {
      const found = await agentSetups(db, scope.companyId, { only: agent, runCount: agent ? (runs ?? AGENT_SETUP_RUNS_DEFAULT) : 0 });
      if (agent && !found.length) return fail(`No live agent called ${agent}. Call agent_setup with no agent to see everyone.`);
      return text(JSON.stringify(agent ? found[0] : found));
    },
  );
}
