// `model_prices` (BOS-3485): the CEO's answer on a price Boss Man held. Boss Man reads each model's price from the
// provider's own list; a new price more than 2x above or below the one in use is not applied by itself. The CEO checks
// the provider's page and says "apply" (the new price goes in use and unpriced runs are costed at it) or "keep" (the old
// price stays, and the same figure is not held again). Prices are the same for every company, so the tool takes no
// company argument; only the CEO responsible for the server may call it.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { priceView, type ModelPrices } from "./services/model-prices.js";
import { serverCeo } from "./services/server-company.js";
import { TOOL_AUDIENCE } from "./mcp-audience.js";
import { fail, text, type Scope } from "./mcp-common.js";

export const MODEL_PRICES_DESCRIPTION =
  'For the CEO responsible for this server. Use action "list" to see held prices. Boss Man waits for approval if any token rate is more than double the highest current rate of that type or less than half the lowest. This includes cache reads and writes. Check the source for the proposed rates. Use action "apply" to use the new price and cost earlier unpriced runs, or "keep" to continue using the current price. Your decision applies to every company on this server. Copy provider into priceProvider, model into priceModel, and proposalId from the list.';

export function registerModelPrices(server: Pick<McpServer, "registerTool">, db: Db, prices: Pick<ModelPrices, "listHeld" | "decideHeld">, scope: Scope) {
  server.registerTool(
    "model_prices",
    {
      description: MODEL_PRICES_DESCRIPTION,
      inputSchema: {
        action: z.enum(["list", "apply", "keep"]),
        // Named priceProvider/priceModel, not provider/model: policy-mcp.test.ts allows those two names only on the three tools that change an agent's model, and this tool only names a price row.
        priceProvider: z.string().min(1).max(40).optional(),
        priceModel: z.string().min(1).max(200).optional(),
        proposalId: z.string().uuid().optional().describe('The proposalId from "list" for the price being decided.'),
      },
    },
    async ({ action, priceProvider: provider, priceModel: model, proposalId }) => {
      const ceo = scope.agentId ? await serverCeo(db) : null;
      if (!ceo || ceo.id !== scope.agentId || ceo.companyId !== scope.companyId) return fail(TOOL_AUDIENCE.model_prices!.refusal);
      if (action === "list") {
        const held = (await prices.listHeld()).map((row) => ({ ...priceView(row), proposalId: row.heldProposalId }));
        return text(held.length ? JSON.stringify(held, null, 2) : "No price proposals are waiting for a decision.");
      }
      if (!provider || !model || !proposalId) return fail('List the held prices first. Copy provider into priceProvider, model into priceModel, and proposalId from the list.');
      const out = await prices.decideHeld(provider, model, action, proposalId);
      return out.ok ? text(out.message) : fail(out.message);
    },
  );
}
