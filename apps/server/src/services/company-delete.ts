// BOS-3869: deleting a company, from the owner's Settings → Delete a company page only (no agent tool or route reaches it).
//
// Order: checks (nothing changes if one fails) → a marker row and a pause → its live runs and checks stopped → the launcher
// removes its runner, guard and folder on the host → one transaction removes the rows. Every step before the transaction is
// safe to repeat, and the transaction is all or nothing, so a delete that stops halfway is finished by "Try again" or on a
// timer / the next server start (resumeAll), from the marker. The company stays paused meanwhile; Resume (or "Keep this
// company") clears the marker and brings it back if the owner changes their mind before the last step. A marker is never
// acted on for a company that is no longer paused, was renamed, or has gained a reason to be refused: every way of backing
// out clears the marker, and a resumed delete re-runs every check.
//
// What goes: every row linked to the company (the database's cascade), plus the rows with no link to it: settings whose key
// holds its id, budget limits on it, its projects or agents, and its id in a check machine's company list. What stays: cost
// rows (with no company, so shared funding limits still count the money: migration 0285), secrets and funding sources (they
// belong to the install), other companies, and history with no link (permission decisions, the secret access log).
import { and, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, budgetPolicies, checkJobs, checkWorkers, companies, costEvents, engagements, notifications, projects, runs, secretGrants, settings } from "../db/schema.js";

export const DELETE_MARK = "company-delete:";
const SLUG_KEY = "runner-slug:";
/** The marker steps, in order. A cancel after PURGE_STEP may have removed the runner on the host, so it is started again. */
const STOP_STEP = "stopping its work";
const PURGE_STEP = "removing its runner and its folder on the server";
const DATA_STEP = "removing its data";
/** Engagement states still in play; a rejected or signed-off engagement is history and goes with either company. */
const OPEN_ENGAGEMENT = ["requested", "countered", "accepted", "in_progress", "delivered"] as const;
/** How long a delete may stay stopped before the owner is told once. */
export const DELETE_STUCK_NOTIFY_MS = 15 * 60_000;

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
export type DeleteMarker = { name: string; startedAt: string; step: string; error: string | null; /** The company's paused state before this delete paused it, so backing out restores it. */ wasPaused?: boolean; /** When the owner was told it is stuck (told once). */ notifiedAt?: string | null };
export type PendingDelete = DeleteMarker & { companyId: string; /** A delete is working on it right now, not stopped. */ running: boolean };
/** `leftOnHost`: this install has no launcher, so a hand-registered runner's container and folder stay on the server. */
export type DeleteResult = { name: string; freedBytes: number; folderLeft: boolean; leftOnHost: boolean };

export function companyDeleteService(
  db: Db,
  deps: {
    /** Removes the company's runner, guard and folder through the launcher (launcher.ts purge). */
    purge: (companyId: string) => Promise<{ slug: string | null; folderRemoved: boolean; freedBytes: number; launcher: boolean }>;
    /** Stops one live run, as the Stop button does. */
    cancelRun: (runId: string, companyId: string) => Promise<unknown>;
    /** Stops one queued or running check job. */
    cancelCheck: (jobId: string, reason: string) => Promise<unknown>;
    /** Tells funding which secret grants the delete cascaded away and which sources the company used or had agents set to pay from, so a no-key source forgets the old account's readings only when its key really changes. */
    grantsRemoved?: (companyId: string, grants: Array<{ secretId: string; companyId: string; envName: string; deployTargetId: string | null }>, usedSourceIds: string[], setSourceIds: string[]) => Promise<unknown> | void;
    log: (msg: string) => void;
    /** Tells the owner once when a delete stays stuck past DELETE_STUCK_NOTIFY_MS. */
    notify?: (n: { companyId: string; title: string; body: string; link: string }) => Promise<unknown>;
    /** Re-read before an irreversible step: a server that lost leadership stops and leaves the marker for the new leader. */
    isLeader?: () => boolean;
    now?: () => Date;
  },
) {
  const now = deps.now ?? (() => new Date());
  // Which companies have a delete reserved or actually running. Different companies may delete side by side (a purge that
  // hangs doesn't hold up others); the short start queue below checks the last-company count against other reservations.
  // shortcut: in-process only; lost on restart, harmless because the marker row and paused state are durable.
  const reserved = new Set<string>();
  // shortcut: in-process only; lost on restart, harmless because no delete runs until resumeAll picks the marker up.
  const active = new Set<string>();
  // shortcut: in-process only; lost on restart, harmless because a back-out is one request that ends with the marker gone.
  const cancelling = new Set<string>();
  // shortcut: in-process only; lost on restart, harmless because the start queue only waits for quick database reads.
  const queued = new Set<string>();
  function isBusy(companyId: string) {
    return active.has(companyId) || queued.has(companyId);
  }
  // Only the check-reserve-mark step is serialised across the install: quick database reads and the marker write, never a purge.
  let startChain: Promise<unknown> = Promise.resolve();
  function withStart<T>(work: () => Promise<T>): Promise<T> {
    const p = startChain.then(work, work);
    startChain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }
  // The final transaction still runs one at a time (two deletes side by side can reach it together), so a single-connection
  // database never sees overlapping transactions and the last-company row locks don't deadlock.
  let txChain: Promise<unknown> = Promise.resolve();
  function withTx<T>(work: () => Promise<T>): Promise<T> {
    const p = txChain.then(work, work);
    txChain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  async function setMarker(companyId: string, m: DeleteMarker) {
    await db.insert(settings).values({ key: `${DELETE_MARK}${companyId}`, value: m }).onConflictDoUpdate({ target: settings.key, set: { value: m } });
  }

  /** Updates an existing marker only: a retry must never write back a marker the owner just cleared, or pause the company again. */
  async function updateMarker(companyId: string, m: DeleteMarker): Promise<boolean> {
    const rows = await db.update(settings).set({ value: m }).where(eq(settings.key, `${DELETE_MARK}${companyId}`)).returning({ key: settings.key });
    return rows.length > 0;
  }

  async function marker(companyId: string): Promise<DeleteMarker | null> {
    const [m] = await db.select().from(settings).where(eq(settings.key, `${DELETE_MARK}${companyId}`));
    return (m?.value as DeleteMarker | undefined) ?? null;
  }

  /** Why this company can't be deleted, or null. Nothing is changed. `locked` is the full company list already locked in a transaction. */
  async function refusalWith(ex: Db, companyId: string, typedName: string | null, locked?: Array<{ id: string; name: string }>): Promise<CompanyDeleteError | null> {
    let name: string;
    let count: number;
    if (locked) {
      const me = locked.find((r) => r.id === companyId);
      if (!me) return new CompanyDeleteError(404, "not_found", "There's no such company.");
      name = me.name;
      count = locked.length;
    } else {
      const [c] = await ex.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId));
      if (!c) return new CompanyDeleteError(404, "not_found", "There's no such company.");
      name = c.name;
      const [{ n } = { n: 0 }] = await ex.select({ n: sql<number>`count(*)::int` }).from(companies);
      // A delete already reserved for another company will take that company away, so account for it here: two deletes
      // can never both pass the last-company check, even while they run side by side.
      count = Number(n) - [...reserved].filter((id) => id !== companyId).length;
    }
    if (typedName !== null && typedName.trim() !== name) return new CompanyDeleteError(400, "name_mismatch", `Type the company's name exactly, "${name}", to delete it.`);
    if (count <= 1) return new CompanyDeleteError(409, "last_company", "This is the only company, so it can't be deleted.");
    const open = await ex
      .select({ title: engagements.title })
      .from(engagements)
      .where(and(or(eq(engagements.requesterCompanyId, companyId), eq(engagements.providerCompanyId, companyId)), inArray(engagements.status, [...OPEN_ENGAGEMENT])));
    if (open.length)
      return new CompanyDeleteError(409, "open_engagements", `It has work open with another company, which deleting it would remove from that company too. Close these first: ${open.map((e) => `"${e.title}"`).join(", ")}.`);
    return null;
  }

  /** Why this company can't be deleted, or null. Nothing is changed. */
  async function refusal(companyId: string, typedName: string): Promise<CompanyDeleteError | null> {
    return refusalWith(db, companyId, typedName);
  }

  /** Before an irreversible step: the marker is still there, the company still paused and named the same, and this server still leads. */
  async function stillWanted(companyId: string, name: string) {
    if (deps.isLeader && !deps.isLeader()) throw new CompanyDeleteError(409, "leadership_lost", "This server is no longer in charge, so the delete will be finished by the server in charge.");
    const [c] = await db.select({ name: companies.name, paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
    const m = await marker(companyId);
    if (!c || !m || !c.paused || c.name !== name) throw new CompanyDeleteError(409, "delete_cancelled", "The delete was cancelled.");
  }

  /** Steps 2 to 5. Throws a CompanyDeleteError naming the step that failed; the marker keeps it for the page and the next start. */
  async function run(companyId: string, m: DeleteMarker): Promise<DeleteResult> {
    let step = STOP_STEP;
    const save = async (patch: Partial<DeleteMarker>) => {
      const cur = await marker(companyId);
      if (!cur) throw new CompanyDeleteError(409, "delete_cancelled", "The delete was cancelled.");
      await db.update(settings).set({ value: { ...cur, step, error: null, ...patch } }).where(eq(settings.key, `${DELETE_MARK}${companyId}`));
    };
    try {
      await save({});
      await db.update(companies).set({ paused: true }).where(eq(companies.id, companyId));
      const live = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.companyId, companyId), isNull(runs.endedAt)));
      // A run that ended between the list and the stop is what we wanted; any other failure still stops the delete.
      for (const r of live) await deps.cancelRun(r.id, companyId).catch((err: unknown) => (err as { status?: number })?.status === 409 ? null : Promise.reject(err));
      const jobs = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.companyId, companyId), inArray(checkJobs.state, ["queued", "running"])));
      for (const j of jobs) await deps.cancelCheck(j.id, "The company is being deleted.");

      step = PURGE_STEP;
      await save({});
      await stillWanted(companyId, m.name);
      const purged = await deps.purge(companyId);
      await stillWanted(companyId, m.name);

      step = DATA_STEP;
      await save({});
      const agentIds = db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId));
      const projectIds = db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, companyId));
      let removedGrants: Array<{ secretId: string; companyId: string; envName: string; deployTargetId: string | null }> = [];
      // Recorded before the cascade removes its runs and clears its cost rows' company, so funding knows which shared
      // sources this company really used (BOS-3869 review), and which its agents were set to pay from (BOS-4715).
      let usedSourceIds: string[] = [];
      let setSourceIds: string[] = [];
      await withTx(() =>
        db.transaction(async (tx) => {
          // Lock every company row and repeat every check here, so two deletes at once can never remove the last company.
          const lockedRows = (await tx.execute(sql`select id, name from companies order by id for update`)) as unknown as { rows: Array<{ id: string; name: string }> };
          const no = await refusalWith(tx as unknown as Db, companyId, m.name, lockedRows.rows);
          if (no) throw no;
          removedGrants = await tx
            .select({ secretId: secretGrants.secretId, companyId: secretGrants.companyId, envName: secretGrants.envName, deployTargetId: secretGrants.deployTargetId })
            .from(secretGrants)
            .where(eq(secretGrants.companyId, companyId));
          const usedByCost = await tx.selectDistinct({ id: costEvents.fundingSourceId }).from(costEvents).where(eq(costEvents.companyId, companyId));
          const usedByRun = await tx.selectDistinct({ id: runs.fundingSourceId }).from(runs).where(eq(runs.companyId, companyId));
          usedSourceIds = [...new Set([...usedByCost, ...usedByRun].map((r) => r.id).filter((id): id is string => id !== null))];
          const setOn = await tx.selectDistinct({ id: agents.fundingSourceId }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
          setSourceIds = setOn.map((r) => r.id).filter((id): id is string => id !== null);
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
        }),
      );
      if (removedGrants.length && deps.grantsRemoved) {
        await Promise.resolve(deps.grantsRemoved(companyId, removedGrants, usedSourceIds, setSourceIds)).catch((err: unknown) => deps.log(`deleting company ${companyId} could not clear funding readings for its removed grants: ${String((err as Error)?.message ?? err)}`));
      }
      deps.log(`company ${companyId} ("${m.name}") deleted by the owner; ${purged.slug ? `runner ${purged.slug} removed, ${purged.freedBytes} bytes freed${purged.folderRemoved ? "" : ", folder left for an older launcher"}` : purged.launcher ? "no launcher runner" : "no launcher; hand-registered runner and folder left on the host"}`);
      return { name: m.name, freedBytes: purged.freedBytes, folderLeft: !purged.folderRemoved, leftOnHost: !purged.launcher };
    } catch (err) {
      // A back-out or a lost leadership leaves the marker as the owner (or the new leader) left it.
      if (err instanceof CompanyDeleteError && (err.code === "delete_cancelled" || err.code === "leadership_lost")) {
        deps.log(`deleting company ${companyId} stopped at "${step}": ${err.message}`);
        throw err;
      }
      const reason = String((err as Error)?.message ?? err).slice(0, 500);
      await save({ error: reason }).catch(() => undefined);
      deps.log(`deleting company ${companyId} stopped at "${step}": ${reason}`);
      await maybeNotify(companyId).catch(() => undefined);
      if (err instanceof CompanyDeleteError) throw err;
      throw new CompanyDeleteError(502, "delete_failed", `Deleting ${m.name} stopped at ${step}: ${reason}`);
    }
  }

  /** Tells the owner once when a delete (stopped, or still running) has been stuck past DELETE_STUCK_NOTIFY_MS. */
  async function maybeNotify(companyId: string) {
    const m = await marker(companyId);
    if (!m || m.notifiedAt || !deps.notify) return;
    const running = isBusy(companyId);
    if (!m.error && !running) return;
    if (now().getTime() - new Date(m.startedAt).getTime() < DELETE_STUCK_NOTIFY_MS) return;
    const state = m.error ? `stopped at "${m.step}": ${m.error}` : `is still running, at "${m.step}"`;
    try {
      await deps.notify({
        companyId,
        title: `Deleting ${m.name} is stuck`,
        body: `Deleting ${m.name} ${state}\n\nThe company is paused. Boss Man keeps trying by itself. Open Settings → Delete a company to try again, or keep the company to cancel the delete.`,
        // No company id in the link: Settings opens this page for whichever company the owner is in, so the paused company
        // is offered as "the other company" rather than hidden as the current one.
        link: "#/settings/delete",
      });
      const cur = await marker(companyId).catch(() => null);
      if (cur) await updateMarker(companyId, { ...cur, notifiedAt: now().toISOString() });
    } catch {
      /* try again on the next pass */
    }
  }

  return {
    refusal,
    isRunning: (companyId: string) => isBusy(companyId),

    /** The owner's delete (and its Try again): checks and reservation in the short start queue, then the steps. */
    async remove(companyId: string, typedName: string): Promise<DeleteResult> {
      let m: DeleteMarker | undefined;
      let claimed = false;
      queued.add(companyId);
      try {
        await withStart(async () => {
          if (reserved.has(companyId) || cancelling.has(companyId))
            throw new CompanyDeleteError(409, "in_progress", "That company is being deleted or kept right now. Try again in a moment.");
          const [c] = await db.select({ name: companies.name, paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
          if (!c) throw new CompanyDeleteError(404, "not_found", "There's no such company.");
          const no = await refusal(companyId, typedName);
          if (no) throw no;
          const prev = await marker(companyId);
          m = {
            name: c.name,
            startedAt: prev?.startedAt ?? now().toISOString(),
            step: prev?.step ?? STOP_STEP,
            error: null,
            wasPaused: prev?.wasPaused ?? c.paused,
            ...(prev?.notifiedAt ? { notifiedAt: prev.notifiedAt } : {}),
          };
          // Create the marker before run() so every later write is an update-only: a retry can never write one back.
          await setMarker(companyId, m);
          reserved.add(companyId);
          active.add(companyId);
          claimed = true;
        });
        return await run(companyId, m!);
      } finally {
        queued.delete(companyId);
        if (claimed) {
          reserved.delete(companyId);
          active.delete(companyId);
        }
      }
    },

    /**
     * Cancels a stopped/scheduled delete because the owner kept the company (Resume, "Keep this company", or a rename), and
     * says whether it was paused before the delete and whether the delete had reached the launcher purge (so the runner may
     * need starting again). Refuses while a delete is reserved or running, and takes the same start queue as a delete, so a
     * retry cannot overlap the back-out. Clears the stored marker; calls `restore` (the paused state) under the same lock.
     */
    async cancelPending(companyId: string, restore?: (wasPaused: boolean | null) => Promise<void>): Promise<{ cleared: boolean; wasPaused: boolean | null; runnerMayBeRemoved: boolean }> {
      // The same short start queue as a delete's check-reserve-mark: a back-out and a retry never overlap.
      return withStart(async () => {
        if (reserved.has(companyId) || cancelling.has(companyId))
          throw new CompanyDeleteError(409, "in_progress", "This company is being deleted right now, so it can't be kept or resumed yet. Wait a moment and try again.");
        cancelling.add(companyId);
        try {
          const m = await marker(companyId);
          if (!m) return { cleared: false, wasPaused: null, runnerMayBeRemoved: false };
          const removed = await db.delete(settings).where(eq(settings.key, `${DELETE_MARK}${companyId}`)).returning({ key: settings.key });
          if (!removed.length) return { cleared: false, wasPaused: null, runnerMayBeRemoved: false };
          // The "Deleting … is stuck" notice belongs to a delete that no longer exists.
          await db.delete(notifications).where(and(eq(notifications.companyId, companyId), eq(notifications.link, "#/settings/delete"), like(notifications.title, "Deleting % is stuck"))).catch(() => undefined);
          const wasPaused = m.wasPaused ?? null;
          if (restore) await restore(wasPaused);
          return { cleared: true, wasPaused, runnerMayBeRemoved: m.step === PURGE_STEP || m.step === DATA_STEP };
        } finally {
          cancelling.delete(companyId);
        }
      });
    },

    /** Deletes that started and didn't finish (or are running), for the page. */
    async pending(): Promise<PendingDelete[]> {
      const rows = await db.select().from(settings).where(like(settings.key, `${DELETE_MARK}%`));
      return rows.map((r) => {
        const companyId = r.key.slice(DELETE_MARK.length);
        return { companyId, ...(r.value as DeleteMarker), running: isBusy(companyId) };
      });
    },

    /**
     * Finishes each delete that stopped halfway, on the retry timer and at server start (leader only). Before an
     * irreversible step it re-reads the marker, the company's paused state and name, and the refusal checks: a company the
     * owner resumed or renamed is never deleted, and the last company or one with open work is refused with the reason kept
     * on the marker. A marker whose company is gone is only cleared (syncAll purges its kept slug). Never throws.
     */
    async resumeAll() {
      const rows = await db
        .select()
        .from(settings)
        .where(like(settings.key, `${DELETE_MARK}%`))
        .catch(() => []);
      const tasks: Promise<unknown>[] = [];
      for (const r of rows) {
        const companyId = r.key.slice(DELETE_MARK.length);
        // Report a stuck delete even while a retry is running: the owner is told after the stated time either way.
        await maybeNotify(companyId).catch(() => undefined);
        if (reserved.has(companyId) || cancelling.has(companyId) || queued.has(companyId)) continue;
        queued.add(companyId);
        tasks.push(
          (async () => {
            let latest: DeleteMarker | null | undefined;
            let claimed = false;
            try {
              // The short start queue reserves the company before any read, so a Resume/Keep/rename can't slip past a retry.
              await withStart(async () => {
                if (reserved.has(companyId) || cancelling.has(companyId)) return;
                let c: { id: string; name: string; paused: boolean } | undefined;
                try {
                  [c] = await db.select({ id: companies.id, name: companies.name, paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
                } catch (err) {
                  // One failed read is not "company gone": keep the marker for the next retry and tell the log.
                  deps.log(`checking company ${companyId} for a stopped delete failed, keeping its marker: ${String((err as Error)?.message ?? err)}`);
                  return;
                }
                if (!c) {
                  await db.delete(settings).where(eq(settings.key, r.key)).catch(() => undefined);
                  return;
                }
                latest = await marker(companyId).catch(() => null);
                if (!latest) return; // the owner backed out while this retry waited its turn
                // Owner resumed it or renamed it since: the marker is void and must not delete the company.
                if (!c.paused || latest.name !== c.name) {
                  await db.delete(settings).where(eq(settings.key, r.key)).catch(() => undefined);
                  latest = null;
                  return;
                }
                const no = await refusalWith(db, companyId, latest.name);
                if (no) {
                  await updateMarker(companyId, { ...latest, error: no.message });
                  latest = null;
                  return;
                }
                reserved.add(companyId);
                active.add(companyId);
                claimed = true;
              });
              if (claimed && latest) await run(companyId, { ...latest, error: null });
            } catch (err) {
              if (err instanceof CompanyDeleteError && (err.code === "in_progress" || err.code === "delete_cancelled" || err.code === "leadership_lost")) return;
              // run() and the refusal above already put the reason on the marker.
            } finally {
              queued.delete(companyId);
              if (claimed) {
                reserved.delete(companyId);
                active.delete(companyId);
              }
            }
            await maybeNotify(companyId).catch(() => undefined);
          })(),
        );
      }
      await Promise.all(tasks);
    },
  };
}
