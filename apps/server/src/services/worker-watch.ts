/**
 * `worker-not-connected` (DR-085, BOS-3246, case D6): a check machine the owner added and turned on that never connects, or that
 * has been offline for more than 10 minutes. Nothing noticed one that never connected: the add flow ends, the machine sits in
 * Settings with "Has not connected yet", and merges queue behind the other machines.
 *
 * Liveness is the connection the server holds now (`online`), not `last_seen_at`: that column is written on the worker's hello
 * and when its socket closes, so a worker that has been connected for days has an old value and is perfectly healthy. A fresh
 * leader counts the 10 minutes from its own start (`sinceStart`), so the reconnect after a restart or a blue/green switch is
 * never a fault.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkWorkers } from "../db/schema.js";
import type { AdapterDetector, Candidate } from "./ledger-types.js";

export const WORKER_GRACE_MS = 10 * 60_000;

export function workerWatchService(db: Db, deps: { online: (id: string) => boolean; /** When this server's background work began (job-heartbeats.ts); the clock for "just restarted". */ sinceStart: () => Date }): AdapterDetector {
  return {
    async find(t, home): Promise<Candidate[]> {
      const out: Candidate[] = [];
      for (const w of await db.select().from(checkWorkers).where(eq(checkWorkers.enabled, true))) {
        if (deps.online(w.id)) continue;
        const never = !w.lastSeenAt;
        // From when the machine counts as late: its creation if it never connected, else when it went offline; but never earlier than this server's own start.
        const since = new Date(Math.max((never ? w.createdAt : w.lastSeenAt!).getTime(), deps.sinceStart().getTime()));
        if (t.getTime() - since.getTime() < WORKER_GRACE_MS) continue;
        out.push({ companyId: home, subject: w.id, ref: { workerId: w.id, name: w.name, never, since: (never ? w.createdAt : w.lastSeenAt!).toISOString() }, startedAt: since, dueAt: new Date(since.getTime() + WORKER_GRACE_MS) });
      }
      return out;
    },

    /** Over when the worker is connected, turned off, or removed. */
    async met(subject): Promise<string | null> {
      const [w] = await db.select({ enabled: checkWorkers.enabled }).from(checkWorkers).where(eq(checkWorkers.id, subject));
      if (!w) return "that check machine was removed";
      if (!w.enabled) return "that check machine was turned off";
      return deps.online(subject) ? "that check machine is connected" : null;
    },
  };
}
