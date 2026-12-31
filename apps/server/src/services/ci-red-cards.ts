// R88 (BOS-4205): the facts for workflow-red-lint.ts. The main-CI watcher (main-ci.ts) holds one entry per failing step
// of main's CI, with the ticket it opened, and drops the entry on the next finished run of that workflow that no longer
// shows the failure. So an entry still held, whose ticket isn't done, is "an open failure ticket with no green run
// since": exactly what an owner card must not send the owner into.
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { parseRepoUrl, ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, projects, tickets } from "../db/schema.js";
import { mainCiHeldFailures } from "./main-ci.js";
import { GITHUB_WORDS, type WorkflowRed } from "./workflow-red-lint.js";

/**
 * The company's open workflow failures, for R88. Undefined when no step is about GitHub's Actions (no read), or nothing
 * is open. Reads each project's watcher record and keeps the entries whose ticket isn't done.
 */
export async function openWorkflowReds(db: Db, companyId: string, steps: readonly string[] | undefined): Promise<WorkflowRed[] | undefined> {
  if (!steps?.some((s) => GITHUB_WORDS.test(s))) return undefined;
  const ps = await db.select({ id: projects.id, repoUrl: projects.repoUrl }).from(projects).where(and(eq(projects.companyId, companyId), isNotNull(projects.repoUrl)));
  // not state: a local of one call.
  const held: Array<Omit<WorkflowRed, "ref" | "title"> & { ticketId: string }> = [];
  for (const p of ps) {
    const addr = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    const repo = addr ? { owner: addr.owner, repo: addr.repo } : null;
    const { failures, hiccups } = await mainCiHeldFailures(db, p.id);
    for (const f of failures) held.push({ ticketId: f.ticketId, workflow: f.workflow, path: f.path ?? null, job: f.job ?? null, step: f.step ?? null, repo });
    for (const h of hiccups) held.push({ ticketId: h.ticketId, workflow: h.workflow, path: h.path ?? null, job: null, step: null, repo });
  }
  if (!held.length) return undefined;
  const rows = await db
    .select({ id: tickets.id, number: tickets.number, title: tickets.title, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.companyId, companyId), inArray(tickets.id, [...new Set(held.map((h) => h.ticketId))]), ne(tickets.systemState, "done")));
  const open = new Map(rows.map((r) => [r.id, r]));
  const out: WorkflowRed[] = [];
  for (const { ticketId, ...h } of held) {
    const t = open.get(ticketId);
    if (t) out.push({ ...h, ref: ticketRef(t.prefix, t.number) ?? `ticket ${t.id}`, title: t.title });
  }
  return out.length ? out : undefined;
}
