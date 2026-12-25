// BOS-3955: recorded check jobs replayed through the real check queue, each job holding a slot for as long as it really ran.
import { eq } from "drizzle-orm";
import type { Db } from "../../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../../src/services/check-queue.js";

export type ReplayJob = { who: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queued: string; started: string | null; finished: string | null };

export async function replayCheckQueue(db: Db, rows: ReplayJob[], slots: number) {
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Replay Co ${slots} ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();
  const q = checkQueue(db);
  await q.setSlots(slots);

  const letters = [...new Set(rows.map((r) => r.who))];
  const ticketByLetter = new Map<string, string>();
  for (let i = 0; i < letters.length; i++) {
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `Job ${letters[i]}`, number: i + 1, assigneeAgentId: dev!.id }).returning();
    ticketByLetter.set(letters[i]!, t!.id);
  }

  type Running = { jobId: string; kind: "merge" | "pre_review"; finishAt: number };
  type QueuedMeta = { jobId: string; kind: "merge" | "pre_review"; queuedAt: number; durMs: number };
  const running: Running[] = [];
  const waiting = new Map<string, QueuedMeta>();
  const startedJobs = new Set<string>();
  const violations: string[] = [];
  let maxWaiting = 0;

  const jobs = rows.map((row, idx) => ({
    idx,
    ticketId: ticketByLetter.get(row.who)!,
    kind: row.kind,
    scope: row.scope,
    queuedAt: Date.parse(row.queued),
    durMs: row.started && row.finished ? Math.max(10, Date.parse(row.finished) - Date.parse(row.started)) : 0,
  })).sort((a, b) => a.queuedAt - b.queuedAt || a.idx - b.idx);

  let nextIdx = 0;
  const claimAt = async (nowMs: number) => {
    const claimed = await q.claimNext(null, new Date(nowMs), co!.id);
    for (const c of claimed) {
      const meta = waiting.get(c.id);
      if (!meta) continue;
      if (meta.kind === "pre_review") {
        const runningMerges = running.filter((r) => r.kind === "merge").length;
        const reservedForQuick = slots >= 2 && runningMerges >= slots - 1;
        const singleSlotStarvedQuick = slots === 1 && nowMs - meta.queuedAt >= QUICK_STARVE_MS;
        if (!reservedForQuick && !singleSlotStarvedQuick) {
          for (const w of waiting.values()) if (w.kind === "merge" && w.queuedAt < meta.queuedAt) violations.push(`pre ${new Date(meta.queuedAt).toISOString()} ahead of merge ${new Date(w.queuedAt).toISOString()} at ${new Date(nowMs).toISOString()}`);
        }
      }
      waiting.delete(c.id);
      startedJobs.add(c.id);
      running.push({ jobId: c.id, kind: meta.kind, finishAt: nowMs + meta.durMs });
    }
    if (waiting.size > maxWaiting) maxWaiting = waiting.size;
  };

  while (nextIdx < jobs.length || running.length > 0) {
    const nextArrival = nextIdx < jobs.length ? jobs[nextIdx]!.queuedAt : Infinity;
    let nextFinish = Infinity;
    for (const r of running) if (r.finishAt < nextFinish) nextFinish = r.finishAt;
    if (nextFinish <= nextArrival) {
      const nowMs = nextFinish;
      for (let i = running.length - 1; i >= 0; i--) {
        if (running[i]!.finishAt <= nowMs) {
          const done = running.splice(i, 1)[0]!;
          await db.update(checkJobs).set({ state: "passed", endedAt: new Date(nowMs) }).where(eq(checkJobs.id, done.jobId));
        }
      }
      await claimAt(nowMs);
    } else {
      const nowMs = nextArrival;
      while (nextIdx < jobs.length && jobs[nextIdx]!.queuedAt <= nowMs) {
        const j = jobs[nextIdx++]!;
        const { job } = await q.enqueue({
          companyId: co!.id,
          projectId: p!.id,
          ticketId: j.ticketId,
          kind: j.kind,
          scope: j.scope,
          commit: `c-${j.idx}`,
          tree: `t-${j.idx}`,
          command: `pnpm test ${j.idx}`,
          priority: 1,
          placeAt: new Date(j.queuedAt),
        });
        waiting.set(job.id, { jobId: job.id, kind: j.kind, queuedAt: j.queuedAt, durMs: j.durMs });
      }
      if (waiting.size > maxWaiting) maxWaiting = waiting.size;
      if (running.length < slots) await claimAt(nowMs);
    }
  }
  const all = await db.select({ id: checkJobs.id, state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.companyId, co!.id));
  const live = all.filter((j) => j.state !== "cancelled");
  return { total: jobs.length, nonCancelled: live.length, unstarted: live.filter((j) => !startedJobs.has(j.id)).length, violations, maxWaiting };
}
