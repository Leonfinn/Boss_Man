// Workspace clean-up and disk caps (R54). Each runner reports its disk use after its hourly
// clean-up pass. Worktrees of finished tickets gone quiet, of merged tickets being watched, or of
// tickets that no longer exist, are released (uncommitted work is kept as a patch and the branch
// stays), and the owner hears once a day while a company is over its disk cap.
import { and, eq, gte, inArray, isNotNull, isNull, like, or } from "drizzle-orm";
import { OPENCODE_DB_MAX_BYTES, SCRATCH_TICKET_CEILING_BYTES, SCRATCH_TOTAL_CEILING_BYTES, summariseOpencodeDatabases, type DiskReport, type RunnerCommand } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, projects, runners, runs, settings, tickets } from "../db/schema.js";
import { releaseAnsweredKey, REPEAT_AFTER_MS } from "./card-keys.js";
import { closeClearedCard } from "./card-validity.js";
import { dataHealthService, type BackupsReport, type DockerDf } from "./data-health.js";

/**
 * BOS-3938: `releaseMerged` frees the working copy of a finished ticket (merged or not, BOS-5007) or a merged, watching one once
 * nothing has touched it for `mergedGraceMs` (the copy is made again from its kept branch if the ticket is woken; only a watching
 * ticket's scratch is kept for it). It also frees a finished no-code ticket's folder. Off with
 * BOSSMAN_RELEASE_MERGED_WORKSPACES=0 (docs/29-tune-and-troubleshoot.md).
 */
export type DiskLimits = { defaultCapBytes: number; retentionDays: number; warnPercent: number; warnBytes: number; releaseMerged: boolean; mergedGraceMs: number };
export const DEFAULT_DISK_LIMITS: DiskLimits = { defaultCapBytes: 20 * 1024 ** 3, retentionDays: 7, warnPercent: 0.1, warnBytes: 5 * 1024 ** 3, releaseMerged: true, mergedGraceMs: 6 * 3_600_000 };
/** BOS-4561: how many of a company's own ticket copy sizes server_status lists (the biggest ones). */
export const WORKSPACE_DISK_TICKET_LIMIT = 50;

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ageDays = (ms: number | null) => (ms === null ? "no sessions" : `${(ms / 86_400_000).toFixed(1)} days old`);
// BOS-4911: two runners share a disk when their reported disk totals match within the same 2% tolerance foldersOnThisDisk uses.
const SAME_DISK_TOLERANCE = 0.02;
const SCRATCH_FRESH_MS = 3 * 86_400_000;
const DISK_TOTAL_PREFIX = "runner_disk_total:";

function sameDisk(a: number | null | undefined, b: number | null | undefined): boolean {
  if (!a || !b || a <= 0 || b <= 0) return false;
  return Math.abs(a - b) / Math.max(a, b) <= SAME_DISK_TOLERANCE;
}

/** BOS-4911: resolve scratch folder owners only within one company, so a disk alert card can never leak another company's tickets or agents. */
async function companyScratchNames(db: Db, ids: string[], companyId: string): Promise<Map<string, { name: string; isTicket: boolean }>> {
  if (!ids.length) return new Map();
  const titled = await db.select({ id: tickets.id, title: tickets.title }).from(tickets).where(and(inArray(tickets.id, ids), eq(tickets.companyId, companyId)));
  const people = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(inArray(agents.id, ids), eq(agents.companyId, companyId)));
  return new Map<string, { name: string; isTicket: boolean }>([
    ...titled.map((t): [string, { name: string; isTicket: boolean }] => [t.id, { name: t.title, isTicket: true }]),
    ...people.map((a): [string, { name: string; isTicket: boolean }] => [a.id, { name: `${a.name}'s runs with no ticket`, isTicket: false }]),
  ]);
}

type OpencodePruneFailureStep = "reclaim" | "remove" | "unknown";

/** BOS-4660: the runner records the first failure reason per database; tell the space-return step from removal. */
function pruneFailureStep(lastFailure: string | undefined): OpencodePruneFailureStep {
  if (!lastFailure) return "unknown";
  if (/^(?:couldn't reclaim space\b|VACUUM killed after |not enough free disk for VACUUM\b)/.test(lastFailure)) return "reclaim";
  if (/^(?:couldn't list sessions\b|couldn't delete |unexpected output listing sessions\b|backup failed or not enough free disk\b|database path is not a regular file or real folder\b|agent kept running\b)/.test(lastFailure)) return "remove";
  return "unknown";
}

export function diskService(db: Db, deps: { send: (runnerId: string, command: RunnerCommand) => boolean; limits?: Partial<DiskLimits>; now?: () => Date; dockerDf?: () => Promise<DockerDf | null>; backupsReport?: () => Promise<BackupsReport | null> }) {
  const limits = { ...DEFAULT_DISK_LIMITS, ...deps.limits };
  const now = deps.now ?? (() => new Date());
  const health = dataHealthService(db, { now, dockerDf: deps.dockerDf, backupsReport: deps.backupsReport });
  const withOpenRun = async (ids: string[]) =>
    new Set(ids.length ? (await db.select({ ticketId: runs.ticketId }).from(runs).where(and(inArray(runs.ticketId, ids), isNull(runs.endedAt)))).map((r) => r.ticketId) : []);

  return {
    limits,

    async onReport(runner: { id: string; companyId: string }, report: DiskReport, at: Date) {
      // Release worktrees whose ticket is long done, or gone.
      const ids = report.tickets.map((t) => t.ticketId);
      const known = ids.length
        ? await db.select({ id: tickets.id, companyId: tickets.companyId, state: tickets.systemState, lastActivityAt: tickets.lastActivityAt, mergedAt: tickets.mergedAt }).from(tickets).where(inArray(tickets.id, ids))
        : [];
      const byId = new Map(known.map((t) => [t.id, t]));

      // BOS-3455, BOS-3475: the folder sizes ride on only some reports; a report without them keeps the last ones.
      // The summary is said on the Runner working data line, so it counts only agents' own databases (in their homes there);
      // the runner's own database (agentId null) is in the OpenCode run history folder.
      const agentDatabases = (report.opencodeDatabases ?? []).filter((d) => d.agentId !== null);
      const opencodeSummary = agentDatabases.length ? summariseOpencodeDatabases(agentDatabases) : undefined;
      const diskFolders = report.folders ? { totalBytes: report.totalBytes ?? null, folders: report.folders, foldersReadAt: at.toISOString(), ...(opencodeSummary ? { opencodeDatabases: opencodeSummary } : {}) } : undefined;
      // BOS-4051: each ticket's kept scratch size, so a run on a ticket over the ceiling is told how big its folder is. A report
      // from an older runner has none and keeps the last ones.
      const diskScratch = report.scratch ? report.scratch.map((s) => ({ ticketId: s.ticketId, bytes: s.bytes })) : undefined;
      // BOS-4561: keep the company's own ticket copy sizes only; a report doesn't get to choose another company's tickets.
      const ownTickets = report.tickets
        .filter((t) => byId.get(t.ticketId)?.companyId === runner.companyId)
        .sort((a, b) => b.bytes - a.bytes);
      const diskTickets = { total: ownTickets.length, tickets: ownTickets.slice(0, WORKSPACE_DISK_TICKET_LIMIT).map(({ ticketId, bytes }) => ({ ticketId, bytes })) };
      await db.update(runners).set({ diskUsedBytes: report.usedBytes, diskCheckedAt: at, diskFolders, diskTickets, ...(diskScratch ? { diskScratch } : {}) }).where(eq(runners.id, runner.id));
      // BOS-4911: keep each runner's reported disk total even on reports without folder walks, so runners sharing a disk can be grouped immediately.
      if (report.totalBytes && report.totalBytes > 0) {
        const key = `${DISK_TOTAL_PREFIX}${runner.id}`;
        const value = { totalBytes: report.totalBytes, at: at.toISOString() };
        await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      }
      // BOS-3938, BOS-4305: a ticket with a run still going, of any kind, keeps its copy, whatever else is true of it:
      // deleting it would break the run's working folder. The next hourly pass frees it.
      const busy = await withOpenRun(ids);
      const cutoff = now().getTime() - limits.retentionDays * 86_400_000;
      const mergedCutoff = now().getTime() - limits.mergedGraceMs;
      // BOS-3938: only a runner that sends storeBytes (built with BOS-3938) honours keepScratch; an older one would drop a
      // quiet ticket's scratch during the release itself, so a report without it frees no copy early.
      const runnerKeepsScratch = report.storeBytes !== undefined;
      // BOS-5007: a finished ticket needs no merge: one closed unmerged, or whose copy came back, would else wait the week.
      const quietFree = new Set(limits.releaseMerged && runnerKeepsScratch ? known.filter((t) => t.companyId === runner.companyId && t.lastActivityAt.getTime() < mergedCutoff && (t.state === "done" || (t.state === "watching" && t.mergedAt && t.mergedAt.getTime() < mergedCutoff))).map((t) => t.id) : []);
      const released: string[] = [];
      for (const w of report.tickets) {
        const t = byId.get(w.ticketId);
        // A ticket of another company is never touched: the report doesn't get to choose.
        if (t && t.companyId !== runner.companyId) continue;
        if (busy.has(w.ticketId)) continue;
        const long = t && t.state === "done" && t.lastActivityAt.getTime() < cutoff;
        if (t && !long && !quietFree.has(w.ticketId)) continue;
        // Only a watching ticket still needs its scratch.
        const keepScratch = t?.state === "watching";
        if (deps.send(runner.id, { type: "workspace.release", projectId: w.projectId, ticketId: w.ticketId, ...(keepScratch ? { keepScratch: true } : {}) })) released.push(w.ticketId);
      }

      // BOS-4774: a done ticket's folder with no copy left can still carry a keep marker. A release without keepScratch
      // drops it, so the runner's 6-hour rule applies again; it is sent each pass until the folder has gone. In a project
      // with no repo, only a folder the runner reports as noCheckout is asked for (BOS-5007), after the quiet spell, unless releaseMerged is off.
      const copies = new Set(ids);
      const loose = (report.scratch ?? []).filter((s) => !copies.has(s.ticketId));
      const marked = new Set(loose.filter((s) => s.noCheckout).map((s) => s.ticketId));
      const done = loose.length
        ? await db
            .select({ id: tickets.id, projectId: tickets.projectId, repoUrl: projects.repoUrl, lastActivityAt: tickets.lastActivityAt })
            .from(tickets)
            .innerJoin(projects, eq(projects.id, tickets.projectId))
            .where(and(inArray(tickets.id, loose.map((s) => s.ticketId)), eq(tickets.companyId, runner.companyId), eq(tickets.systemState, "done")))
        : [];
      const finished = done.filter((t) => t.repoUrl !== null || (limits.releaseMerged && marked.has(t.id) && t.lastActivityAt.getTime() < mergedCutoff));
      const stillRunning = await withOpenRun(finished.map((t) => t.id));
      for (const t of finished) {
        if (!stillRunning.has(t.id)) deps.send(runner.id, { type: "workspace.release", projectId: t.projectId, ticketId: t.id });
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
              (report.storeOnOtherDisk ? ` The shared package store is on a different disk from the ticket workspaces, so each workspace holds its own full copy of its packages (about 1 GB); keeping the store on the workspaces disk shrinks every one.` : "") +
              ` This is a warning: nothing is stopped by it. To raise it, open Settings → Server and runner → Runner → Workspace disk and set "Most disk to use (GB)" higher than its current ${gb(cap)}; it takes effect at the next hourly clean-up.` +
              ` Otherwise, finish or cancel tickets: their working files are then cleared automatically, usually within a day and sometimes after about a week.`,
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
      // BOS-4051, BOS-4911: all kept scratch across runners sharing a disk over the ceiling raises one disk alert card for
      // that disk, once a day and never beside one still open (even when one runner on its own is under the ceiling). Nothing
      // is deleted for it: a live ticket's proofs live in its scratch, and the agent is told its own folder is over the
      // per-ticket ceiling. When multiple companies share a disk, the card goes to the company holding the most scratch and
      // names only that company's own folders (never another company's tickets or names).
      let scratchAlerted = false;
      if (company && diskScratch) {
        const freshSince = new Date(at.getTime() - SCRATCH_FRESH_MS);
        const recentRunners = await db
          .select({ id: runners.id, companyId: runners.companyId, diskScratch: runners.diskScratch, diskFolders: runners.diskFolders })
          .from(runners)
          .where(and(isNotNull(runners.diskScratch), gte(runners.diskCheckedAt, freshSince)));
        const totalRows = await db.select({ key: settings.key, value: settings.value }).from(settings).where(like(settings.key, `${DISK_TOTAL_PREFIX}%`));
        const savedTotals = new Map<string, number>();
        for (const row of totalRows) {
          const t = (row.value as { totalBytes?: unknown } | null | undefined)?.totalBytes;
          if (typeof t === "number" && t > 0) savedTotals.set(row.key.slice(DISK_TOTAL_PREFIX.length), t);
        }
        const diskTotalOf = (r: { id: string; diskFolders: { totalBytes: number | null } | null }) => {
          if (r.id === runner.id && report.totalBytes && report.totalBytes > 0) return report.totalBytes;
          const saved = savedTotals.get(r.id);
          if (saved && saved > 0) return saved;
          const fromFolders = r.diskFolders?.totalBytes ?? null;
          return fromFolders && fromFolders > 0 ? fromFolders : null;
        };
        const selfRow = recentRunners.find((r) => r.id === runner.id) ?? { id: runner.id, companyId: runner.companyId, diskScratch, diskFolders: diskFolders ?? null };
        const myDiskTotal = diskTotalOf(selfRow);
        const group = recentRunners
          .filter((r) => r.id === runner.id || sameDisk(myDiskTotal, diskTotalOf(r)))
          .map((r) => ({
            id: r.id,
            companyId: r.companyId,
            scratch: r.diskScratch ?? [],
            total: (r.diskScratch ?? []).reduce((a, s) => a + s.bytes, 0),
          }));
        if (!group.some((r) => r.id === runner.id)) {
          group.push({ id: runner.id, companyId: runner.companyId, scratch: diskScratch, total: diskScratch.reduce((a, s) => a + s.bytes, 0) });
        }
        const scratchTotal = group.reduce((a, r) => a + r.total, 0);
        if (scratchTotal > SCRATCH_TOTAL_CEILING_BYTES) {
          const day = at.toISOString().slice(0, 10);
          const groupCompanyIds = [...new Set(group.map((r) => r.companyId))];
          const hasOpenOrToday =
            (
              await db
                .select({ id: decisions.id })
                .from(decisions)
                .where(
                  and(
                    inArray(decisions.companyId, groupCompanyIds),
                    or(
                      and(eq(decisions.status, "open"), like(decisions.dedupeKey, "scratch:%")),
                      like(decisions.dedupeKey, `scratch:%:${day}`),
                    ),
                  ),
                )
                .limit(1)
            ).length > 0;
          if (!hasOpenOrToday) {
            const target = [...group].sort((a, b) => b.total - a.total || a.companyId.localeCompare(b.companyId))[0]!;
            const targetCompany =
              target.companyId === runner.companyId
                ? company
                : (await db.select({ name: companies.name, cap: companies.diskCapBytes }).from(companies).where(eq(companies.id, target.companyId)))[0];
            if (targetCompany) {
              const biggest = [...target.scratch].filter((s) => s.bytes > 0).sort((a, b) => b.bytes - a.bytes).slice(0, 2);
              const named = await companyScratchNames(db, biggest.map((b) => b.ticketId), target.companyId);
              const names = biggest.map((b) => {
                const who = named.get(b.ticketId);
                return `${who?.isTicket ? `"${who.name}"` : (who?.name ?? b.ticketId)} (${gb(b.bytes)})`;
              });
              const sharedDisk = group.length > 1 && scratchTotal > target.total;
              const lead = sharedDisk
                ? `Kept working files (proofs and check logs) across the ${group.length} runners on this disk take ${gb(scratchTotal)}, and should stay under ${gb(SCRATCH_TOTAL_CEILING_BYTES)} (${gb(target.total)} on ${targetCompany.name}'s runner).`
                : `Kept working files (proofs and check logs) on the runner take ${gb(scratchTotal)}, and should stay under ${gb(SCRATCH_TOTAL_CEILING_BYTES)}.`;
              const biggestLine = names.length
                ? sharedDisk
                  ? ` The biggest in ${targetCompany.name} belong to ${names.join(" and ")}.`
                  : ` The biggest belong to ${names.join(" and ")}.`
                : "";
              const rows = await db
                .insert(decisions)
                .values({
                  companyId: target.companyId,
                  kind: "question",
                  question:
                    lead +
                    biggestLine +
                    ` When one folder is over ${gb(SCRATCH_TICKET_CEILING_BYTES)}, the agent working in it is asked on its next run to delete what it no longer needs.` +
                    ` A finished or cancelled ticket's files are cleared automatically, usually within a day, and any ticket's kept files are cleared after a week without a change. To free space sooner, finish or cancel tickets.`,
                  options: ["Got it"],
                  recommendedOption: "Got it",
                  // Once a day at most.
                  dedupeKey: `scratch:${target.companyId}:${day}`,
                  context: { type: "question" },
                })
                .onConflictDoNothing()
                .returning({ id: decisions.id });
              scratchAlerted = rows.length > 0;
            }
          }
        }
      }
      // BOS-2182: the host's disk, not the cap. Warn below 10% free or 5 GB (the runner's own levels, via env), once a day.
      let lowSpaceAlerted = false;
      if (company && report.freeBytes !== undefined && report.totalBytes !== undefined && report.totalBytes > 0) {
        const warnAt = Math.max(report.totalBytes * limits.warnPercent, limits.warnBytes);
        // BOS-4788: one key per runner, not per day, so space that is freed and runs out again the same day is news.
        const low = `diskfree:${runner.companyId}:${runner.id}`;
        // Runs being held is worse news than low space, so an open "low" card must not swallow it.
        const held = `${low}:held`;
        const key = report.holding ? held : low;
        // A margin above the level, so free space hovering on it doesn't raise a card each time it crosses.
        if (report.freeBytes >= warnAt * 1.1) {
          await closeClearedCard(db, low, "the runner's disk has space again", { now });
          await closeClearedCard(db, held, "the runner's disk has space again", { now });
        }
        if (report.freeBytes < warnAt) {
          await releaseAnsweredKey(db, key, REPEAT_AFTER_MS, at);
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
              dedupeKey: key,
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
      let opencodeTotalOverAlerted = false;
      if (report.opencodeDatabases) {
        const key = `opencode_dbs:${runner.id}`;
        const value = { checkedAt: at.toISOString(), databases: report.opencodeDatabases };
        await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });

        const totalBytes = report.opencodeDatabases.reduce((sum, d) => sum + d.bytes, 0);
        // BOS-4776: use the runner's configured total limit and only warn after a clean-up pass settled without
        // pending deferrals; an older runner that doesn't report them gets no total warning.
        const totalLimitBytes = report.opencodeTotalMaxBytes;
        const totalOver =
          report.opencodeDatabases.length > 0 &&
          totalLimitBytes !== undefined &&
          totalLimitBytes > 0 &&
          report.opencodeTotalSettled === true &&
          totalBytes > totalLimitBytes;
        const largest = [...report.opencodeDatabases].sort((a, b) => b.bytes - a.bytes).slice(0, 5);
        const damaged = report.opencodeDatabases.filter((d) => d.lastFailure || (d.consecutiveFailures ?? 0) > 0).sort((a, b) => b.bytes - a.bytes).slice(0, 5);
        const overCap = report.opencodeDatabases.filter((d) => d.bytes > OPENCODE_DB_MAX_BYTES).sort((a, b) => b.bytes - a.bytes);
        const failing = report.opencodeDatabases.filter((d) => (d.consecutiveFailures ?? 0) >= 2).sort((a, b) => (b.consecutiveFailures ?? 0) - (a.consecutiveFailures ?? 0));
        if (company && (overCap.length || failing.length || totalOver)) {
          const agentUuids = [...new Set([...overCap, ...failing, ...largest, ...damaged].map((d) => d.agentId).filter((id): id is string => !!id && UUID_RE.test(id)))];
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

          if (totalOver) {
            const listed = largest.map((d) => `${nameOf(d.agentId)} (${gb(d.bytes)})`);
            const damagedList = damaged.map((d) => `${nameOf(d.agentId)} (${gb(d.bytes)}${d.lastFailure ? `, ${d.lastFailure}` : ""})`);
            const damagedNote = damagedList.length
              ? ` Databases whose clean-up failed are counted at their full size but left out of the trimming other databases make up for: ${damagedList.join(", ")}.`
              : "";
            const rows = await db
              .insert(decisions)
              .values({
                companyId: runner.companyId,
                kind: "question",
                tier: "owner",
                question:
                  `${company.name}'s OpenCode history databases hold ${gb(totalBytes)} together across ${report.opencodeDatabases.length} database${report.opencodeDatabases.length === 1 ? "" : "s"}, over the ${gb(totalLimitBytes!)} total limit. The largest are ${listed.join(", ")}.${damagedNote}` +
                  ` This is a warning: nothing is stopped by it. The runner's hourly clean-up deletes the oldest sessions across all databases, but never a session in use or touched in the last 24 hours, and stops deleting once the total is near the limit. If the total is still over after a clean-up pass you get this card at most once a day.` +
                  ` To keep less history, lower BOSSMAN_OPENCODE_SESSION_DAYS in your runner settings; otherwise nothing needs doing while the hourly clean-up keeps trying, unless the clean-up failures listed above persist (then the clean-up failure warning names what to check under Settings → Server and runner → Updates → Server health).`,
                options: ["Got it"],
                recommendedOption: "Got it",
                dedupeKey: `opencode-total-over:${runner.companyId}:${at.toISOString().slice(0, 10)}`,
                context: { type: "question" },
              })
              .onConflictDoNothing()
              .returning({ id: decisions.id });
            opencodeTotalOverAlerted = rows.length > 0;
          }

          if (overCap.length) {
            const listed = overCap
              .slice(0, 5)
              .map((d) => `${nameOf(d.agentId)} (${gb(d.bytes)}, ${d.sessions} sessions, oldest ${ageDays(d.oldestSessionAgeMs)})`);
            // A database with no agent is the runner's own, shared by every agent without one: its clean-up holds all of them.
            const waits = [
              overCap.some((d) => d.agentId) && "for an agent's own database it waits for the agent's run to finish, and if the agent stays busy it briefly holds that agent's new runs for one bounded clean-up",
              overCap.some((d) => !d.agentId) && "for the runner's database, which is shared, it waits for the OpenCode runs of every agent using it to finish, and if they stay busy it briefly holds all of those agents' new OpenCode runs for one bounded clean-up",
            ].filter(Boolean);
            const rows = await db
              .insert(decisions)
              .values({
                companyId: runner.companyId,
                kind: "question",
                tier: "owner",
                question:
                  `${company.name} has ${overCap.length === 1 ? "an OpenCode history database" : `${overCap.length} OpenCode history databases`} over the ${gb(OPENCODE_DB_MAX_BYTES)} cap: ${listed.join(", ")}` +
                  ` (${gb(totalBytes)} across ${report.opencodeDatabases.length} database${report.opencodeDatabases.length === 1 ? "" : "s"} in all).` +
                  ` This is a warning: nothing is stopped by it. The runner's hourly clean-up trims the oldest sessions on its own: ${waits.join("; ")} (you get a separate warning if that fails). If a database stays over ${gb(OPENCODE_DB_MAX_BYTES)}, check free disk space under Settings → Server and runner → Updates → Server health and runner status under Settings → Server and runner → Runner.`,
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
            const steps = new Set(failing.map((d) => pruneFailureStep(d.lastFailure)));
            const failedStep = steps.size === 1 ? [...steps][0] : "unknown";
            const effect =
              failedStep === "reclaim"
                ? "runs carry on; removing old OpenCode sessions by age is not affected on those database(s), but free space is not being given back to the disk until the error clears."
                : failedStep === "remove"
                  ? "runs carry on, but old OpenCode sessions are not being removed on those database(s) until the error clears."
                  : "runs carry on, but the clean-up is not finishing on those database(s) until the error clears.";
            const rows = await db
              .insert(decisions)
              .values({
                companyId: runner.companyId,
                kind: "question",
                tier: "owner",
                question:
                  `${company.name}'s hourly OpenCode history clean-up has failed on consecutive passes for ${listed.join("; ")}.` +
                  ` This is a warning: ${effect} Check free disk space under Settings → Server and runner → Updates → Server health and runner status under Settings → Server and runner → Runner.`,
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
      return { released, alerted, capBytes: cap, lowSpaceAlerted, scratchAlerted, opencodeOverCapAlerted, opencodePruneFailAlerted, opencodeTotalOverAlerted };
    },
  };
}
