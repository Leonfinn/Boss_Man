// The permission judge's agreement report (BOS-379, BOS-3001), owner only: the same numbers `tsx src/judge-report.ts`
// prints, read from the running server so the act level's safety gate can be measured without a shell.
// Read-only: aggregate counts only, never card text, and scoped to the company in the path. Cards the judge settled
// itself are left out of every figure (BOS-339), so act cannot agree with itself.
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { companies } from "../db/schema.js";
import { formatReport, judgeReport } from "../services/judge-report.js";

const Params = z.object({ id: z.string().uuid() });
const Query = z.object({
  days: z.coerce.number().int().min(1).max(366).default(14),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export function judgeReportRoutes(owner: FastifyInstance, db: Db, deps: { now?: () => Date }) {
  owner.get("/api/companies/:id/judge-report", async (req, reply) => {
    const { id } = Params.parse(req.params);
    const q = Query.parse(req.query);
    const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, id));
    if (!c) return reply.code(404).send({ error: "not_found" });
    const now = deps.now ? deps.now() : new Date();
    const to = q.to ?? now;
    const from = q.from ?? new Date(to.getTime() - q.days * 86_400_000);
    if (from >= to) return reply.code(400).send({ error: "bad_range", message: "The start date must be before the end date." });
    const report = await judgeReport(db, { from, to, companyId: id });
    // The text form is what the CLI prints, so a check can compare the two. The JSON is the whole tally.
    return { report, text: formatReport(report) };
  });
}
