// BOS-5127 (N2): when a Writer is hired in a new Documents or Media company, add the CEO's copy-and-documents line
// once. Existing companies (no purpose) and other purposes are left alone, and the write goes through the agents
// service so the change is kept in the CEO's history like any other instruction edit.
import { and, eq, isNull } from "drizzle-orm";
import { CEO_WRITER_LINE, purposeGetsWriterCeoLine, withTemplateLines } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents as agentsTable, companies } from "../db/schema.js";
import type { agentsService } from "./agents.js";

export async function addWriterCeoLine(
  db: Db,
  updater: Pick<ReturnType<typeof agentsService>, "update">,
  companyId: string,
  hired: { template?: string | null },
): Promise<void> {
  if (hired.template !== "writer") return;
  const [company] = await db.select({ purpose: companies.purpose }).from(companies).where(eq(companies.id, companyId));
  if (!purposeGetsWriterCeoLine(company?.purpose)) return;
  const [ceo] = await db
    .select({ id: agentsTable.id, instructions: agentsTable.instructions })
    .from(agentsTable)
    .where(and(eq(agentsTable.companyId, companyId), eq(agentsTable.role, "ceo"), isNull(agentsTable.retiredAt)));
  if (!ceo) return;
  const lines = (ceo.instructions ?? "").split("\n").map((l) => l.trim());
  if (lines.includes(CEO_WRITER_LINE.trim())) return;
  await updater.update(ceo.id, { instructions: withTemplateLines(ceo.instructions, [CEO_WRITER_LINE]) });
}
