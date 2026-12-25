// BOS-1152: keeps the runners on the owner's "Checks at once" after any rebuild, swap or restart, and says why the limit in force is lower.
//
// BOS-993 pushed the setting to the launcher only when the owner changed it or a runner was recreated. A launcher that lost its copy
// (a rebuilt or replaced launcher with no saved file) fell back to 1 slot, the server never sent the setting again, and the panel
// showed "1 at once" with no reason because the launcher's number was not the setting it had been sent. This service closes that gap.
import { CHECK_PEAK_GB } from "@boss-man/shared";
import { and, count, eq, isNotNull, like } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, decisions, projects, settings } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";
import { RUNNER_SLUG_KEY, type LauncherBudget, type LauncherChecks } from "./launcher.js";

type RunLimits = { instance: number; company: number; background: number };
/**
 * BOS-1498: the most agents one company's runner can carry at once, which sizes its memory: the company limit (never more
 * than the all-companies one) plus the background (Infinite-mode) slots, which sit outside both.
 */
export const agentsAtOnce = (l: RunLimits) => Math.min(l.company, l.instance) + l.background;
/** The same from the owner's saved run limits (settings.run_limits), else `defaults`. */
export async function readRunnerAgents(db: Db, defaults: RunLimits): Promise<number> {
  return agentsAtOnce(await readRunLimits(db, defaults));
}
async function readRunLimits(db: Db, defaults: RunLimits): Promise<RunLimits> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, "run_limits"));
  const v = row?.value as Partial<RunLimits> | undefined;
  return { instance: v?.instance ?? defaults.instance, company: v?.company ?? defaults.company, background: v?.background ?? defaults.background };
}

/** The launcher's slug rule and agents ceiling (apps/launcher/src/spec.ts SLUG, MAX_AGENTS): rows outside them are not sent. */
const LAUNCHER_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_LAUNCHER_AGENTS = 64;
/** BOS-4032: what one company's runner carries, keyed by its launcher slug (the launcher's PUT /checks `companies`). */
export type CompanyNeeds = Record<string, { agents: number; checks: boolean }>;
/**
 * BOS-4032: each company's real need, so its runner is sized for itself and not for the busiest company. Agents: the run limit
 * plus the background slots (agentsAtOnce), but never more than the company's unpaused agents (one run each at a time).
 * Checks: checksRunHere for that company. Only companies that have a runner slug are listed. Before this every runner was sized
 * from the one instance-wide number, so a company with 3 agents was given Boss Man Co's 25 GB (8 Dec 2026 outage).
 * BOS-4348: a check worker no longer clears `checks` (see checksRunHere): the runner takes checks beside it.
 */
export async function readCompanyNeeds(db: Db, defaults: RunLimits): Promise<CompanyNeeds> {
  const l = await readRunLimits(db, defaults);
  const cap = Math.min(l.company, l.instance);
  const slugRows = await db.select({ key: settings.key, value: settings.value }).from(settings).where(like(settings.key, `${RUNNER_SLUG_KEY}%`));
  const counts = new Map((await db.select({ companyId: agents.companyId, n: count() }).from(agents).where(eq(agents.paused, false)).groupBy(agents.companyId)).map((r) => [r.companyId, Number(r.n)] as const));
  const withRepo = new Set((await db.selectDistinct({ companyId: projects.companyId }).from(projects).where(isNotNull(projects.repoUrl))).map((r) => r.companyId));
  const out: CompanyNeeds = {};
  for (const r of slugRows) {
    const companyId = r.key.slice(RUNNER_SLUG_KEY.length);
    // Infra review: a stale or odd slug setting is skipped, so the launcher never refuses the whole list (400) for one row.
    if (typeof r.value !== "string" || !LAUNCHER_SLUG.test(r.value)) continue;
    const checks = withRepo.has(companyId);
    // Each agent has at most one run going, background ones included, so the unpaused agents bound the whole number.
    out[r.value] = { agents: Math.min(cap + l.background, counts.get(companyId) ?? 0, MAX_LAUNCHER_AGENTS), checks };
  }
  return out;
}

/**
 * BOS-1165: the most memory one check may use before scripts/check-all.sh stops it (scripts/check-mem-guard.mjs): 1.5 times the largest peak
 * measured (4.5 GB for a quick check; the server and web suites alone peaked at 3.9 GB). Same number as the 6912 default of
 * BOSSMAN_CHECK_MEMORY_MB in check-all.sh (a test keeps the two equal); the panel shows it.
 */
export const CHECK_MEMORY_CEILING_BYTES = 6912 * 1024 ** 2;

/**
 * Why the limit in force is lower than the owner's setting, in plain words; null when it is not lower.
 * A lower limit never comes back without a reason: when the launcher gave none, a generic one is made.
 */
export function limitReason(setting: number, lc: Pick<LauncherChecks, "requested" | "slots" | "reason">): string | null {
  if (lc.slots >= setting) return null;
  if (lc.requested !== setting) {
    return `The runner's helper has not been given your setting of ${setting} yet (it has ${lc.requested ?? "none"}). Boss Man sends it again within a minute and restarts the runner when it is idle.`;
  }
  return lc.reason ?? `The host cannot give ${setting} at once (its memory or a .env limit holds it to ${lc.slots}), but it did not say which.`;
}

const gb = (b: number) => `${Math.round((b / 1024 ** 3) * 10) / 10} GB`;
/**
 * BOS-1498: the one line the wizard and Settings show about a runner's memory: the launcher's own line on what a runner made now
 * is given and why. When the company's runner (or, with no slug, any runner) still has another size, it says so first, because
 * the new size only applies once the runner is recreated. Null when the launcher is off, unreachable or too old to say.
 */
export function memoryLine(lc: LauncherChecks | null, slug?: string, checksHere = true): string | null {
  if (!lc?.why) return null;
  const mine = lc.runners.filter((r) => slug === undefined || r.slug === slug);
  // BOS-4032: a launcher that shares the host between runners gives each its own size and line; the company's own line leads,
  // then how the machine is shared out.
  const own = slug !== undefined ? mine.find((r) => r.why) : undefined;
  const shared = budgetLine(lc);
  // Infra review: Settings (no slug) on a launcher that shares the host lists each company's own size, not the one-runner plan.
  if (slug === undefined && lc.budget && mine.some((r) => r.plannedBytes !== undefined)) {
    // BOS-4106: a runner held under what its company's settings need says so, with the figure.
    const less = (r: RunnerRow) => (r.neededBytes !== undefined && r.neededBytes > (r.plannedBytes ?? r.memoryBytes) ? ` (less than the ${gb(r.neededBytes)} it needs)` : "");
    const each = mine.map((r) => `${r.slug} ${gb(r.plannedBytes ?? r.memoryBytes)}${less(r)}${memoryOff(r, lc) ? ` (has ${gb(r.memoryBytes)} until its next restart)` : ""}`).join(", ");
    return `${shared ?? ""} Each company's runner: ${each}.`.trim();
  }
  const line = own?.why ? `${own.why}${shared ? ` ${shared}` : ""}` : `${capacityLine(lc, checksHere) ?? lc.why}${shared ? ` ${shared}` : ""}`;
  const off = mine.filter((r) => memoryOff(r, lc));
  if (!off.length) return line;
  const now = [...new Set(off.map((r) => gb(r.memoryBytes)))].join(" or ");
  return `Has ${now} now; from its next restart, ${line}`;
}

/**
 * BOS-4032 (infra review): how far a runner's limit may sit from its planned share before it counts as off the plan, while the
 * machine is not over-promised. The launcher rounds shares to 256 MB, so this only absorbs a step or two of drift from other
 * containers coming and going; a real change (1 GB per agent, 5 GB per check) is still applied.
 */
export const MEMORY_DEADBAND_BYTES = 512 * 1024 ** 2;
type RunnerRow = LauncherChecks["runners"][number];
/** Whether this runner's memory limit is off its plan (its own share when the launcher sends one, else the one plan). */
export function memoryOff(r: RunnerRow, lc: Pick<LauncherChecks, "memoryBytes" | "budget">): boolean {
  const planned = r.plannedBytes ?? lc.memoryBytes;
  if (lc.budget && !lc.budget.over && r.plannedBytes !== undefined) return Math.abs(r.memoryBytes - planned) > MEMORY_DEADBAND_BYTES;
  return r.memoryBytes !== planned;
}
/** Whether this runner would be recreated: its check slots or memory are off its plan. One rule for the reconciler and Settings. */
export function runnerOff(r: RunnerRow, lc: Pick<LauncherChecks, "slots" | "memoryBytes" | "budget">): boolean {
  return r.slots !== (r.plannedSlots ?? lc.slots) || memoryOff(r, lc);
}

/**
 * BOS-4360: the reconciler's reason for a setting-change recreate, one clause per runner off its plan: "boss-man-co: check slots
 * 3 → 2; memory 18.75 GB → 19.5 GB". On 17 Dec 04:49 UTC a recreate cut off a passed merge and nothing said which value had moved.
 */
export function offWhy(lc: Pick<LauncherChecks, "slots" | "memoryBytes" | "budget" | "runners">): string {
  const parts = lc.runners
    .filter((r) => runnerOff(r, lc))
    .map((r) => {
      const slots = r.plannedSlots ?? lc.slots;
      const bytes = r.plannedBytes ?? lc.memoryBytes;
      const what = [r.slots !== slots ? `check slots ${r.slots} → ${slots}` : "", memoryOff(r, lc) ? `memory ${gb(r.memoryBytes)} → ${gb(bytes)}` : ""].filter(Boolean);
      return `${r.slug}: ${what.join("; ")}`;
    });
  return `the runner launcher's plan differs from what ${parts.length === 1 ? "this runner was" : "these runners were"} made with (${parts.join(", ")}).`;
}

/**
 * BOS-4032: one line on how the machine's memory is shared: "Runners: 27 of 33 GB; 6 GB kept for the server and database." and,
 * when the limits add up to more than the machine has, says so. Null from a launcher that doesn't share the host out.
 */
export function budgetLine(lc: Pick<LauncherChecks, "budget"> & { runners?: LauncherChecks["runners"] }): string | null {
  const b = lc.budget;
  if (!b) return null;
  if (b.peerIdleBytes !== undefined) return ceilingLine(b, lc.runners ?? []);
  const others = b.otherLimitedBytes ? `, ${gb(b.otherLimitedBytes)} for other containers` : "";
  const base = `All runners together: ${gb(b.runnersBytes)} of this ${gb(b.hostBytes)} machine${others}; ${gb(b.reserveBytes)} kept for the server and database.`;
  return b.over ? `${base} That is more than the machine has, so it may run out of memory.` : base;
}

/** The other containers that aren't Boss Man runners, with their limits, biggest first: "penpot 4.6 GB, tool 1.8 GB". */
function fixedOthers(b: LauncherBudget): { bytes: number; names: string; biggest: string } {
  const fixed = b.others.filter((o) => !o.runner && o.memoryBytes > 0).sort((x, y) => y.memoryBytes - x.memoryBytes || x.name.localeCompare(y.name));
  const names = fixed.slice(0, 3).map((o) => `${o.name} ${gb(o.memoryBytes)}`).join(", ") + (fixed.length > 3 ? " and others" : "");
  return { bytes: fixed.reduce((t, o) => t + o.memoryBytes, 0), names, biggest: fixed.slice(0, 2).map((o) => o.name).join(" or ") };
}

/**
 * BOS-4106: the budget line from a launcher whose runner limits are ceilings (it sends peerIdleBytes): how much the other
 * containers are allowed, that one busy runner may grow while the others idle, and, when a runner got less than it needs, what holds it.
 */
function ceilingLine(b: LauncherBudget, runners: RunnerRow[]): string {
  const { bytes, names, biggest } = fixedOthers(b);
  const held = `${gb(b.reserveBytes)} is kept for the server and database${bytes ? `, and other containers are allowed ${gb(bytes)} (${names})` : ""}.`;
  const base = `Memory on this ${gb(b.hostBytes)} machine: ${held} Each runner may use up to its own limit while the other runners are idle (counted at ${gb(b.peerIdleBytes ?? 0)} each).`;
  const less = runners.filter((r) => r.neededBytes !== undefined && r.neededBytes > (r.plannedBytes ?? r.memoryBytes)).map((r) => r.slug);
  const short = b.short ?? [];
  if (!less.length && !b.over) return base;
  const who = less.length ? `${less.join(", ")} got less memory than ${less.length === 1 ? "its" : "their"} settings need, so fewer agents or checks fit at once. ` : "";
  const under = short.length ? `${short.join(", ")} ${short.length === 1 ? "is" : "are"} under the 6 GB a runner with an agent should have. ` : "";
  const fix = `To give ${less.length || short.length ? "them" : "the runners"} more: ${biggest ? `give ${biggest} a smaller memory limit, ` : ""}lower Agents at once, or add memory.`;
  const over = b.over && !short.length ? "A runner's limit is more than one runner can have beside the others, so the machine may run out of memory. " : "";
  return `${base} ${who}${under}${over}${fix}`;
}

/**
 * BOS-1498 sizing, the same as the launcher's: 2 GB for the runner, 1 GB per agent, and the shared per-check figure
 * (BOS-4104: CHECK_PEAK_MB, 5 GB; BOS-4106: was 3 GB).
 */
const BASE_GB = 2;
const AGENT_GB = 1;
const CHECK_GB = CHECK_PEAK_GB;
const agentsWord = (k: number) => `${k} ${k === 1 ? "agent" : "agents"}`;

/**
 * BOS-2802: leads with what the machine can run ("This machine can run 4 agents at once"), explains a check once, and says what to
 * change when the saved settings don't fit. `checksHere` is false when this company has no check to run on its runner (no code
 * project; BOS-4348: a check worker no longer counts, see checksRunHere): then checks are not counted at all. Null when the launcher didn't send the
 * machine's limit (an older one, or before it has the agents number): the caller falls back to the launcher's own line.
 */
function capacityLine(lc: LauncherChecks, checksHere: boolean): string | null {
  if (typeof lc.ceilingBytes !== "number" || typeof lc.agents !== "number") return null;
  const room = Math.floor(lc.ceilingBytes / 1024 ** 3) - BASE_GB;
  const alone = Math.max(0, Math.floor(room / AGENT_GB));
  if (!checksHere) {
    const fit = lc.agents <= alone;
    return `This machine can run ${agentsWord(alone)} at once.${fit ? "" : ` Agents at once is set to ${lc.agents}: lower it to ${alone}.`}`;
  }
  const withCheck = Math.floor((room - CHECK_GB) / AGENT_GB);
  const what = " (A check is an automated test run of code changes before they merge; only code projects need one.)";
  if (withCheck < 1) return `This machine can run ${agentsWord(alone)} at once, with no room for a check beside them.${what}`;
  const lower = lc.agents > withCheck ? ` Agents at once is set to ${lc.agents}: lower it to ${withCheck} to keep room for a check.` : "";
  return `This machine can run ${agentsWord(alone)} at once, or ${agentsWord(withCheck)} plus 1 check.${what}${lower}`;
}

/**
 * BOS-2802: whether checks run on this machine's runner: some project (of this company, or of any when `companyId` is left out)
 * has a git repo. A knowledge-work company has no repo, so it never has a check to run.
 *
 * BOS-4348: a check worker does not take a company's checks away from its runner. The dispatcher (check-dispatcher.ts pump)
 * offers queued jobs to the company runner whenever it is connected, beside every worker, so the runner needs its check memory
 * either way. Counting a worker that takes both kinds as "checks don't run here" sized Boss Man Co's runner at 2 GB + 1 GB an agent
 * (13 GB) while it ran three full checks at once, and about 10 runs were stopped for memory on 16 Dec 2026.
 */
export async function checksRunHere(db: Db, companyId?: string): Promise<boolean> {
  const rows = await db.selectDistinct({ companyId: projects.companyId }).from(projects).where(and(isNotNull(projects.repoUrl), companyId ? eq(projects.companyId, companyId) : undefined));
  return rows.length > 0;
}

/** BOS-4032: where the leader keeps the launcher's last memory budget, for the alert's closer and server status. */
export const RUNNER_BUDGET_KEY = "runner_memory_budget";
export const RUNNER_MEMORY_ALERT_KEY = "alert:runner-memory-over";
/** BOS-4106: `peerIdleBytes` and `fixedBytes` (other containers that aren't runners) are kept from a launcher whose limits are ceilings. */
type SavedBudget = { over: boolean; runnersBytes: number; otherLimitedBytes: number; hostBytes: number; reserveBytes: number; at: string; peerIdleBytes?: number; fixedBytes?: number };

/**
 * BOS-4429: what the card says about BOSSMAN_RUNNER_MEMORY from what the launcher reported: the size when it is set, nothing
 * when it is not, and that Boss Man can't tell (and why) from a launcher too old to report it. Never "if it is set".
 */
function envMemoryAction(b: LauncherBudget, then: string): string {
  if (typeof b.envMemoryCap === "number") return `BOSSMAN_RUNNER_MEMORY is set to ${gb(b.envMemoryCap)} in the host's .env: remove it (Boss Man then ${then}), `;
  if (b.envMemoryCap === null) return "";
  return `Boss Man can't tell whether BOSSMAN_RUNNER_MEMORY is set in the host's .env: the launcher on this host is older than this version and doesn't report it. Check the host's .env for a BOSSMAN_RUNNER_MEMORY line and remove it if there is one (Boss Man then ${then}), `;
}

/** The card's text: what is promised, to whom, and what to do. Names every container with no limit, which only the reserve covers. */
export function runnerMemoryOverText(b: LauncherBudget): string {
  if (b.peerIdleBytes !== undefined) {
    // BOS-4106: limits are ceilings now, so "over" means one runner can't fit beside the others idle, or is under its least.
    const { bytes, names, biggest } = fixedOthers(b);
    const short = b.short?.length ? ` ${b.short.join(", ")} ${b.short.length === 1 ? "is" : "are"} under the 6 GB a runner with an agent should have, so its agents may be stopped for lack of memory.` : "";
    // Infra review: a runner not yet remade still has its older, larger limit; the plan alone may fit.
    const stale = (b.actualRunnersBytes ?? 0) > b.runnersBytes ? ` Some runners still have the larger limits they were made with; they get their new limit at their next restart.` : "";
    const unlimited = b.unlimited.length ? ` Running with no memory limit (covered only by the ${gb(b.reserveBytes)} kept back): ${b.unlimited.join(", ")}.` : "";
    return (
      `A Boss Man runner on this ${gb(b.hostBytes)} machine has a memory limit that doesn't fit beside everything else: ${gb(b.reserveBytes)} is kept for the server, database and Docker` +
      `${bytes ? `, other containers are allowed ${gb(bytes)} (${names})` : ""}, and each other runner is counted at ${gb(b.peerIdleBytes)} while idle.${short}${stale}${unlimited}\n\n` +
      `What to do: ${envMemoryAction(b, "sizes the runners itself")}lower Settings → Server and runner → Limits and checks → Agents at once` +
      `${biggest ? `, give ${biggest} a smaller memory limit` : ""}, or add memory. This card closes itself once the limits fit.`
    );
  }
  const others = b.others.length ? ` Other containers' limits: ${b.others.map((o) => `${o.name} ${gb(o.memoryBytes)}`).join(", ")}.` : "";
  const unlimited = b.unlimited.length ? ` Running with no memory limit (covered only by the ${gb(b.reserveBytes)} kept back): ${b.unlimited.join(", ")}.` : "";
  const runners = Math.max(b.runnersBytes, b.actualRunnersBytes ?? 0);
  const stale = (b.actualRunnersBytes ?? 0) > b.runnersBytes ? ` (some runners still have the larger limits they were made with; they get their share at their next restart)` : "";
  return (
    `The memory limits on this ${gb(b.hostBytes)} machine add up to more than it has: Boss Man's runners ${gb(runners)}${stale} plus other containers ${gb(b.otherLimitedBytes + (b.guardBytes ?? 0))}, ` +
    `against ${gb(b.hostBytes - b.reserveBytes)} once ${gb(b.reserveBytes)} is kept for the server, database and Docker.${others}${unlimited} ` +
    `If they all fill up at once the machine runs out of memory and the server and database stall.\n\n` +
    `What to do: ${envMemoryAction(b, "shares the memory out itself")}lower Settings → Server and runner → Limits and checks → Agents at once, give the other containers smaller limits, or add memory. ` +
    `This card closes itself once the limits fit.`
  );
}

/**
 * BOS-4103: the server and database have a memory limit (compose: 3g and 2g), and the host reserve covers them. This warns before
 * either reaches it: at RESERVED_NEAR_SHARE of its limit (the highest readings are 0.55 GB and about 1.0 GB, so 2.4 and 1.6 GB are
 * well above anything seen), and it closes once every one is under RESERVED_CALM_SHARE. The server's own memory also has the earlier
 * 60% card of server-health.ts (BOS-640); this one is the only warning for the database, whose memory only the launcher can read.
 */
export const RESERVED_NEAR_SHARE = 0.8;
export const RESERVED_CALM_SHARE = 0.7;
export const RESERVED_MEMORY_ALERT_KEY = "alert:reserved-memory-near";
export const RESERVED_USE_KEY = "reserved_memory_use";
type ReservedKind = "server" | "database";
type SavedReserved = { at: string; near: string[]; calm: boolean; raised: ReservedKind[] };

type Reading = { name: string; memoryBytes: number; usedBytes?: number };
const share = (r: Reading) => (r.usedBytes !== undefined && r.memoryBytes > 0 ? r.usedBytes / r.memoryBytes : null);
/** By kind, not name: an update swaps the server's colour, so the container that raised the card may be gone for good. */
const kindOf = (name: string): ReservedKind => (/(^|[-_])db([-_]\d+)?$/.test(name) ? "database" : "server");

/** The card's text: which container, how much of its limit, and what to do. Never names a path or a host. */
export function reservedMemoryText(reads: Reading[], imageInstall = false): string {
  const near = reads.filter((r) => (share(r) ?? 0) >= RESERVED_NEAR_SHARE);
  const list = near.map((r) => `${r.name} is using ${gb(r.usedBytes!)} of its ${gb(r.memoryBytes)} limit (${Math.round(share(r)! * 100)}%)`).join("; ");
  const restart = imageInstall
    ? "restart it by running `docker restart $(docker ps -q --filter label=com.bossman.colour)` on the machine that runs Boss Man (not yet confirmed on a real image install)"
    : "restart it (Settings → Server and runner → Updates → Restart the server)";
  const room = imageInstall
    ? "To give the database more room, raise BOSSMAN_DB_MEMORY in images.env, then run `docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy` in the install folder, which restarts the database at once. " +
      "The server's limit is read by the updater, and there is no tested way to re-create that after an update in the app."
    : "To give a container more room, raise BOSSMAN_SERVER_MEMORY or BOSSMAN_DB_MEMORY in the .env the stack starts with, then re-create that container: the server with Restart the server, " +
      "the database with `docker compose up -d --no-deps db` in your Boss Man folder, with the same `-f` files you start Boss Man with, if any. The database stops for a few seconds.";
  return (
    `Before it reaches its memory limit: ${list}. At the limit the system kills what is using the memory. The server then restarts, so pages stop for a minute or two and running work is picked up again afterwards; ` +
    `the database usually recovers by itself, dropping its connections for a few seconds. ` +
    `The usual readings are under 1 GB for the server and about 1 GB for the database, so this is far above normal.\n\n` +
    `What to do: if the server is the one, ${restart}; if the database is, ask the CEO to look at what is running long queries. ` +
    `${room} The guide "Tune and troubleshoot" lists both settings (0 lifts a limit). ` +
    `This card closes itself once the server and the database both give a reading under ${Math.round(RESERVED_CALM_SHARE * 100)}% of their limits.`
  );
}

/**
 * True while the launcher still counts this install's own server or database as other containers: one from before BOS-4103, which
 * sends no `reserved` list. On a source install it is only rebuilt by "Build and update runners", after the server that set the limits.
 */
export function countsOwnServerOrDb(b: LauncherBudget | null | undefined): boolean {
  return !!b && b.reserved === undefined && b.others.some((o) => !o.runner && o.memoryBytes > 0 && /(^|[-_])(server|server-blue|server-green|db)([-_]\d+)?$/.test(o.name));
}

/**
 * BOS-4103: whether to start a recreate for this runner: it is off its plan (runnerOff), except that while countsOwnServerOrDb the
 * plan is too small, so only growth, or fewer check slots that the saved "Checks at once" asks for, counts.
 */
export function runnerDue(r: RunnerRow, lc: Pick<LauncherChecks, "slots" | "memoryBytes" | "budget" | "requested">): boolean {
  if (!runnerOff(r, lc)) return false;
  if (!countsOwnServerOrDb(lc.budget)) return true;
  return (r.plannedBytes ?? lc.memoryBytes) > r.memoryBytes || (r.plannedSlots ?? lc.slots) > r.slots || (lc.requested !== null && r.slots > lc.requested);
}

/** For the closer: the last reading (from the launcher, in the last 10 minutes) has every limited container under RESERVED_CALM_SHARE. */
export async function reservedMemoryOkReason(db: Db, now: Date): Promise<string | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RESERVED_USE_KEY));
  const v = row?.value as Partial<SavedReserved> | undefined;
  if (!v || v.calm !== true || typeof v.at !== "string" || now.getTime() - Date.parse(v.at) > 10 * 60_000) return null;
  return `the server and database are under ${Math.round(RESERVED_CALM_SHARE * 100)}% of their memory limits again`;
}

/**
 * BOS-4032: after each reconciler pass, keeps the launcher's budget and raises one card while runners and other containers are
 * promised more memory than the machine has. It starts with the CEO (who can hand it to the owner) and closes itself
 * (runnerMemoryFits) once the sums fit. An older launcher sends no budget: nothing is kept or raised.
 */
export function runnerBudgetWatch(db: Db, deps: { now?: () => Date; homeCompany: () => Promise<string | null>; raise: (input: AlertInput) => Promise<unknown>; isOpen?: (dedupeKey: string) => Promise<boolean>; imageInstall?: boolean }) {
  const now = deps.now ?? (() => new Date());
  const isOpen = deps.isOpen ?? (async (key: string) => (await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, key), eq(decisions.status, "open"))).limit(1)).length > 0);
  /** BOS-4103: keeps the last reading of the server's and database's memory, and raises one card while any is near its limit. */
  async function reservedUse(b: LauncherBudget): Promise<void> {
    const all = b.reserved ?? [];
    const reads = all.filter((r) => share(r) !== null);
    // An older launcher, or every reading failed: nothing is kept, so a card already open isn't closed on no news.
    if (!all.length || (!reads.length && all.some((r) => r.memoryBytes > 0))) return;
    const near = reads.filter((r) => share(r)! >= RESERVED_NEAR_SHARE);
    const open = await isOpen(RESERVED_MEMORY_ALERT_KEY);
    const [row] = open ? await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RESERVED_USE_KEY)) : [];
    const before = (row?.value as Partial<SavedReserved> | undefined)?.raised ?? [];
    const raised = [...new Set([...before, ...near.map((r) => kindOf(r.name))])];
    // Every limited one needs a reading of its own, and whichever raised the card must be there: a stopped or unread one is not calm.
    const calm = all.every((r) => r.memoryBytes <= 0 || (share(r) ?? 1) < RESERVED_CALM_SHARE) && raised.every((k) => all.some((r) => kindOf(r.name) === k));
    const value: SavedReserved = { at: now().toISOString(), near: near.map((r) => r.name), calm, raised };
    await db.insert(settings).values({ key: RESERVED_USE_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    if (!near.length || open) return;
    const companyId = await deps.homeCompany();
    if (!companyId) return;
    await deps.raise({
      companyId,
      kind: "reserved_memory_near",
      from: "ceo",
      why: "only the CEO or the owner can restart the server or change the host's .env",
      question: reservedMemoryText(reads, deps.imageInstall),
      dedupeKey: RESERVED_MEMORY_ALERT_KEY,
      clearWhen: [{ kind: "reservedMemoryOk" }],
      context: { reservedMemory: { containers: reads.map((r) => ({ name: r.name, usedBytes: r.usedBytes, limitBytes: r.memoryBytes })) } },
    });
  }
  return async (b: LauncherBudget | null | undefined): Promise<"none" | "fits" | "open" | "raised"> => {
    if (!b) return "none";
    await reservedUse(b).catch(() => undefined);
    const value: SavedBudget = {
      over: b.over,
      runnersBytes: b.runnersBytes,
      otherLimitedBytes: b.otherLimitedBytes,
      hostBytes: b.hostBytes,
      reserveBytes: b.reserveBytes,
      at: now().toISOString(),
      ...(b.peerIdleBytes !== undefined ? { peerIdleBytes: b.peerIdleBytes, fixedBytes: fixedOthers(b).bytes } : {}),
    };
    await db.insert(settings).values({ key: RUNNER_BUDGET_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    if (!b.over) return "fits";
    if (await isOpen(RUNNER_MEMORY_ALERT_KEY)) return "open";
    const companyId = await deps.homeCompany();
    if (!companyId) return "none";
    await deps.raise({
      companyId,
      kind: "runner_memory_over",
      from: "ceo",
      why: "only the CEO or the owner can change the host's .env or the run limits",
      question: runnerMemoryOverText(b),
      dedupeKey: RUNNER_MEMORY_ALERT_KEY,
      clearWhen: [{ kind: "runnerMemoryFits" }],
      context: { runnerMemory: { ...value, others: b.others, unlimited: b.unlimited } },
    });
    return "raised";
  };
}

/** For the closer: why the card can go (the launcher's last budget fits, read in the last 10 minutes), or null. */
export async function runnerMemoryFitsReason(db: Db, now: Date): Promise<string | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUNNER_BUDGET_KEY));
  const v = row?.value as Partial<SavedBudget> | undefined;
  if (!v || v.over !== false || typeof v.at !== "string" || now.getTime() - Date.parse(v.at) > 10 * 60_000) return null;
  // BOS-4106 (infra review): with ceilings the runners' limits are not meant to add up under the host, so don't print their sum.
  if (typeof v.peerIdleBytes === "number")
    return `the runners' memory limits fit the machine again (on ${gb(v.hostBytes ?? 0)} with ${gb(v.reserveBytes ?? 0)} kept back and ${gb(v.fixedBytes ?? 0)} for other containers, each runner can reach its limit while the other runners are idle at ${gb(v.peerIdleBytes)} each)`;
  return `the runners' memory limits fit the machine again (${gb(v.runnersBytes ?? 0)} for runners, ${gb(v.otherLimitedBytes ?? 0)} for other containers, on ${gb(v.hostBytes ?? 0)} with ${gb(v.reserveBytes ?? 0)} kept back)`;
}

function sameNeeds(a: CompanyNeeds, b: CompanyNeeds | undefined): boolean {
  if (!b) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k]!.agents === b[k]!.agents && a[k]!.checks === b[k]!.checks);
}

type Deps = {
  slots: () => Promise<number>;
  /** BOS-1498: the agents number (agentsAtOnce) that sizes the runner's memory. */
  agents?: () => Promise<number>;
  /** BOS-4032: each company's own need (readCompanyNeeds), so the launcher sizes all runners together against the host. */
  companies?: () => Promise<CompanyNeeds>;
  /** BOS-4032: told the launcher's budget after each pass (runnerBudgetWatch). */
  onBudget?: (b: LauncherBudget | null | undefined) => Promise<unknown>;
  launch: { enabled: boolean; setChecks: (n: number, agents?: number, companies?: CompanyNeeds) => Promise<void>; checks: () => Promise<LauncherChecks | null> };
  /** Whether a drain or hold is already going (a second start would only join it). */
  holdActive: () => Promise<boolean>;
  /** BOS-4360: `why` names each runner off its plan and what differs (offWhy), for the update's record. */
  startDrain: (why: string) => Promise<unknown>;
  now?: () => number;
  /** Least time between two drains this service starts, so a recreate that cannot reach the plan does not hold the runners over and over. */
  cooldownMs?: number;
  /** Passes in a row a runner must be off its share before a drain, while the machine isn't over-promised (default SETTLE_PASSES). */
  settlePasses?: number;
  /** BOS-4484: true while an on-demand staging deploy is actively running, so transient staging containers don't churn runners or raise a false memory alert. */
  stagingRunning?: () => Promise<boolean>;
};

/** BOS-4484: max age of a staging-status.json "running" entry that defers runner drains/alerts (past STAGING_TIMEOUT_SECONDS = 1800s). */
export const STAGING_TRANSIENT_CAP_MS = 35 * 60_000;
/** BOS-4484: true while an on-demand staging deploy is actively running and fresh; fails open (false) if stale, far-future or unreadable. */
export function isTransientStagingRun(st: { result?: string; started?: string; at?: string } | null | undefined, nowMs = Date.now()): boolean {
  if (st?.result !== "running") return false;
  const started = Date.parse(st.started || st.at || "");
  if (!Number.isFinite(started)) return false;
  const age = nowMs - started;
  return age >= -60_000 && age < STAGING_TRANSIENT_CAP_MS;
}

/** BOS-4032 (infra review): the reconciler runs once a minute, so 3 passes is about 3 minutes of the same drift. */
export const SETTLE_PASSES = 3;

export function checkLimitReconciler(deps: Deps) {
  const now = deps.now ?? Date.now;
  const cooldown = deps.cooldownMs ?? 10 * 60_000;
  const settle = deps.settlePasses ?? SETTLE_PASSES;
  let lastStart = -Infinity;
  let offPasses = 0;
  return {
    /** One pass: push the setting if the launcher has another, then drain the runners that are off the plan. Returns what it did. */
    async step(): Promise<"off" | "ok" | "pushed" | "draining" | "waiting" | "settling"> {
      if (!deps.launch.enabled) return "off";
      const setting = await deps.slots();
      let lc = await deps.launch.checks();
      if (!lc) return "off"; // launcher off, unreachable or too old: nothing to compare
      let did: "ok" | "pushed" = "ok";
      const agents = await deps.agents?.();
      // A launcher too old for the agents number reports no `agents` at all: only the slots are compared, so it isn't pushed every minute.
      const agentsOff = agents !== undefined && lc.agents !== undefined && lc.agents !== agents;
      // BOS-4032: a launcher that reports a `budget` (null or not) takes the per-company list; an older one never sees it.
      const companies = lc.budget !== undefined ? await deps.companies?.() : undefined;
      const companiesOff = companies !== undefined && !sameNeeds(companies, lc.companies);
      if (lc.requested !== setting || agentsOff || companiesOff) {
        await deps.launch.setChecks(setting, agents, companies);
        lc = (await deps.launch.checks()) ?? lc;
        did = "pushed";
      }
      // BOS-4484: during an active on-demand staging deploy, skip budget alerts and drains so a 2-4 minute smoke run
      // doesn't bounce production's runner down from 2 check slots to 1 and back; resets offPasses so normal settling resumes once staging stops.
      if (await deps.stagingRunning?.()) {
        offPasses = 0;
        return "waiting";
      }
      // BOS-4103: a launcher not yet rebuilt takes the new server and database limits off the runners' room. Its budget would raise a
      // false over-the-machine card and its smaller plan would restart runners, so neither is acted on (runnerDue).
      if (!countsOwnServerOrDb(lc.budget)) await deps.onBudget?.(lc.budget);
      // Each runner against its own planned size when the launcher gives one (BOS-4032), else against the one plan.
      const off = lc.runners.filter((r) => runnerOff(r, lc!));
      if (!off.length) {
        offPasses = 0;
        return did;
      }
      if (!off.some((r) => runnerDue(r, lc!))) {
        offPasses = 0;
        return "waiting";
      }
      // Infra review: while the machine is not over-promised, a runner off its share must stay off for SETTLE_PASSES passes in a
      // row before every company is drained for it, so another stack recreating a runner (a minute or two) doesn't swap ours.
      // Over-promised, or from a launcher that doesn't share the host, it drains at once as before.
      offPasses++;
      if (lc.budget && !lc.budget.over && offPasses < settle) return "settling";
      if (await deps.holdActive()) return "waiting";
      if (now() - lastStart < cooldown) return "waiting";
      lastStart = now();
      await deps.startDrain(`Boss Man's once-a-minute runner sizing check found that ${offWhy(lc)}`);
      return "draining";
    },
  };
}
