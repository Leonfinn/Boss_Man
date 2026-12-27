// A subscription's shares per company (DR-099, BOS-4675), owner only.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { readFundingShares, saveFundingShares } from "../services/funding-shares.js";

const Params = z.object({ id: z.string().uuid() });
const Body = z.object({
  shares: z.array(
    z.object({
      companyId: z.string().uuid(),
      percent: z.number().int("A share is a whole percentage.").min(0, "A share can't be below 0%.").max(100, "A share can't be over 100%."),
    }),
  ),
  lending: z.boolean().optional(),
});

/** `onSaved` runs before the save is answered, so the card's next read shows its result; it must never throw. */
export function fundingSharesRoutes(owner: FastifyInstance, db: Db, onSaved?: () => Promise<unknown>) {
  owner.get("/api/funding-sources/:id/shares", async (req, reply) => {
    const { id } = Params.parse(req.params);
    return (await readFundingShares(db, id)) ?? reply.code(404).send({ error: "not_found" });
  });

  owner.put("/api/funding-sources/:id/shares", async (req, reply) => {
    const { id } = Params.parse(req.params);
    const stopped = await saveFundingShares(db, id, Body.parse(req.body));
    if (stopped === "not_found") return reply.code(404).send({ error: "not_found" });
    if (stopped) return reply.code(400).send({ error: "invalid_request", message: stopped.problem });
    await onSaved?.();
    return (await readFundingShares(db, id)) ?? reply.code(404).send({ error: "not_found" });
  });
}
