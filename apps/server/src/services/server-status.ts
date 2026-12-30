// A read-only view of the server for the CEO, in its chat and its runs (BOS-224): what commit is
// live and when it went live, whether this server leads, this company's runner, the wakes and runs
// that are waiting or failed, the latest migration, and recent server errors (secrets redacted).
// Company-specific parts are filtered to one company; the server facts are shared by every
// company, because there is one server.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { SCRATCH_TICKET_CEILING_BYTES, ticketRef } from "@boss-man/shared";
import { CAP } from "../mcp-common.js";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { migrationsFolder } from "../db/client.js";
import { agents, companies, runners, runs as runsTable, settings, tickets, wakes } from "../db/schema.js";
import type { AddonFacts } from "./addons.js";
import type { HostFactsRecord } from "./host-facts.js";
import type { BlueGreen } from "./bluegreen.js";
import { checkQueue } from "./check-queue.js";
import { dataHealthService, type BackupsReport, type DiskCardView, type DockerDf } from "./data-health.js";
import { WORKSPACE_DISK_TICKET_LIMIT } from "./disk.js";
import type { ErrorBuffer } from "./error-buffer.js";
import type { MemorySampler } from "./memory-sampler.js";
import type { NetguardAllowReport } from "./netguard-allow.js";
import { lastRestart } from "./runner-restarts.js";
import { readRunnerEventsGrowth } from "./housekeeping.js";
import { dryRunEventWatches } from "./event-subscriptions.js";
import { ownerSetupFacts } from "./owner-record.js";
import { companyReleaseWindows } from "./release-window.js";
import { ledgerStatus } from "./stuck-ledger.js";
import type { StallSummary } from "./stall-monitor.js";
import type { SlowOwnerRoutesSummary } from "./owner-route-timing.js";
import type { WatchStatus } from "./self-deploy.js";
import type { UpdateImpactDay } from "./update-impact.js";
import type { UpdaterWatchStatus } from "./release-watch.js";

type WatchOverview = WatchStatus | UpdaterWatchStatus;

export type ServerStatusDeps = {
  /** "leader", "standby" or "single" (leader.ts). */
  role: () => string;
  /** Whether this company's runner has an open socket right now (runnersService.isConnected). */
  isConnected: (runnerId: string) => boolean;
  /** Whether the runner connected in the last few minutes (runnersService.isSettling). */
  isSettling?: (runnerId: string, at: Date) => boolean;
  /** When the runner's current connection opened (runnersService.connectedSince). */
  connectedSince?: (runnerId: string) => Date | null;
  /** What the host deployer last reported (selfDeployService.overview). */
  deploy: () => Promise<{ enabled: boolean; status: unknown; available: unknown; pending: boolean; runnerUpdate?: unknown; watch?: WatchStatus | null }>;
  /** BOS-4040: what the images-install updater watchman last reported, used when deploy.watch is null. */
  updaterWatch?: () => Promise<UpdaterWatchStatus | null>;
  /** Both colours' /api/health, the same probe as GET /api/bluegreen (DR-020 E). Absent: treated as a single server. */
  colours?: () => Promise<BlueGreen>;
  /** The runner-update hold, if one is on (maintenance). */
  hold: () => Promise<{ reason: string; since: string; deadline: string; force?: boolean } | null>;
  /** BOS-2058: every update wait that is on (update-waits.ts activeWaits). Absent in tests that don't need it. */
  updateWaits?: () => Promise<unknown[]>;
  /** Whether this company's own runner swap is under way (runner-report swappingFor); absent: any hold counts. */
  swapping?: (companyId: string) => Promise<boolean>;
  errors: ErrorBuffer;
  /** Event-loop stalls, GC pauses and memory (stall-monitor.ts, BOS-432). Server-wide; route patterns only, no ids. */
  stalls?: () => StallSummary;
  /** Owner GETs over 5 s and ones stopped by their time limit (owner-route-timing.ts, BOS-3416), and each route's typical and slowest load over the last day (BOS-3623, `lastDay`). Route patterns only, no ids. */
  slowOwnerRoutes?: () => SlowOwnerRoutesSummary;
  /** Whether runners keep a core back for the server, database and proxy, and which threads (launcher GET /cpu, BOS-586). Absent or null: no launcher. */
  cpuReserve?: () => Promise<unknown>;
  /** The owner's network-guard allow entries from .env and which ones Boss Man already allows (netguard-allow.ts, BOS-770). Absent or null: nothing to report. */
  netguardAllow?: () => Promise<NetguardAllowReport | null>;
  /** The last hour of permission decisions for one company (permission-log.ts, BOS-306). */
  permissions?: (companyId: string) => unknown;
  /** Synthetic's cached quota reading, its age, history and this company's agents paid from it (BOS-239). */
  syntheticUsage?: (companyId: string) => Promise<unknown>;
  /** The daily install test's last result: when, pass or fail, link to the run (main-ci.ts latestDailyInstall, BOS-4139). Absent or null: not run yet. */
  dailyInstall?: (companyId: string) => Promise<unknown>;
  /** Each Claude subscription's newest stored quota reports, window by window, read-only (funding.claudeQuotaReports, BOS-2676). */
  claudeQuota?: () => Promise<unknown>;
  /** How far the Funding card's split of a plan's week between companies is from the plan's own meter; names no company (plan-share.ts, BOS-4674). */
  planShares?: () => Promise<unknown>;
  /** Which add-ons are running (addons.ts, DR-023): server-wide, like commit. Absent: null. */
  addons?: () => Promise<AddonFacts>;
  /** The host's settings record (host-facts.ts, BOS-419): each fact's value, source and any conflict. Absent: null. */
  hostFacts?: () => Promise<HostFactsRecord>;
  /** Where this process's memory sits, server-wide like commit (memory-sampler.ts, BOS-410). */
  memory?: Pick<MemorySampler, "status">;
  /** The run limits in force and the work runs going, across all companies and in this one (scheduler.runLimits, BOS-582). Absent: null. */
  runLimits?: (companyId: string) => Promise<unknown>;
  /** Failed merge attempts in the last hour, grouped by reason (merge-failures.ts, BOS-1461). Absent: null. */
  mergeFailures?: (companyId: string) => Promise<unknown>;
  /** BOS-3477: the merge line's "last one expected by" time against what really landed: the verdict and the last 10, in plain lines (merge-estimates.ts). Absent: null. */
  mergeEstimates?: (companyId: string) => Promise<unknown>;
  /** BOS-2811: the last 5 update-hold records (start, kind, end title, wrap-up lines), read-only. Absent: null. */
  holdRecords?: () => Promise<unknown>;
  /** BOS-3729: the last 14 UTC days of updates, held start minutes and restarted merges (update-impact.ts). Absent: null. */
  updateImpact?: (companyId: string) => Promise<UpdateImpactDay[]>;
  /** The merge train per project on this server: seats, who is seated and waits, tickets held to land alone, stall clocks (merge-stall.ts, BOS-1515). Absent: null. */
  mergeTrain?: (companyId: string) => Promise<unknown>;
  /**
   * BOS-3116: how many merges are running a check and how many wait on the git host's CI, server-wide. The owner's update
   * line gives the same two figures, so a line waiting on GitHub does not read as "0 merge checks running". Absent: null.
   */
  mergeChecks?: () => { running: number; waitingForGithub: number } | Promise<{ running: number; waitingForGithub: number }>;
  /** BOS-4386: the banner the owner sees on Decisions for this company's merge line, as one sentence; null when the line shows none (merge-line-health.ts lineBannerText). Absent: null. */
  mergeLineBanner?: (companyId: string) => Promise<string | null>;
  /** BOS-2119: each project's landing turn on this server: holder, cap, the line in order, and what each waiter shows (merge-status.ts). Absent: null. */
  landingTurns?: (companyId: string) => Promise<unknown>;
  /** R46: free check slots not taking a queued job, each with its reason ("free, not taking X because …"). */
  idleCheckSlots?: (companyId: string) => unknown[] | Promise<unknown[]>;
  /** BOS-4721: the stored host reports the Server health disk card reads (Docker disk use and backup folder sizes). */
  dockerDf?: () => Promise<DockerDf | null>;
  backupsReport?: () => Promise<BackupsReport | null>;
  /** BOS-4721: test overrides for the disk card's stored-reading view (the same deps data-health.ts takes). */
  statfs?: (dir: string) => { bavail: number; blocks: number; bsize: number; bfree?: number };
  dataDir?: string;
  commit: string;
  startedAt: Date;
  now?: () => Date;
};

type DeployStatus = { target?: string; result?: string; to_commit?: string; from_commit?: string; ended?: string; message?: string } | null;
type Available = { deployed?: string; tip?: string; checkedAt?: string; soakSeconds?: number | null } | null;
export type Stack = "healthy" | "degraded" | "down";

/** The host's default standby window (SOAK_SECONDS in host-deployer.sh) when the host doesn't report its own. */
const DEFAULT_SOAK_SECONDS = 900;
const leads = (role: string | null | undefined) => role === "leader" || role === "single";

/**
 * One word for the whole stack (DR-020 E), with the reasons in plain words. "down": no database or
 * no leader. "degraded": the deployer's last result was failed or partial (it stays degraded until a
 * later deploy result replaces it), two leaders, or the other colour is down while the deployer's
 * plan has it running. Outside the standby window after a swap the other colour is stopped on
 * purpose (host-deployer.sh soak_tick), so its being down then is healthy.
 * TODO(DR-020 D): when the deployer reports its health checklist, take its overall result here too.
 */
export function stackSummary(input: { role: string; colours: BlueGreen | null; dbStartedAt: string | null; status: DeployStatus; available: Available; now: Date; /** BOS-1648's answer to "is a runner update needed?" (self-deploy overview); absent when unknown. */ runnerUpdate?: { state?: string } | null }): { stack: Stack; why: string[] } {
  const down: string[] = [];
  const degraded: string[] = [];
  if (!input.dbStartedAt) down.push("The database did not answer.");
  const bg = input.colours;
  const self = bg?.enabled ? bg.colours.find((c) => c.colour === bg.self) : undefined;
  const others = bg?.enabled ? bg.colours.filter((c) => c.colour !== bg.self) : [];
  // This process's own role is fresher than its probe entry, so it is counted from deps.role.
  const leaders = (leads(input.role) ? 1 : 0) + others.filter((c) => c.up && leads(c.role)).length;
  if (leaders === 0) down.push("No server answers as leader.");
  if (leaders > 1) degraded.push("More than one server says it leads.");
  if (bg === null) degraded.push("The other colour could not be checked.");
  const s = input.status;
  // BOS-2616: a failed runner update stops counting once no runner update is needed (the runners already have every
  // runner change the server runs): nothing is left to retry, and "degraded" would otherwise last until the next
  // runner update, which may never be offered. "Needed" or "can't tell" keeps it degraded, as before.
  const runnerMoot = s?.target === "runner" && input.runnerUpdate?.state === "not_needed";
  if (s && (s.result === "failed" || s.result === "partial") && !runnerMoot) degraded.push(`The last ${s.target === "runner" ? "runner" : "server"} deploy ${s.result === "partial" ? "only partly worked" : "failed"}${s.message ? `: ${s.message}` : "."}`);
  if (bg?.enabled && self) {
    const ended = s?.target === "server" && s.result === "deployed" && s.ended ? Date.parse(s.ended) : NaN;
    const soakMs = (input.available?.soakSeconds ?? DEFAULT_SOAK_SECONDS) * 1000;
    const inStandbyWindow = !Number.isNaN(ended) && input.now.getTime() < ended + soakMs;
    for (const c of others) if (!c.up && inStandbyWindow) degraded.push(`${c.colour} is down, but it should be running as a standby until the standby window after the last update ends.`);
  }
  if (down.length) return { stack: "down", why: [...down, ...degraded] };
  if (degraded.length) return { stack: "degraded", why: degraded };
  return { stack: "healthy", why: [] };
}

const short = (sha: string | undefined | null) => (sha ? sha.slice(0, 8) : null);
const ageSeconds = (since: Date | null | undefined, now: Date) => (since ? Math.max(0, Math.round((now.getTime() - since.getTime()) / 1000)) : null);

/** When the database server last started (pg_postmaster_start_time), or null if it didn't answer. */
async function databaseStartedAt(db: Db): Promise<string | null> {
  try {
    const res = (await db.execute(sql`select pg_postmaster_start_time() as started`)) as unknown as { rows?: Array<{ started: unknown }> } | Array<{ started: unknown }>;
    const v = (Array.isArray(res) ? res : (res.rows ?? []))[0]?.started;
    if (v === null || v === undefined) return null;
    const d = v instanceof Date ? v : new Date(String(v));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  } catch {
    return null;
  }
}

/** The last migration this database applied, from drizzle's own table and the journal. */
async function latestMigration(db: Db): Promise<{ appliedAt: string | null; name: string | null }> {
  let applied: number | null = null;
  try {
    const res = (await db.execute(sql`select max(created_at) as applied from drizzle.__drizzle_migrations`)) as unknown as { rows?: Array<{ applied: string | number | null }> } | Array<{ applied: string | number | null }>;
    const rows = Array.isArray(res) ? res : (res.rows ?? []);
    const v = rows[0]?.applied;
    applied = v === null || v === undefined ? null : Number(v);
  } catch {
    applied = null; // no migrations table: nothing applied
  }
  if (applied === null || Number.isNaN(applied)) return { appliedAt: null, name: null };
  // The journal maps drizzle's created_at back to the migration's file name.
  try {
    const journal = JSON.parse(await readFile(path.join(migrationsFolder, "meta", "_journal.json"), "utf8")) as { entries: Array<{ when: number; tag: string }> };
    const hit = journal.entries.find((e) => e.when === applied);
    return { appliedAt: new Date(applied).toISOString(), name: hit?.tag ?? null };
  } catch {
    return { appliedAt: new Date(applied).toISOString(), name: null };
  }
}

/** The summary is promised under this size (BOS-3678): the CEO's chat can show it, where the whole object cannot. */
export const SUMMARY_MAX_CHARS = 8_000;

const chars = (n: number) => `${n.toLocaleString("en-US")} chars`;

export type ServerStatus = Awaited<ReturnType<ReturnType<typeof serverStatusService>["status"]>>;
export type ServerStatusSection = Exclude<keyof ServerStatus, "stack" | "stackWhy">;
const NOT_A_SECTION = new Set(["stack", "stackWhy"]);

/**
 * The one section a caller asked for (BOS-3678): its whole value, in parts by `offset` character, so a 65,000-character
 * block is read one section at a time and never has to fit in one reply. An empty `part` with `size` 0 means the section is
 * a top-level stack line (always in the summary) or does not exist; `keys` names the sections there are, so the caller can say so.
 */
export function sectionPart(status: ServerStatus, section: string, offset = 0): { keys: ServerStatusSection[]; part: string; nextOffset: number | null; size: number } {
  const keys = Object.keys(status).filter((k): k is ServerStatusSection => !NOT_A_SECTION.has(k));
  if (NOT_A_SECTION.has(section) || !Object.hasOwn(status, section)) return { keys, part: "", nextOffset: null, size: 0 };
  const whole = JSON.stringify((status as unknown as Record<string, unknown>)[section], null, 2) ?? "null";
  const start = Math.max(0, offset);
  const end = Math.min(whole.length, start + CAP);
  return { keys, part: whole.slice(start, end), nextOffset: end < whole.length ? end : null, size: whole.length };
}

/**
 * The summary server_status returns with no section (BOS-3678): stack and why, the run's work (run limits with because,
 * the merge checks, the owner's merge train switch, one line per merge-train seat, the landing turns), the open faults,
 * and each other section's opening lines and size with how to read it. Never the whole block: the CEO must be able to read it.
 */
export function serverStatusSummary(s: ServerStatus): Record<string, unknown> {
  const sections: Record<string, string> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "stack" || k === "stackWhy") continue;
    sections[k] = chars(JSON.stringify(v ?? null)?.length ?? 0);
  }
  const train = (Array.isArray(s.mergeTrain) ? s.mergeTrain : []) as Array<{
    project: string;
    seats: number;
    seatDetails: Array<{ ticket: string; phase: string; ciSince: string | null }>;
    waiting: string[];
    heldAlone: Array<{ ticket: string; clashWith: string[]; holdsLine: boolean }>;
    emptySeatSince: string | null;
    noLandingSince: string | null;
    thrashSince: string | null;
  }>;
  const mergeTrain = {
    on: s.mergeTrainOn,
    projects: train.map((t) => ({
      project: t.project,
      seats: t.seats,
      seated: t.seatDetails.map((d) => `${d.ticket}: ${d.phase}${d.ciSince ? ` (since ${d.ciSince})` : ""}`),
      waiting: t.waiting,
      heldAlone: t.heldAlone.map((h) => `${h.ticket} alone (clashed with ${h.clashWith.join(", ") || "none"}, ${h.holdsLine ? "holds the line" : "does not hold the line"})`),
      emptySeatSince: t.emptySeatSince,
      noLandingSince: t.noLandingSince,
      thrashSince: t.thrashSince,
    })),
    more: train.length ? undefined : "no project has a merge train on this server",
  };
  const turns = (Array.isArray(s.landingTurns) ? s.landingTurns : []) as Array<{ project?: string; holder?: unknown; line?: Array<{ label?: string | null }> }>;
  const landingTurns = turns.map((t) => ({
    project: t.project ?? null,
    holder: t.holder ?? null,
    line: (t.line ?? []).map((w) => w.label ?? "a ticket"),
  }));
  const faultCount = (s.faults as { open?: unknown[] } | null)?.open?.length ?? 0;
  return {
    stack: s.stack,
    stackWhy: s.stackWhy,
    runLimits: s.runLimits,
    mergeChecks: s.mergeChecks,
    // BOS-4386: the owner's banner, word for word, so the CEO never tells the owner merges are fine while it says they are stuck.
    mergeLineBanner: s.mergeLineBanner ?? null,
    mergeTrainOn: s.mergeTrainOn,
    mergeTrain,
    landingTurns: turns.length ? landingTurns : { note: "no project is holding a landing turn (empty while the merge train runs)", read: 'server_status section="mergeTrain"' },
    // BOS-4139: small enough to carry whole (time, pass or fail, run link, failing steps), so the CEO sees it without a section.
    dailyInstall: s.dailyInstall ?? { note: "no daily install test run has been read yet that tested the website (it runs every day and after each release; Boss Man reads it with main's CI)" },
    faults: { open: faultCount, note: faultCount ? 'read each open fault with server_status section="faults"' : "no open faults" },
    sections: {
      note: "Each other section, how big it is, and how to read it. Pass section=<name> (and offset=<chars> if it is cut) to read it whole. With no section you get this summary, never the whole block.",
      sizes: sections,
    },
  };
}

const GIB = 1024 ** 3;
const gib = (bytes: number) => Math.round((bytes / GIB) * 10) / 10;
// BOS-4993: a done or cancelled ticket's kept scratch is expected to go 6 hours after its work is released; past 7 hours it is called out as still held.
const SCRATCH_FINISHED_STALE_MS = 7 * 3_600_000;
const SCRATCH_LARGEST_LIMIT = 10;

/** BOS-4993: the ticket fields the kept-scratch split reads, already scoped to the asking company. */
export type WorkspaceDiskTicket = { number: number | null; systemState: string; outcome: string | null; stateChangedAt: Date };

/**
 * BOS-4498: the last workspace disk report the company's runner sent, read from what the server already stored
 * (runners.diskUsedBytes, diskCheckedAt, diskFolders: the very columns Settings → Runner "Workspaces" and the Server health card read).
 * `workspacesGb` is the Settings "Workspaces" figure: ticket copies + shared repositories + saved patches + kept scratch + package store,
 * as the runner's hourly clean-up counts them. `folders` are the whole folders the runner measures every few hours (a different, larger measure; absent
 * from an older runner). `tickets` are the company's own ticket copy sizes from the same report, biggest first, capped at
 * WORKSPACE_DISK_TICKET_LIMIT (total is how many the company had). `scratch` is each ticket's kept-scratch size stored in runners.diskScratch (BOS-4051): its total, folder count and the folders
 * over the per-ticket ceiling; reported false only when nothing has been stored (null), never for a stored empty list. `reported: false` when no report has arrived.
 * BOS-4993: it also splits the stored folders by the ticket's current state (done or cancelled, watching, other open, and ids that match no
 * ticket of this company), lists done or cancelled tickets finished over 7 hours before readAt whose folder is still there, and gives the largest
 * 10 folders overall. The ticket lookup is passed in from the asking company only, so another company's runner or tickets never appear.
 */
export function workspaceDiskView(
  runner: {
    diskUsedBytes: number | null;
    diskCheckedAt: Date | null;
    diskFolders: { totalBytes: number | null; folders: { key: string; bytes: number; inDockerVolume: boolean; insideKey?: string }[] } | null;
    diskScratch: { ticketId: string; bytes: number }[] | null;
    diskTickets?: { total: number; tickets: { ticketId: string; bytes: number }[] } | null;
  } | undefined,
  at: Date,
  opts: { prefix?: string | null; tickets?: Map<string, WorkspaceDiskTicket>; ownTicketIds?: Set<string> } = {},
) {
  if (!runner || runner.diskUsedBytes == null || !runner.diskCheckedAt) {
    return { reported: false as const, note: runner ? "The runner has not sent a workspace disk report yet; one arrives after its hourly clean-up." : "This company has no runner." };
  }
  const f = runner.diskFolders;
  const d = runner.diskTickets ?? null;
  const listed = d ? d.tickets.filter((t) => !opts.ownTicketIds || opts.ownTicketIds.has(t.ticketId)) : [];
  const scratch = runner.diskScratch;
  const scratchTotalBytes = scratch?.reduce((sum, s) => sum + s.bytes, 0) ?? 0;
  const readAt = runner.diskCheckedAt;
  const scratchRows = (scratch ?? []).map((s) => {
    const t = opts.tickets?.get(s.ticketId);
    if (!t) {
      return { ticketId: s.ticketId, bytes: s.bytes, ref: null, state: "unknown", group: "unmatched" as const, finishedAt: null };
    }
    const state = t.systemState === "done" ? (t.outcome === "cancelled" ? "cancelled" : "done") : t.systemState;
    const group = t.systemState === "done" ? ("doneOrCancelled" as const) : t.systemState === "watching" ? ("watching" as const) : ("otherOpen" as const);
    return { ticketId: s.ticketId, bytes: s.bytes, ref: ticketRef(opts.prefix, t.number), state, group, finishedAt: t.systemState === "done" ? t.stateChangedAt : null };
  });
  const groupStats = (key: "doneOrCancelled" | "watching" | "otherOpen" | "unmatched") => {
    const rows = scratchRows.filter((r) => r.group === key);
    const bytes = rows.reduce((sum, r) => sum + r.bytes, 0);
    return { folderCount: rows.length, bytes, gb: gib(bytes) };
  };
  const staleBefore = readAt.getTime() - SCRATCH_FINISHED_STALE_MS;
  const staleDone = scratchRows
    .filter((r) => r.finishedAt !== null && r.finishedAt.getTime() < staleBefore)
    .sort((a, b) => b.bytes - a.bytes || a.ticketId.localeCompare(b.ticketId));
  const staleDoneBytes = staleDone.reduce((sum, r) => sum + r.bytes, 0);
  const largest = [...scratchRows]
    .sort((a, b) => b.bytes - a.bytes || a.ticketId.localeCompare(b.ticketId))
    .slice(0, SCRATCH_LARGEST_LIMIT)
    .map((r) => ({ ticketId: r.ticketId, ref: r.ref, state: r.state, bytes: r.bytes, gb: gib(r.bytes) }));
  return {
    reported: true as const,
    workspacesBytes: runner.diskUsedBytes,
    workspacesGb: gib(runner.diskUsedBytes),
    readAt: readAt.toISOString(),
    ageSeconds: Math.max(0, Math.round((at.getTime() - readAt.getTime()) / 1000)),
    note: "workspacesGb is the figure on the Workspaces line of Settings → Runner: ticket copies, shared repositories, saved patches, kept scratch and the shared package store. Both per-ticket figures stored from the report are listed below: ticket working-copy sizes (see tickets) and kept scratch (see scratch, split by ticket state).",
    folders: f
      ? {
          note: "volumeTotalBytes and this list may be older than readAt: they are measured less often, and a report without them keeps the last ones. When they were read is not shown here.",
          volumeTotalBytes: f.totalBytes,
          list: f.folders.map((x) => ({ key: x.key, bytes: x.bytes, gb: gib(x.bytes), inDockerVolume: x.inDockerVolume, ...(x.insideKey ? { insideKey: x.insideKey } : {}) })),
        }
      : null,
    tickets: d
      ? {
          note: `This company's ticket copies from the runner's last disk report, biggest first. At most ${WORKSPACE_DISK_TICKET_LIMIT} are listed; total is how many ticket copies the company had.`,
          limit: WORKSPACE_DISK_TICKET_LIMIT,
          total: d.total,
          count: listed.length,
          list: listed.map((t) => ({ ticketId: t.ticketId, bytes: t.bytes, gb: gib(t.bytes) })),
        }
      : null,
    scratch:
      scratch
        ? {
            reported: true as const,
            readAt: readAt.toISOString(),
            totalBytes: scratchTotalBytes,
            totalGb: gib(scratchTotalBytes),
            folderCount: scratch.length,
            overCeilingBytes: SCRATCH_TICKET_CEILING_BYTES,
            overCeiling: scratch
              .filter((s) => s.bytes > SCRATCH_TICKET_CEILING_BYTES)
              .sort((a, b) => b.bytes - a.bytes)
              .map((s) => ({ ticketId: s.ticketId, bytes: s.bytes, gb: gib(s.bytes) })),
            note: "Groups split every stored folder by its ticket's state in this company: doneOrCancelled (done, including cancelled), watching, otherOpen (every other ticket state) and unmatched (no ticket of this company has that id). finishedOver7h lists done or cancelled tickets whose state changed more than 7 hours before readAt and whose folder is still there; largest is the 10 biggest folders overall.",
            groups: {
              doneOrCancelled: groupStats("doneOrCancelled"),
              watching: groupStats("watching"),
              otherOpen: groupStats("otherOpen"),
              unmatched: groupStats("unmatched"),
            },
            finishedOver7h: {
              hours: 7,
              count: staleDone.length,
              totalBytes: staleDoneBytes,
              totalGb: gib(staleDoneBytes),
              largest: staleDone.slice(0, SCRATCH_LARGEST_LIMIT).map((r) => ({ ticketId: r.ticketId, ref: r.ref, state: r.state, bytes: r.bytes, gb: gib(r.bytes), finishedAt: r.finishedAt!.toISOString() })),
            },
            largest,
          }
        : { reported: false as const, note: "The runner has not reported its kept-scratch folder sizes yet; an older runner does not send them." },
  };
}

async function ownTicketIdsFor(db: Db, companyId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, companyId), inArray(tickets.id, ids)));
  return new Set(rows.map((r) => r.id));
}

export function serverStatusService(db: Db, deps: ServerStatusDeps) {
  const now = deps.now ?? (() => new Date());

  return {
    /** The whole read-only server status, filtered to one company wherever it could name another's work. */
    async status(companyId: string) {
      const at = now();
      const [runner] = await db.select({ id: runners.id, imageVersion: runners.imageVersion, imageCommit: runners.imageCommit, harnessVersions: runners.harnessVersions, lastSeenAt: runners.lastSeenAt, diskUsedBytes: runners.diskUsedBytes, diskCheckedAt: runners.diskCheckedAt, diskFolders: runners.diskFolders, diskScratch: runners.diskScratch, diskTickets: runners.diskTickets }).from(runners).where(eq(runners.companyId, companyId));
      // BOS-4993: resolve stored kept-scratch ids only against this company's own tickets, so another company's tickets never appear.
      const scratchIds = [...new Set((runner?.diskScratch ?? []).map((s) => s.ticketId))];
      const [companyRow] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
      const scratchTickets = new Map(
        (scratchIds.length
          ? await db
              .select({ id: tickets.id, number: tickets.number, systemState: tickets.systemState, outcome: tickets.outcome, stateChangedAt: tickets.stateChangedAt })
              .from(tickets)
              .where(and(eq(tickets.companyId, companyId), inArray(tickets.id, scratchIds)))
          : []
        ).map((t) => [t.id, { number: t.number, systemState: t.systemState, outcome: t.outcome, stateChangedAt: t.stateChangedAt }]),
      );
      // swapping: an update hold is on and the runner is away (mid-swap). It clears the moment the runner connects (BOS-382).
      // settling: the runner only just came back and is starting its queued runs; "never started" alerts wait while this is true.
      const connected = runner ? deps.isConnected(runner.id) : false;
      const swapping = runner ? !connected && (deps.swapping ? await deps.swapping(companyId) : !!(await deps.hold())) : false;
      const settling = runner ? connected && !!deps.isSettling?.(runner.id, at) : false;

      // The ticket each waiting wake is for, and whether it's Urgent, so an urgent wake that is
      // waiting can be found and its reason read (BOS-253).
      const waiting = await db
        .select({ id: wakes.id, reason: wakes.reason, statusReason: wakes.statusReason, createdAt: wakes.createdAt, agent: agents.name, ticketId: wakes.ticketId, ticketUrgent: tickets.urgent })
        .from(wakes)
        .leftJoin(agents, eq(agents.id, wakes.agentId))
        .leftJoin(tickets, eq(tickets.id, wakes.ticketId))
        .where(and(eq(wakes.companyId, companyId), inArray(wakes.status, ["queued", "deferred"])))
        .orderBy(wakes.createdAt)
        .limit(20);

      const failedWakes = await db
        .select({ id: wakes.id, reason: wakes.reason, statusReason: wakes.statusReason, createdAt: wakes.createdAt, agent: agents.name })
        .from(wakes)
        .leftJoin(agents, eq(agents.id, wakes.agentId))
        .where(and(eq(wakes.companyId, companyId), eq(wakes.status, "dropped")))
        .orderBy(desc(wakes.createdAt))
        .limit(10);

      const recentRuns = await db
        .select({ id: runsTable.id, startedAt: runsTable.startedAt, endedAt: runsTable.endedAt, outcome: runsTable.outcome, purpose: runsTable.purpose, agent: agents.name })
        .from(runsTable)
        .leftJoin(agents, eq(agents.id, runsTable.agentId))
        .where(eq(runsTable.companyId, companyId))
        .orderBy(desc(runsTable.startedAt))
        .limit(10);

      const failedRuns = await db
        .select({ id: runsTable.id, startedAt: runsTable.startedAt, endedAt: runsTable.endedAt, outcome: runsTable.outcome, agent: agents.name })
        .from(runsTable)
        .leftJoin(agents, eq(agents.id, runsTable.agentId))
        .where(and(eq(runsTable.companyId, companyId), sql`(${runsTable.outcome} like 'error:%' or ${runsTable.outcome} = 'interrupted')`))
        .orderBy(desc(runsTable.endedAt))
        .limit(10);

      const deploy = await deps.deploy().catch(() => null);
      const status = (deploy?.status as DeployStatus) ?? null;
      const available = (deploy?.available as Available) ?? null;
      const rawWatch: WatchOverview | null = (deploy as { watch?: WatchStatus | null } | null)?.watch ?? (deps.updaterWatch ? await deps.updaterWatch().catch(() => null) : null);
      const watchAlertFailed = rawWatch?.lastIncident?.alertUndelivered === true || rawWatch?.lastIncident?.outcome === "alert_failed";
      const watch = rawWatch
        ? {
            state: rawWatch.state,
            checkedAt: rawWatch.checkedAt,
            alertChannel: rawWatch.alertChannel,
            heartbeatConfigured: rawWatch.heartbeatConfigured,
            downSince: rawWatch.downSince ?? null,
            pausedUntil: rawWatch.pausedUntil ?? null,
            lastIncident: rawWatch.lastIncident ?? null,
            warning:
              rawWatch.alertChannel === "none"
                ? "No outside alerts are set up: if Boss Man goes down, nobody is told"
                : watchAlertFailed
                  ? "The last watchman alert could not be delivered on any configured channel: check ntfy or webhook settings on the host"
                  : null,
          }
        : null;
      const recentErrors = deps.errors.recent(20, companyId);
      const maint = (await deps.hold().catch(() => null)) as { last?: { at: string; ok: boolean; title: string; body: string } | null } | null;
      const lastRunnerSwap = maint?.last ? { at: maint.last.at, ok: maint.last.ok, title: maint.last.title, body: maint.last.body } : null;
      const runnerSwapNewer = !!lastRunnerSwap && (!status?.ended || Date.parse(lastRunnerSwap.at) > Date.parse(status.ended));
      // Only a finished SERVER deploy says which commit is live. A refused or failed request (e.g. a runner update) names a commit that never went live.
      const serverDeployed = status?.target === "server" && status.result === "deployed";
      // A failed probe is "couldn't check", never "single server": that would hide a down colour.
      const colours = deps.colours ? await deps.colours().catch(() => null) : ({ enabled: false } as const);
      const dbStartedAt = await databaseStartedAt(db);
      const role = deps.role();
      const { stack, why } = stackSummary({ role, colours, dbStartedAt, status, available, now: at, runnerUpdate: (deploy?.runnerUpdate as { state?: string } | null | undefined) ?? null });

      return {
        // Report "up" only from this (DR-020 E): one server answering says nothing about the rest.
        stack,
        stackWhy: why,
        colours,
        database: { startedAt: dbStartedAt },
        server: {
          role,
          commit: short(deps.commit),
          startedAt: deps.startedAt.toISOString(),
          uptimeSeconds: ageSeconds(deps.startedAt, at),
          // This process only (the colour that answered), in MiB; no company data (BOS-410).
          memory: deps.memory ? deps.memory.status() : null,
        },
        // Freezes over 1 s with memory, GC and requests in flight (BOS-432), plus the memory reading now.
        stalls: deps.stalls?.() ?? null,
        // BOS-3416: owner GETs over 5 s since start, and how many hit the 60 s limit, by route pattern.
        slowOwnerRoutes: deps.slowOwnerRoutes?.() ?? null,
        // BOS-3111: the trial run of the one-watch-per-event move: which open watches map to an event and which match none (read-only).
        eventWatches: await dryRunEventWatches(db, companyId).catch(() => null),
        // Reserved CPU threads (BOS-586): on or off, which threads, and why.
        cpuReserve: (await deps.cpuReserve?.()) ?? null,
        // The owner's BOSSMAN_NETGUARD_ALLOW entries (BOS-770): what the launcher uses, what .env holds, which ones Boss Man covers anyway.
        netguardAllow: deps.netguardAllow ? await deps.netguardAllow().catch(() => null) : null,
        // BOS-1472: what staging runs and how its last smoke checks went (the host's staging lane); null when the host doesn't report one.
        staging: (deploy as { staging?: unknown } | null)?.staging ?? null,
        deploy: {
          enabled: !!deploy?.enabled,
          liveCommit: short(serverDeployed ? status?.to_commit : (available?.deployed ?? deps.commit)),
          liveSince: serverDeployed ? (status?.ended ?? null) : null,
          lastResult: status?.result ?? null,
          // BOS-2933: the host's text for a runner build ends "waiting for runs to finish, then swaps"; the server does the swap and
          // never rewrites it, so when the last runner swap ended after the host's last report, its record is the newer word.
          lastMessage: runnerSwapNewer ? `Runner update ${lastRunnerSwap!.ok ? "ended" : "failed"}: ${lastRunnerSwap!.title}. ${lastRunnerSwap!.body}`.trim() : (status?.message ?? null),
          lastRunnerSwap,
          pending: !!deploy?.pending,
          mainTip: short(available?.tip),
          checkedAt: available?.checkedAt ?? null,
          watch,
        },
        // The all-companies and per-company run limits and how many work runs each has going (BOS-582).
        // A wake held "at a concurrency limit: all companies" waits for the first; "this company" for the second.
        runLimits: deps.runLimits ? await deps.runLimits(companyId).catch(() => null) : null,
        mergeFailures: deps.mergeFailures ? await deps.mergeFailures(companyId).catch(() => null) : null,
        mergeEstimates: deps.mergeEstimates ? await deps.mergeEstimates(companyId).catch(() => null) : null,
        // BOS-3116: merges running a check beside those waiting on GitHub CI, so "0 running" is never read as "nothing is being checked".
        mergeChecks: deps.mergeChecks ? await Promise.resolve(deps.mergeChecks()).catch(() => null) : null,
        mergeLineBanner: deps.mergeLineBanner ? await deps.mergeLineBanner(companyId).catch(() => null) : null,
        mergeTrain: deps.mergeTrain ? await deps.mergeTrain(companyId).catch(() => null) : null,
        // BOS-2360: the owner's merge train switch (Settings → Checks), so "is the train on?" is read, not inferred from the records.
        mergeTrainOn: await checkQueue(db).train().catch(() => null),
        landingTurns: deps.landingTurns ? await deps.landingTurns(companyId).catch(() => null) : null,
        // BOS-3211: each project's open release window (why, and when it closes at the latest): workflow-file merges wait in it.
        releaseWindows: await companyReleaseWindows(db, companyId, at).catch(() => null),
        maintenance: await deps.hold(),
        // BOS-2811: past holds, so "what did the banner say" is read, not worked out. Server-wide update facts, no error text.
        holdRecords: deps.holdRecords ? await deps.holdRecords().catch(() => null) : null,
        // BOS-3729: updates per day against the minutes new starts were held and merges restarted by a switch.
        updateImpact: deps.updateImpact ? await deps.updateImpact(companyId).catch(() => null) : null,
        // BOS-2058: every update wait that is on (what it waits on, since when, when it ends): the owner's screens read the same list.
        updateWaits: deps.updateWaits ? await deps.updateWaits().catch(() => null) : null,
        // DR-085 (BOS-3245): the stuck-work ledger's open faults (key, fixer, since, next climb) and 7 days of tallies per kind.
        faults: await ledgerStatus(db, companyId, at).catch(() => null),
        // The check queue (DR-003): what runs, who waits and at which place, the last results, and whether main is red.
        checks: { ...(await checkQueue(db).status(companyId, at)), idleSlots: (await deps.idleCheckSlots?.(companyId)) ?? [] },
        migration: await latestMigration(db),
        // BOS-4755: the latest daily runner_events growth breakdown (day, type, kind, rows, bytes only; no payload text).
        runnerEventsGrowth: await readRunnerEventsGrowth(db).catch(() => null),
        runner: runner
          ? {
              connected: deps.isConnected(runner.id),
              connectedSince: deps.connectedSince?.(runner.id)?.toISOString() ?? null,
              swapping,
              settling,
              lastSeenAt: runner.lastSeenAt?.toISOString() ?? null, imageVersion: runner.imageVersion, imageCommit: runner.imageCommit, harnessVersions: runner.harnessVersions ?? null,
              // When and why the runner last restarted (BOS-594): update, setting change, owner restart, host, crash or out of memory.
              lastRestart: await lastRestart(db, runner.id),
              // BOS-4049: newest per-database OpenCode readings from runner.disk (size, sessions, oldest age, failures).
              opencodeDatabases: await db
                .select({ value: settings.value })
                .from(settings)
                .where(eq(settings.key, `opencode_dbs:${runner.id}`))
                .then((rows) => rows[0]?.value ?? null)
                .catch(() => null),
            }
          : null,
        // BOS-4498, BOS-4561: the runner's last stored workspace disk report, the same stored figure Settings → Runner "Workspaces" reads. Nothing is measured here.
        workspaceDisk: workspaceDiskView(runner, at, {
          prefix: companyRow?.prefix ?? null,
          tickets: scratchTickets,
          ownTicketIds: await ownTicketIdsFor(db, companyId, runner?.diskTickets?.tickets.map((t) => t.ticketId) ?? []),
        }),
        // BOS-4721: the Server health disk card's last stored figures, from the same service and stored reports the card reads.
        diskCard: await dataHealthService(db, {
          now,
          dockerDf: deps.dockerDf,
          backupsReport: deps.backupsReport,
          ...(deps.statfs ? { statfs: deps.statfs } : {}),
          ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
        })
          .diskCard()
          .catch((): DiskCardView => ({ reported: false, note: "The Server health disk card could not be read just now." })),
        wakes: {
          waiting: waiting.map((w) => ({ id: w.id, agent: w.agent, reason: w.reason, ticketId: w.ticketId, urgent: !!w.ticketUrgent, held: w.statusReason, waitingSeconds: ageSeconds(w.createdAt, at) })),
          failed: failedWakes.map((w) => ({ id: w.id, agent: w.agent, reason: w.reason, why: w.statusReason, at: w.createdAt.toISOString(), ageSeconds: ageSeconds(w.createdAt, at) })),
        },
        runs: {
          recent: recentRuns.map((r) => ({ id: r.id, agent: r.agent, startedAt: r.startedAt.toISOString(), endedAt: r.endedAt?.toISOString() ?? null, outcome: r.outcome, purpose: r.purpose })),
          failures: failedRuns.map((r) => ({ id: r.id, agent: r.agent, startedAt: r.startedAt.toISOString(), endedAt: r.endedAt?.toISOString() ?? null, reason: r.outcome })),
        },
        // Only this company's lines, and only the message each was logged with: never a query, its
        // parameters or a stack. The buffer is server-wide, so lines with no company are counted,
        // not shown (security review round 2).
        errors: { count: deps.errors.count(companyId), recent: recentErrors, untagged: deps.errors.untagged() },
        // Which rule decided each permission request in the last hour, and how many cards reached the CEO and the owner (BOS-306). Resets when the server restarts.
        permissions: deps.permissions ? deps.permissions(companyId) : null,
        // The owner's own quota, so every company's CEO reads the same reading; the agents paid from
        // it are scoped to this company (see funding.syntheticUsage). A failed reading is unknown,
        // never an error, and never blocks this view.
        syntheticUsage: deps.syntheticUsage ? await deps.syntheticUsage(companyId).catch(() => []) : [],
        // BOS-4139: the website's install command, run daily on a clean machine: last result with its time and a link to the run's output. null: no run read yet (or unreadable).
        dailyInstall: deps.dailyInstall ? await deps.dailyInstall(companyId).catch(() => null) : null,
        // The newest stored reports per Claude account (BOS-2676): which windows each real report carried, to tell "Anthropic stopped reporting a limit" from "one report carries only some".
        claudeQuota: deps.claudeQuota ? await deps.claudeQuota().catch(() => []) : [],
        planShares: deps.planShares ? await deps.planShares().catch(() => []) : [],
        // ntfy, Tailscale and Penpot: state (not_set_up, taken_down, stopped, needs_login, running, unknown), since and source (DR-023).
        // Only "running" means the add-on is up; "taken_down" is set up before and stopped on purpose; never tell the owner otherwise.
        addons: deps.addons ? await deps.addons() : null,
        hostFacts: deps.hostFacts ? await deps.hostFacts().catch(() => null) : null,
        // What the owner has set up, from the record (BOS-1596): check workers added / ever connected / online. A worker is installed only once it has connected; never say otherwise.
        ownerSetup: await ownerSetupFacts(db, companyId).catch(() => null),
      };
    },
  };
}
