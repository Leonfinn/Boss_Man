// `model_prices` (BOS-3485): the CEO's answer on a price Boss Man held. Boss Man reads each model's price from the
// provider's own list; a new price more than 2x above or below the one in use is not applied by itself. The CEO checks
// the provider's page and says "apply" (the new price goes in use and unpriced runs are costed at it) or "keep" (the old
// price stays, and the same figure is not held again). Prices are the same for every company, so the tool takes no
// company argument; only a CEO may call it.
import { and, eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { agents } from "./db/schema.js";
import { priceView, type ModelPrices } from "./services/model-prices.js";
import { TOOL_AUDIENCE } from "./mcp-audience.js";
import { fail, text, type Scope } from "./mcp-common.js";

export const MODEL_PRICES_DESCRIPTION =
  'CEO only: the prices Boss Man read from published price lists that moved by more than 2x and were held, not applied. action "list" shows each held price (model, the price in use, the new price, where it was read). action "apply" (priceProvider, priceModel) puts the new price in use and costs the runs that had no price at it; action "keep" (priceProvider, priceModel) leaves the price in use and does not hold the same figure again. Use the provider and model exactly as "list" gives them (its "provider" and "model" fields). Check the page the price was read from, and the provider\'s own, first: a jump of more than 2x is more often a misreading than a real change.';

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
      },
    },
    async ({ action, priceProvider: provider, priceModel: model }) => {
      const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId))) : [];
      if (me?.role !== "ceo") return fail(TOOL_AUDIENCE.model_prices!.refusal);
      if (action === "list") {
        const held = (await prices.listHeld()).map(priceView);
        return text(held.length ? JSON.stringify(held, null, 2) : "No price is held: every price Boss Man read is in use.");
      }
      if (!provider || !model) return fail(`${action} needs the provider and the model, as "list" gives them.`);
      const out = await prices.decideHeld(provider, model, action);
      return out.ok ? text(out.message) : fail(out.message);
    },
  );
}
