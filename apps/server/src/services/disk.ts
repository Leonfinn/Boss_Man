// Workspace clean-up and disk caps (R54). Each runner reports its disk use after its hourly
// clean-up pass. Worktrees of tickets that have been done for a while, or that no longer
// exist, are released (uncommitted work is kept as a patch and the branch stays), and the
// owner hears once a day while a company is over its disk cap.
import { eq, inArray, and, isNull, or, notInArray, ne } from "drizzle-orm";
import { OPENCODE_DB_MAX_BYTES, type DiskReport, type RunnerCommand } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, runners, runs, settings, tickets } from "../db/schema.js";
import { dataHealthService, type DockerDf } from "./data-health.js";

export type DiskLimits = { defaultCapBytes: number; retentionDays: number; warnPercent: number; warnBytes: number };
export const DEFAULT_DISK_LIMITS: DiskLimits = { defaultCapBytes: 20 * 1024 ** 3, retentionDays: 7, warnPercent: 0.1, warnBytes: 5 * 1024 ** 3 };

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ageDays = (ms: number | null) => (ms === null ? "no sessions" : `${(ms / 86_400_000).toFixed(1)} days old`);

/** BOS-4305: a purpose a chat run reports; it has no tools, so its ticket's copy may be freed under it. */
const REPLY_PURPOSE = "reply";
/** BOS-4305: a watch run's origin; it reads only, so a copy may be freed under it too. */
const WATCH_ORIGIN = "ticket watch";

export function diskService(db: Db, deps: { send: (runnerId: string, command: RunnerCommand) => boolean; limits?: Partial<DiskLimits>; now?: () => Date; dockerDf?: () => Promise<DockerDf | null> }) {
  const limits = { ...DEFAULT_DISK_LIMITS, ...deps.limits };
  const now = deps.now ?? (() => new Date());
  const health = dataHealthService(db, { now, dockerDf: deps.dockerDf });

  return {
    limits,

    async onReport(runner: { id: string; companyId: string }, report: DiskReport, at: Date) {
      // BOS-3455: the folder sizes ride on only some reports; a report without them keeps the last ones.
      const diskFolders = report.folders ? { totalBytes: report.totalBytes ?? null, folders: report.folders } : undefined;
      await db.update(runners).set({ diskUsedBytes: report.usedBytes, diskCheckedAt: at, diskFolders }).where(eq(runners.id, runner.id));

      // Release worktrees whose ticket is long done, or gone.
      const ids = report.tickets.map((t) => t.ticketId);
      const known = ids.length
        ? await db.select({ id: tickets.id, companyId: tickets.companyId, state: tickets.systemState, lastActivityAt: tickets.lastActivityAt }).from(tickets).where(inArray(tickets.id, ids))
        : [];
      const byId = new Map(known.map((t) => [t.id, t]));
      // BOS-4305: a ticket a run is still working keeps its copy; deleting it would break the run's working folder.
      const busy = new Set(
        (ids.length
          ? await db
              .select({ ticketId: runs.ticketId })
              .from(runs)
              .where(and(inArray(runs.ticketId, ids), isNull(runs.endedAt), or(isNull(runs.purpose), notInArray(runs.purpose, ["chat", REPLY_PURPOSE])), or(isNull(runs.origin), ne(runs.origin, WATCH_ORIGIN))))
          : []
        ).flatMap((r) => (r.ticketId ? [r.ticketId] : [])),
      );
      const cutoff = now().getTime() - limits.retentionDays * 86_400_000;
      const released: string[] = [];
      for (const w of report.tickets) {
        const t = byId.get(w.ticketId);
        // A ticket of another company is never touched: the report doesn't get to choose.
        if (t && t.companyId !== runner.companyId) continue;
        if (t && !(t.state === "done" && t.lastActivityAt.getTime() < cutoff)) continue;
        if (busy.has(w.ticketId)) continue;
        if (deps.send(runner.id, { type: "workspace.release", projectId: w.projectId, ticketId: w.ticketId })) released.push(w.ticketId);
      }

      const [company] = await db.select({ name: companies.name, cap: companies.diskCapBytes }).from(companies).where(eq(companies.id, runner.companyId));
      const cap = company?.cap ?? limits.defaultCapBytes;
      let alerted = false;
      if (company && report.usedBytes > cap) {
        const biggest = [...report.tickets]
          .filter((t) => !released.includes(t.ticketId))
          .sort((a, b) => b.bytes - a.bytes)
          .slice(0, 3);
        const titles = biggest.length ? await db.select({ id: tickets.id, title: tickets.title }).from(tickets).where(inArray(tickets.id, biggest.map((b) => b.ticketId))) : [];
        const named = biggest.map((b) => `"${titles.find((t) => t.id === b.ticketId)?.title ?? b.ticketId}" (${gb(b.bytes)})`);
        const rows = await db
          .insert(decisions)
          .values({
            companyId: runner.companyId,
            kind: "question",
            question:
              `${company.name}'s workspaces use ${gb(report.usedBytes)}, over its ${gb(cap)} disk cap.` +
              (named.length ? ` The biggest ticket workspaces are ${named.join(", ")}.` : "") +
              ` This is a warning: nothing is stopped by it. To raise it, open Settings → Server and runner → Runner → Workspace disk and set "Most disk to use (GB)" higher than its current ${gb(cap)}; it takes effect at the next hourly clean-up.` +
              ` Otherwise, finish or cancel tickets; the working files of tickets done more than ${limits.retentionDays} days ago are removed automatically.`,
            options: ["Got it"],
            recommendedOption: "Got it",
            // Once a day at most.
            dedupeKey: `disk:${runner.companyId}:${at.toISOString().slice(0, 10)}`,
            context: { type: "question" },
          })
          .onConflictDoNothing()
          .returning({ id: decisions.id });
        alerted = rows.length > 0;
      }
      // BOS-2182: the host's disk, not the cap. Warn below 10% free or 5 GB (the runner's own levels, via env), once a day.
      let lowSpaceAlerted = false;
      if (company && report.freeBytes !== undefined && report.totalBytes !== undefined && report.totalBytes > 0) {
        const warnAt = Math.max(report.totalBytes * limits.warnPercent, limits.warnBytes);
        if (report.freeBytes < warnAt) {
          const users: { label: string; bytes: number }[] = [
            ...report.tickets.map((t) => ({ label: `ticket workspace ${t.ticketId.slice(0, 8)}`, bytes: t.bytes })),
            ...report.repos.map((r) => ({ label: `shared repo ${r.projectId.slice(0, 8)}`, bytes: r.bytes })),
            ...(report.scratch ?? []).map((s) => ({ label: `kept scratch of ticket ${s.ticketId.slice(0, 8)}`, bytes: s.bytes })),
          ]
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, 3);
          const mb = Math.floor(report.freeBytes / 1024 ** 2);
          const rows = await db
            .insert(decisions)
            .values({
              companyId: runner.companyId,
              kind: "question",
              question:
                `The runner's disk is running low: ${mb < 1024 ? `${mb} MB` : gb(report.freeBytes)} free of ${gb(report.totalBytes)}.` +
                (users.length ? ` Of Boss Man's own files, the biggest are ${users.map((u) => `${u.label} (${gb(u.bytes)})`).join(", ")}.` : "") +
                (report.holding ? ` New agent runs and checks are being held now (running ones carry on); they start again by itself once space is free.` : ` If it falls under the floor (1 GB by default), the runner holds new agent runs and checks (running ones carry on) and starts them again by itself once space is free.`) +
                ` Free space on the host's disk (old Docker images, logs or other files) and it recovers with nothing to press.`,
              options: ["Got it"],
              recommendedOption: "Got it",
              dedupeKey: `diskfree:${runner.companyId}:${at.toISOString().slice(0, 10)}`,
              context: { type: "question" },
            })
            .onConflictDoNothing()
            .returning({ id: decisions.id });
          lowSpaceAlerted = rows.length > 0;
        }
      }
      // BOS-4049: keep the runner's per-database OpenCode readings so future checks need no owner paste,
      // and alert once a day if any database exceeds 10 GB or fails pruning twice in a row.
      let opencodeOverCapAlerted = false;
      let opencodePruneFailAlerted = false;
      if (report.opencodeDatabases) {
        const key = `opencode_dbs:${runner.id}`;
        const value = { checkedAt: at.toISOString(), databases: report.opencodeDatabases };
        await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });

        const overCap = report.opencodeDatabases.filter((d) => d.bytes > OPENCODE_DB_MAX_BYTES).sort((a, b) => b.bytes - a.bytes);
        const failing = report.opencodeDatabases.filter((d) => (d.consecutiveFailures ?? 0) >= 2).sort((a, b) => (b.consecutiveFailures ?? 0) - (a.consecutiveFailures ?? 0));
        if (company && (overCap.length || failing.length)) {
          const agentUuids = [...new Set([...overCap, ...failing].map((d) => d.agentId).filter((id): id is string => !!id && UUID_RE.test(id)))];
          const agentRows = agentUuids.length
            ? await db
                .select({ id: agents.id, name: agents.name })
                .from(agents)
                .where(and(eq(agents.companyId, runner.companyId), inArray(agents.id, agentUuids)))
            : [];
          const nameOf = (agentId: string | null) => {
            if (!agentId) return "the runner";
            return agentRows.find((a) => a.id === agentId)?.name ?? agentId;
          };

          if (overCap.length) {
            const totalBytes = report.opencodeDatabases.reduce((sum, d) => sum + d.bytes, 0);
            const listed = overCap
              .slice(0, 5)
              .map((d) => `${nameOf(d.agentId)} (${gb(d.bytes)}, ${d.sessions} sessions, oldest ${ageDays(d.oldestSessionAgeMs)})`);
            const rows = await db
              .insert(decisions)
              .values({
                companyId: runner.companyId,
                kind: "question",
                tier: "owner",
                question:
                  `${company.name} has ${overCap.length === 1 ? "an OpenCode history database" : `${overCap.length} OpenCode history databases`} over the ${gb(OPENCODE_DB_MAX_BYTES)} cap: ${listed.join(", ")}` +
                  ` (${gb(totalBytes)} across ${report.opencodeDatabases.length} database${report.opencodeDatabases.length === 1 ? "" : "s"} in all).` +
                  ` This is a warning: nothing is stopped by it. The runner's hourly clean-up trims the oldest idle sessions automatically; if a database stays over ${gb(OPENCODE_DB_MAX_BYTES)}, check free disk space under Settings → Server and runner → Updates → Server health and runner status under Settings → Server and runner → Runner.`,
                options: ["Got it"],
                recommendedOption: "Got it",
                dedupeKey: `opencode-db-cap:${runner.companyId}:${at.toISOString().slice(0, 10)}`,
                context: { type: "question" },
              })
              .onConflictDoNothing()
              .returning({ id: decisions.id });
            opencodeOverCapAlerted = rows.length > 0;
          }

          if (failing.length) {
            const listed = failing
              .slice(0, 5)
              .map((d) => `${nameOf(d.agentId)} (${d.consecutiveFailures} passes in a row${d.lastFailure ? `: ${d.lastFailure}` : ""})`);
            const rows = await db
              .insert(decisions)
              .values({
                companyId: runner.companyId,
                kind: "question",
                tier: "owner",
                question:
                  `${company.name}'s hourly OpenCode history clean-up has failed on consecutive passes for ${listed.join("; ")}.` +
                  ` This is a warning: runs carry on, but old OpenCode sessions are not being removed on those database(s) until the error clears. Check free disk space under Settings → Server and runner → Updates → Server health and runner status under Settings → Server and runner → Runner.`,
                options: ["Got it"],
                recommendedOption: "Got it",
                dedupeKey: `opencode-prune-fail:${runner.companyId}:${at.toISOString().slice(0, 10)}`,
                context: { type: "question" },
              })
              .onConflictDoNothing()
              .returning({ id: decisions.id });
            opencodePruneFailAlerted = rows.length > 0;
          }
        }
      }
      // BOS-2380: the server's own disk and database size ride on this hourly pass; one notice a day, and a failure here never fails the report.
      await health.checkWarnings().catch((err) => console.error("[data-health] check failed:", err instanceof Error ? err.message : err));
      return { released, alerted, capBytes: cap, lowSpaceAlerted, opencodeOverCapAlerted, opencodePruneFailAlerted };
    },
  };
}
