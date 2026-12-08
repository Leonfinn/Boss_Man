// BOS-3869: deleting a company, from the owner's Settings → Delete a company page only (no agent tool or route reaches it).
//
// Order: checks (nothing changes if one fails) → a marker row and a pause → its live runs and checks stopped → the launcher
// removes its runner, guard and folder on the host → one transaction removes the rows. Every step before the transaction is
// safe to repeat, and the transaction is all or nothing, so a delete that stops halfway is finished by "Try again" or by the
// next server start (resumeAll), from the marker. The company stays paused meanwhile; Resume brings it back if the owner
// changes their mind before the last step.
//
// What goes: every row linked to the company (the database's cascade), plus the rows with no link to it: settings whose key
// holds its id, budget limits on it, its projects or agents, and its id in a check machine's company list. What stays: cost
// rows (with no company, so shared funding limits still count the money: migration 0241), secrets and funding sources (they
// belong to the install), other companies, and history with no link (permission decisions, the secret access log).
import { and, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, budgetPolicies, checkJobs, checkWorkers, companies, engagements, projects, runs, settings } from "../db/schema.js";

export const DELETE_MARK = "company-delete:";
const SLUG_KEY = "runner-slug:";
/** Engagement states still in play; a rejected or signed-off engagement is history and goes with either company. */
const OPEN_ENGAGEMENT = ["requested", "countered", "accepted", "in_progress", "delivered"] as const;

export class CompanyDeleteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The marker kept while a delete is under way. `step` names where it is (or where it stopped), in the owner's words. */
export type DeleteMarker = { name: string; startedAt: string; step: string; error: string | null };
export type PendingDelete = DeleteMarker & { companyId: string };
export type DeleteResult = { name: string; freedBytes: number; folderLeft: boolean };

export function companyDeleteService(
  db: Db,
  deps: {
    /** Removes the company's runner, guard and folder through the launcher (launcher.ts purge). */
    purge: (companyId: string) => Promise<{ slug: string | null; folderRemoved: boolean; freedBytes: number }>;
    /** Stops one live run, as the Stop button does. */
    cancelRun: (runId: string, companyId: string) => Promise<unknown>;
    /** Stops one queued or running check job. */
    cancelCheck: (jobId: string, reason: string) => Promise<unknown>;
    log: (msg: string) => void;
    now?: () => Date;
  },
) {
  const now = deps.now ?? (() => new Date());
  // lost on restart, harmless because it only stops two presses of Delete running the same steps at once; the marker row is the real record, and a restart resumes from it.
  const running = new Set<string>();

  async function setMarker(companyId: string, m: DeleteMarker) {
    await db.insert(settings).values({ key: `${DELETE_MARK}${companyId}`, value: m }).onConflictDoUpdate({ target: settings.key, set: { value: m } });
  }

  /** Why this company can't be deleted, or null. Nothing is changed. */
  async function refusal(companyId: string, typedName: string): Promise<CompanyDeleteError | null> {
    const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId));
    if (!c) return new CompanyDeleteError(404, "not_found", "There's no such company.");
    if (typedName.trim() !== c.name) return new CompanyDeleteError(400, "name_mismatch", `Type the company's name exactly, "${c.name}", to delete it.`);
    const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(companies);
    if (Number(n) <= 1) return new CompanyDeleteError(409, "last_company", "This is the only company, so it can't be deleted.");
    const open = await db
      .select({ title: engagements.title })
      .from(engagements)
      .where(and(or(eq(engagements.requesterCompanyId, companyId), eq(engagements.providerCompanyId, companyId)), inArray(engagements.status, [...OPEN_ENGAGEMENT])));
    if (open.length)
      return new CompanyDeleteError(409, "open_engagements", `It has work open with another company, which deleting it would remove from that company too. Close these first: ${open.map((e) => `"${e.title}"`).join(", ")}.`);
    return null;
  }

  /** Steps 2 to 5. Throws a CompanyDeleteError naming the step that failed; the marker keeps it for the page and the next start. */
  async function run(companyId: string, name: string, startedAt: string): Promise<DeleteResult> {
    let step = "stopping its work";
    try {
      await setMarker(companyId, { name, startedAt, step, error: null });
      await db.update(companies).set({ paused: true }).where(eq(companies.id, companyId));
      const live = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.companyId, companyId), isNull(runs.endedAt)));
      // A run that ended between the list and the stop is what we wanted; any other failure still stops the delete.
      for (const r of live) await deps.cancelRun(r.id, companyId).catch((err: unknown) => (err as { status?: number })?.status === 409 ? null : Promise.reject(err));
      const jobs = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.companyId, companyId), inArray(checkJobs.state, ["queued", "running"])));
      for (const j of jobs) await deps.cancelCheck(j.id, "The company is being deleted.");

      step = "removing its runner and its folder on the server";
      await setMarker(companyId, { name, startedAt, step, error: null });
      const purged = await deps.purge(companyId);

      step = "removing its data";
      await setMarker(companyId, { name, startedAt, step, error: null });
      const agentIds = db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId));
      const projectIds = db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, companyId));
      await db.transaction(async (tx) => {
        await tx
          .delete(budgetPolicies)
          .where(
            or(
              and(eq(budgetPolicies.scopeKind, "company"), eq(budgetPolicies.scopeId, companyId)),
              and(eq(budgetPolicies.scopeKind, "project"), inArray(budgetPolicies.scopeId, projectIds)),
              and(eq(budgetPolicies.scopeKind, "agent"), inArray(budgetPolicies.scopeId, agentIds)),
            ),
          );
        await tx
          .update(checkWorkers)
          .set({ companyIds: sql`${checkWorkers.companyIds} - ${companyId}::text` })
          .where(sql`${checkWorkers.companyIds} ? ${companyId}::text`);
        await tx.delete(companies).where(eq(companies.id, companyId));
        // Every setting keyed by the company (runner-slug:, runner-hand:, models:, the marker, …). An older launcher left the
        // folder: the slug is kept, and the launcher sync at the next start purges it for the gone company (launcher.ts syncAll).
        const keep = purged.folderRemoved ? undefined : sql`${settings.key} <> ${`${SLUG_KEY}${companyId}`}`;
        await tx.delete(settings).where(and(like(settings.key, `%${companyId}%`), keep));
      });
      deps.log(`company ${companyId} ("${name}") deleted by the owner; ${purged.slug ? `runner ${purged.slug} removed, ${purged.freedBytes} bytes freed${purged.folderRemoved ? "" : ", folder left for an older launcher"}` : "no launcher runner"}`);
      return { name, freedBytes: purged.freedBytes, folderLeft: !purged.folderRemoved };
    } catch (err) {
      const reason = String((err as Error)?.message ?? err).slice(0, 500);
      await setMarker(companyId, { name, startedAt, step, error: reason }).catch(() => undefined);
      deps.log(`deleting company ${companyId} stopped at "${step}": ${reason}`);
      throw new CompanyDeleteError(502, "delete_failed", `Deleting ${name} stopped at ${step}: ${reason}`);
    }
  }

  async function guarded<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    if (running.has(companyId)) throw new CompanyDeleteError(409, "in_progress", "That company is being deleted already.");
    running.add(companyId);
    try {
      return await work();
    } finally {
      running.delete(companyId);
    }
  }

  async function marker(companyId: string): Promise<DeleteMarker | null> {
    const [m] = await db.select().from(settings).where(eq(settings.key, `${DELETE_MARK}${companyId}`));
    return (m?.value as DeleteMarker | undefined) ?? null;
  }

  return {
    refusal,

    /** The owner's delete (and its Try again): checks, then the steps. */
    async remove(companyId: string, typedName: string): Promise<DeleteResult> {
      const no = await refusal(companyId, typedName);
      if (no) throw no;
      return guarded(companyId, async () => {
        const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId));
        if (!c) throw new CompanyDeleteError(404, "not_found", "There's no such company.");
        return run(companyId, c.name, (await marker(companyId))?.startedAt ?? now().toISOString());
      });
    },

    /** Deletes that started and didn't finish, for the page. */
    async pending(): Promise<PendingDelete[]> {
      const rows = await db.select().from(settings).where(like(settings.key, `${DELETE_MARK}%`));
      return rows.map((r) => ({ companyId: r.key.slice(DELETE_MARK.length), ...(r.value as DeleteMarker) }));
    },

    /**
     * At server start (leader only): finishes each delete that stopped halfway. A company that is still there runs from step 3
     * again (its name was checked when the owner pressed Delete); a marker whose company is gone is only cleared. Never throws.
     */
    async resumeAll() {
      const rows = await db
        .select()
        .from(settings)
        .where(like(settings.key, `${DELETE_MARK}%`))
        .catch(() => []);
      for (const r of rows) {
        const companyId = r.key.slice(DELETE_MARK.length);
        const m = r.value as DeleteMarker;
        const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).catch(() => []);
        if (!c) {
          await db.delete(settings).where(eq(settings.key, r.key)).catch(() => undefined);
          continue;
        }
        await guarded(companyId, () => run(companyId, m.name, m.startedAt)).catch(() => undefined);
      }
    },
  };
}
