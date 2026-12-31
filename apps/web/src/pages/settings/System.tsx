import { useEffect, useState } from "react";
import { api, ApiError, type Company } from "../../api";
import { stopRun } from "../../stop-run";
import { useOlder, usePoll } from "../../hooks";
import { ShowOlder } from "../../components/ShowOlder";
import { inForceHeadline, inForceReason, type LimitInForce } from "../../limit-in-force";
import { setHold, useHold } from "../../hold";
import { MoreAbout } from "../../components/MoreAbout";
import { Loader } from "../../components/Loader";
import { Breakdown } from "../../components/Breakdown";
import { CHECK_PEAK_GB, SCRATCH_TICKET_CEILING_BYTES, workInHandSettingsLine, type Breakdown as BreakdownData } from "@boss-man/shared";
import { LoadError } from "../../components/LoadError";
import { NumberField } from "../../components/NumberField";
import { when } from "../Runs";
import { plainText } from "../../components/MessageText";
import { DraftTextarea } from "../../components/DraftTextarea";
import { SaveButton } from "../../components/SaveButton";
import { Section, useAction } from "./shared";
import { GuideLink } from "../../guide-links";
import { CheckWorkers, type CheckWorkerView } from "./CheckWorkers";
import { ReleaseNotice, releaseNoticeAsks, type ReleaseWatchView } from "./ReleaseNotice";
import { DEFAULT_POLICY, policyLine, policyValid, SlotSplitFields, type SlotPolicy } from "./SlotSplit";
import { screenName, speedMs, slowestScreens, type OwnerRouteSpeed } from "./screen-speed";
import { LiveState, RUNNER_APPROVED_REPLY, RUNNER_QUEUED_REPLY, atTime, historyTag, HistoryReason, historyWaitingOn, historyWhat, holdWordsLocal, inAbout, runnerProgress, trialRunnerLine, updateStatus, type RunnerProgress, type DeployWaitView, type HistoryRow, type MaintenanceView, type Report, type SelfDeployView, type UpdateStatus, type WrapUpRun, type WrapUpStatus } from "./updates";

/**
 * BOS-2701: why "Build and update runners" can't take a press now, or null when it can. The server queues a press at
 * every stage of an update, including the minute after a deploy when the host's offer is gone; it refuses only when the
 * deployer never reported or is late. Then the button is disabled with this one line, and nothing on the panel says "press".
 * Kept here, not in updates.tsx, because App.tsx loads updates.tsx on first load and this belongs to the lazy Settings page.
 */
/** BOS-3850: Settings -> Updates' waiting block (what is waiting, why, when Boss Man asks again). */
export function DeployWaiting({ w }: { w: NonNullable<UpdateStatus["deployWaiting"]> }) {
  return (
    <div className="upd-deploy-waiting" data-testid="deploy-waiting">
      <p className="upd-waiting-say" data-testid="deploy-waiting-say">{w.say}</p>
      <p className="upd-waiting-why" data-testid="deploy-waiting-why">{w.why}</p>
      {w.asksAgain && <p className="upd-waiting-again" data-testid="deploy-waiting-again">{w.asksAgain}</p>}
    </div>
  );
}

export function runnerPressBlocked(v: SelfDeployView): string | null {
  const d = v.deployer;
  if (v.available || (d?.reportedAt && !d.late)) return null;
  return d?.reportedAt
    ? `Build and update runners is ready again once the host deployer reports; it last reported ${when(d.reportedAt)}.`
    : "Build and update runners is ready once the host deployer has reported for the first time.";
}

/** The company's workspace disk cap (R54, BOS-274): over it, the owner hears once a day; nothing is stopped. */
export function WorkspaceDisk({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const [gb, setGb] = useState(company.diskCapBytes != null ? String(+(company.diskCapBytes / 1024 ** 3).toFixed(1)) : "");
  const [base, setBase] = useState(gb);
  const [saved, setSaved] = useState(false);
  const act = useAction();
  const n = Number(gb);
  const valid = Number.isInteger(n) && n >= 1 && n <= 100_000;
  return (
    <Section id="workspace-disk-h" title="Workspace disk">
      <p className="muted" style={{ fontSize: 14 }}>
        Each ticket keeps its working files on the runner's disk while it is being worked on. Once it is finished or cancelled, they are cleared automatically, usually within a day and sometimes after about a week. When the company's workspaces grow past the amount below, Boss Man tells you once a day and names the biggest ones. It is a warning only: it never stops runs or refuses new workspaces.
      </p>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <label htmlFor="disk-cap">
          Most disk to use (GB)
        </label>
        <input id="disk-cap" type="number" min={1} max={100000} step={1} placeholder="20" value={gb} onChange={(e) => setGb(e.target.value)} style={{ width: 100 }} />
        <SaveButton
          dirty={gb !== base}
          saved={saved}
          busy={act.busy}
          disabled={!valid}
          onClick={() =>
            void act.run(async () => {
              await api(`/api/companies/${company.id}`, { method: "PATCH", body: { diskCapGb: n } });
              setBase(gb);
              setSaved(true);
              onChanged();
              return "Saved. It applies at the next hourly clean-up.";
            })
          }
        />
      </div>
      <p className="muted" style={{ fontSize: 13 }}>
        {company.diskCapBytes != null ? `Currently ${(company.diskCapBytes / 1024 ** 3).toFixed(1)} GB.` : "Currently the server default, 20 GB."}
      </p>
      {act.view}
    </Section>
  );
}

type ServerHealthView = {
  disk: { freeBytes: number; totalBytes: number; freePercent: number } | null;
  database: { bytes: number | null; dayAgoBytes: number | null; weekAgoBytes: number | null; growthPercent7d: number | null };
  history?: { day: string; bytes: number }[];
  diskHistory?: { day: string; usedBytes: number; totalBytes: number }[];
  diskTrend?: { perDayBytes: number; growthPercent7d: number; daysToFull: number | null } | null;
  /** BOS-2919: Docker's disk use by category, with the size 7 days ago when a week-old reading exists. */
  docker?: { key: "images" | "buildCache" | "volumes" | "containers"; sizeBytes: number; reclaimableBytes: number; weekAgoBytes: number | null }[];
  /** BOS-3455: the used space as parts that add up to it, with "Not itemised" as the rest. Absent from an older server. */
  breakdown?: DiskBreakdownView | null;
  /** BOS-3455: the database's biggest tables today. */
  biggestTables?: { name: string; bytes: number; weekAgoBytes?: number | null }[];
  /** BOS-4108 / BOS-4655: memory in use by container part with the total, the containers whose log has no size limit (and any whose memory was not read). Absent from an older server. */
  memory?: {
    totalBytes: number | null;
    parts: { key: string; label: string; kind: "server" | "database" | "runner" | "other"; memoryBytes: number; memoryLimitBytes: number | null }[];
    noLogLimit: string[];
    missingMemory?: string[];
    logSizeNotMeasured?: boolean;
    readAt?: string | null;
  } | null;
  /** BOS-4108 / BOS-4655: why memory is null: the image-install updater has not reported yet, or the host report has not included it. */
  memoryMissing?: "image-install" | "host-report" | null;
  /** BOS-4655: ISO timestamp when container memory was last read, when that reading is too old to present as current. */
  memoryStaleSince?: string | null;
  /** BOS-4051: tickets whose kept scratch is over the per-ticket ceiling, biggest first. Absent from an older server. */
  scratch?: { ticketId: string; title: string; bytes: number }[];
  limits: { statementTimeouts: number; poolFull: number };
  /** BOS-4241: last 24 hours' GitHub writes per kind and token from the hourly write limiter. */
  githubWrites?: GithubWriteHealthView;
  slowQueries: { seconds: number; query: string }[];
  /** BOS-4319: active GitHub rate-limit waits (repositories Boss Man is waiting on and until when). Absent from an older server. */
  githubRateLimits?: { repo: string; until: string; tokenName?: string; status?: number }[];
  warnings: string[];
  /** BOS-3623: each screen's typical and slowest load time over the last day, route patterns only. Null when unmeasured; absent from an older server. */
  screenSpeed?: { windowMs: number; since: string; routes: OwnerRouteSpeed[]; droppedPatterns?: number } | null;
};
export type GithubWriteHealthView = {
  windowHours: 24;
  defaultCap: number;
  total: number;
  queued: number;
  nextSlotAt: string | null;
  byToken: Array<{
    token: "GIT_CI_TOKEN" | "GIT_TOKEN";
    total: number;
    lastHour: number;
    cap: number;
    queued: number;
    nextSlotAt: string | null;
    counts: { push: number; branch_delete: number; rerun: number; cancel: number };
  }>;
};
type DiskBreakdownView = BreakdownData;
const healthGb = (b: number | null) => (b === null ? "not available" : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(0)} MB` : `${(b / 1024 ** 3).toFixed(1)} GB`);

/** BOS-3729: one UTC day of updates against the price of them, from the settings route (update-impact.ts). */
export type UpdateImpactDay = { day: string; serverUpdates: number; runnerUpdates: number; heldMinutes: number; restartedMerges: number };

/** Minutes as the owner reads them: "0", "32m" or "2h 05m". */
export function heldTimeWords(minutes: number): string {
  if (!(minutes > 0)) return "0";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A UTC day in the short form the table uses ("24 Nov"), so it stays on one line on a phone. */
export function shortDay(day: string): string {
  const [, m, d] = day.split("-");
  const month = MONTHS[Number(m) - 1];
  return month && d ? `${Number(d)} ${month}` : day;
}

const impactHead = { padding: "4px 8px 4px 0", fontWeight: 600, verticalAlign: "bottom" as const };
const impactCell = { padding: "4px 8px 4px 0", whiteSpace: "nowrap" as const };

/**
 * BOS-3729: the table itself, split from the fetching so a render test can drive it with fixed days. It shows the
 * price of frequent updates beside the updates themselves, and nothing here changes what Boss Man does.
 */
export function UpdateImpactTable({ days }: { days: UpdateImpactDay[] }) {
  const totalUpdates = days.reduce((n, d) => n + d.serverUpdates + d.runnerUpdates, 0);
  const totalHeld = days.reduce((n, d) => n + d.heldMinutes, 0);
  return (
    <>
      <p className="muted" style={{ fontSize: 14 }}>
        The price of keeping Boss Man up to date, per day for the last 14 days: how many times the server was updated or restarted and the runners were updated, how long new runs and checks were kept from starting while an update waited, and how many merges a new server had to start again. Over 14 days that is {totalUpdates} update{totalUpdates === 1 ? "" : "s"} and {heldTimeWords(totalHeld)} of held starts. Nothing here changes what Boss Man does; it only makes the cost of frequent updates visible so it can be judged.
      </p>
      <div style={{ overflowX: "auto" }} data-testid="update-impact">
        <table className="update-impact" style={{ borderCollapse: "collapse", fontSize: 13, width: "100%", minWidth: 0 }}>
          <thead>
            <tr className="muted" style={{ textAlign: "left" }}>
              <th style={{ ...impactHead, whiteSpace: "nowrap" }}>Day</th>
              <th style={impactHead}>Server updates</th>
              <th style={impactHead}>Runner updates</th>
              <th style={impactHead}>Held starts</th>
              <th style={impactHead}>Merges restarted</th>
            </tr>
          </thead>
          <tbody>
            {days.length === 0 ? (
              <tr>
                <td colSpan={5} className="muted">Nothing recorded yet; the days fill in as updates happen.</td>
              </tr>
            ) : (
              days.map((d) => (
                <tr key={d.day}>
                  <td style={impactCell} title={d.day}>{shortDay(d.day)}</td>
                  <td style={impactCell}>{d.serverUpdates}</td>
                  <td style={impactCell}>{d.runnerUpdates}</td>
                  <td style={impactCell}>{heldTimeWords(d.heldMinutes)}</td>
                  <td style={{ padding: "4px 0", whiteSpace: "nowrap" }}>{d.restartedMerges}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

/**
 * BOS-3729: the last 14 UTC days of server and runner updates beside how long new run starts were held for an
 * update and how many merges a switch restarted. It only measures the price of frequent updates so it can be
 * judged; nothing here changes what Boss Man does. Read-only, and it fills in by itself as records accumulate.
 */
export function UpdateImpact({ companyId }: { companyId?: string }) {
  const query = companyId ? `?companyId=${encodeURIComponent(companyId)}` : "";
  const view = usePoll((signal) => api<{ days: UpdateImpactDay[] }>(`/api/maintenance/update-impact${query}`, { signal }), 60_000, `update-impact:${companyId ?? "default"}`);
  const days = view.data?.days ?? [];
  return (
    <Section id="update-impact-h" title="Updates and held starts">
      {view.error ? (
        <LoadError what="the update figures" message={view.error.message} onRetry={view.reload} />
      ) : (
        <UpdateImpactTable days={days} />
      )}
    </Section>
  );
}
const healthChange = (diff: number) => `${diff < 0 ? "−" : "+"}${healthGb(Math.abs(diff))}`;
const formatUtcUntil = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : iso;
};
const DAY_MS = 86_400_000;

/** BOS-4319: shows when Boss Man is waiting on a GitHub rate-limit refusal, naming each repository and until when. */
export function GithubRateLimitLine({ limits }: { limits: ServerHealthView["githubRateLimits"] }) {
  const rows = limits ?? [];
  if (!rows.length) return null;
  return (
    <li data-testid="health-github-rate-limit" style={{ overflowWrap: "anywhere" }}>
      <strong>Waiting on GitHub:</strong>{" "}
      {rows.map((r, i) => (
        <span key={`${r.repo}:${r.until}`}>
          {i > 0 ? "; " : ""}
          rate-limited on {r.repo}, waiting until {formatUtcUntil(r.until)}
        </span>
      ))}
      . Calls to {rows.length === 1 ? "that repository" : "those repositories"} with either token wait until then.
    </li>
  );
}

/** BOS-2487: one row per recorded day with the change from the day before; a day that grew over 10% is marked. */
export function DbHistory({ history }: { history: { day: string; bytes: number }[] | undefined }) {
  const rows = history ?? [];
  if (!rows.length) return null;
  return (
    <details data-testid="health-db-history" style={{ fontSize: 14, marginTop: 6 }}>
      <summary>Database size, last 14 days</summary>
      {rows.length < 14 && <p className="muted" style={{ margin: "4px 0" }}>{rows.length === 1 ? "1 day recorded so far" : `${rows.length} days recorded so far`}</p>}
      <div style={{ overflowX: "auto" }}>
      <table style={{ borderCollapse: "collapse" }}>
        <tbody>
          {rows.map((r, i) => {
            const prev = rows[i - 1];
            const consecutive = prev && Date.parse(r.day) - Date.parse(prev.day) === DAY_MS;
            const diff = consecutive ? r.bytes - prev.bytes : null;
            const jump = consecutive && prev.bytes > 0 && r.bytes / prev.bytes - 1 > 0.1;
            return (
              <tr key={r.day} data-testid={jump ? "health-db-jump" : undefined} style={jump ? { fontWeight: 600 } : undefined}>
                <td style={{ paddingRight: 16 }}>{r.day}</td>
                <td style={{ paddingRight: 16 }}>{healthGb(r.bytes)}</td>
                <td className={jump ? "error" : "muted"}>{diff === null ? "" : healthChange(diff)}{jump ? " (grew over 10%)" : ""}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    </details>
  );
}

/** BOS-2918: the same table for the data disk's used space, with the 7-day trend line above it when a week-old reading exists. */
export function DiskHistory({ history, trend }: { history: { day: string; usedBytes: number; totalBytes: number }[] | undefined; trend: { perDayBytes: number; growthPercent7d: number; daysToFull: number | null } | null | undefined }) {
  const rows = history ?? [];
  if (!rows.length) return null;
  return (
    <details data-testid="health-disk-history" style={{ fontSize: 14, marginTop: 6 }}>
      <summary>Disk used, last 14 days</summary>
      {trend && (
        <p className="muted" style={{ margin: "4px 0" }} data-testid="health-disk-trend">
          7-day rate: {healthChange(trend.perDayBytes)} a day ({trend.growthPercent7d}% of the disk){trend.daysToFull !== null ? `, full in about ${trend.daysToFull} days at that rate` : ", not filling"}.
        </p>
      )}
      {rows.length < 14 && <p className="muted" style={{ margin: "4px 0" }}>{rows.length === 1 ? "1 day recorded so far" : `${rows.length} days recorded so far`}</p>}
      <div style={{ overflowX: "auto" }}>
      <table style={{ borderCollapse: "collapse" }}>
        <tbody>
          {rows.map((r, i) => {
            const prev = rows[i - 1];
            const consecutive = prev && Date.parse(r.day) - Date.parse(prev.day) === DAY_MS;
            const diff = consecutive ? r.usedBytes - prev.usedBytes : null;
            return (
              <tr key={r.day}>
                <td style={{ paddingRight: 16 }}>{r.day}</td>
                <td style={{ paddingRight: 16 }}>{healthGb(r.usedBytes)} of {healthGb(r.totalBytes)}</td>
                <td className="muted">{diff === null ? "" : healthChange(diff)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    </details>
  );
}

/** BOS-2919: Docker's disk use by category, with the 7-day change and how much can be freed, or null when not measured. */
export function DockerLine({ docker }: { docker: ServerHealthView["docker"] }) {
  const rows = (docker ?? []).filter((d) => d.sizeBytes > 0 || d.reclaimableBytes > 0);
  if (!rows.length) return null;
  const NAME: Record<string, string> = { images: "Images", buildCache: "Rebuild leftovers", volumes: "Volumes", containers: "Containers" };
  return (
    <li data-testid="health-docker">
      Docker:{" "}
      <details style={{ display: "inline-block", fontSize: 14, verticalAlign: "top" }}>
        <summary>{rows.map((r) => `${NAME[r.key]} ${healthGb(r.sizeBytes)}`).join(" · ")}</summary>
        <p className="muted" style={{ margin: "4px 0" }}>
          What Docker keeps on the disk. <strong>Rebuild leftovers</strong>: pieces Docker keeps on the disk to speed up building a server update; they are safe to clear.
        </p>
        <div style={{ maxWidth: "100%", overflowX: "auto", marginTop: 4 }}>
          {/* stack-table: on a phone each row stacks as label/value lines so a figure is never squeezed into slivers (BOS-3137, BOS-4895). */}
          <table className="table stack-table" style={{ borderCollapse: "collapse", minWidth: 0, width: "100%" }}>
            <tbody>
              {rows.map((r) => {
                const diff = r.weekAgoBytes === null ? null : r.sizeBytes - r.weekAgoBytes;
                const freed = r.reclaimableBytes > 0 ? `${healthGb(r.reclaimableBytes)} that can be freed` : "";
                return (
                  <tr key={r.key}>
                    <td data-label="Category" style={{ paddingRight: 16 }}>{NAME[r.key]}</td>
                    <td data-label="Size" style={{ paddingRight: 16 }}>{healthGb(r.sizeBytes)}</td>
                    <td data-label="7-day change" className="muted" style={{ paddingRight: 16 }}>{diff === null ? "" : `${healthChange(diff)} in 7 days`}</td>
                    <td data-label="Can be freed" className={freed ? "muted" : "muted stack-empty"} style={{ paddingRight: 16 }}>{freed}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </li>
  );
}

/**
 * BOS-3455: where the used space on the data disk goes, as lines that add up to it: every part Boss Man can measure, then
 * "Other" (the used figure minus those), then the used figure itself. A part that another line already holds (the database,
 * which the standard install keeps in a Docker volume) is listed apart, so nobody adds it twice.
 */
export function DiskBreakdown({ breakdown }: { breakdown: DiskBreakdownView | null | undefined }) {
  if (!breakdown) return null;
  return (
    <li data-testid="health-breakdown">
      Where the {healthGb(breakdown.total)} used goes:
      <Breakdown
        id="health"
        breakdown={breakdown}
        format={healthGb}
        change={(value, weekAgo) => `${healthChange(value - weekAgo)} in 7 days`}
        ceilingText={(value, ceiling) => (ceiling === null ? "No size limit set yet" : value > ceiling ? `Should stay under ${healthGb(ceiling)}: over it by ${healthGb(value - ceiling)}` : `Should stay under ${healthGb(ceiling)}`)}
        totalLabel="Used on the disk"
        remainderNote="Not broken down above: the host's own files, other apps on this disk, Boss Man's update backups and any Boss Man folder Boss Man does not measure yet."
      />
    </li>
  );
}

/** BOS-3981: what a database table holds, in the owner's words. Anything else falls to "other records". */
const TABLE_WORDS: Record<string, string> = {
  decisions: "decision cards",
  runs: "runs",
  check_jobs: "check records",
  runner_events: "runner messages",
  notifications: "notifications",
  tickets: "tickets",
  companies: "companies",
  agents: "agents",
  settings: "settings",
  skills: "skills",
  feedback: "feedback",
  features: "features",
  wiki_pages: "wiki pages",
  engagement_messages: "engagement messages",
  ticket_replies: "ticket replies",
  ticket_images: "attachments on tickets",
};
export function tableWords(name: string): string {
  return TABLE_WORDS[name] ?? "other records";
}

/** BOS-3455: the database's biggest tables, so a growing database says what grew. BOS-3981: in the owner's words, not the table names. */
export function BiggestTables({ tables }: { tables: { name: string; bytes: number; weekAgoBytes?: number | null }[] | undefined }) {
  if (!tables?.length) return null;
  // BOS-3476: each part shows its change in 7 days when a week-old reading names it; no reading, no change shown (never a guessed zero).
  const change = (t: { bytes: number; weekAgoBytes?: number | null }) => (typeof t.weekAgoBytes === "number" ? ` (${healthChange(t.bytes - t.weekAgoBytes)} in 7 days)` : "");
  return (
    <p className="muted" style={{ margin: "4px 0", fontSize: 13 }} data-testid="health-tables">
      Biggest parts of the database now: {tables.map((t) => `${tableWords(t.name)} ${healthGb(t.bytes)}${change(t)}`).join(", ")}.
    </p>
  );
}

/** BOS-4108: what each part of Boss Man is using memory for (server, database, each runner, other containers) with
 * the total, and which containers' logs have no size limit and so can grow until the disk is full. Null: the host has
 * reported no per-container readings, so the line says it is not measured here (rather than showing a wrong zero). */
export function MemoryByPart({ memory, missing, staleSince }: { memory: ServerHealthView["memory"]; missing?: ServerHealthView["memoryMissing"]; staleSince?: ServerHealthView["memoryStaleSince"] }) {
  if (!memory) {
    if (staleSince) {
      return (
        <li data-testid="health-memory-stale">
          Memory by part: not read since {when(staleSince)}
          {missing === "image-install"
            ? " (the last reading is out of date; the updater may be down or its Docker read is failing). Log size is not measured on this install."
            : " (the last host report is out of date)."}
        </li>
      );
    }
    if (!missing) return null;
    return (
      <li data-testid="health-memory-not-measured">
        Memory by part: not measured on this install
        {missing === "image-install"
          ? " (the updater has not reported container memory yet, or its last Docker read failed). Log size is not measured on this install."
          : " (the host report has not included it yet, or its last Docker read failed)."}
      </li>
    );
  }
  const memGb = (b: number) => (b < 1024 ** 2 ? `${(b / 1024).toFixed(0)} kB` : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(0)} MB` : `${(b / 1024 ** 3).toFixed(2)} GB`);
  const missingMemory = memory.missingMemory ?? [];
  const readNote = memory.readAt ? `as last read ${when(memory.readAt)}` : "as the host last reported";
  if (memory.totalBytes === null) {
    return (
      <li data-testid="health-memory">
        Memory in use by part{memory.readAt ? ` (${readNote})` : ""}: not read for {missingMemory.length ? missingMemory.join(", ") : "the containers"}.
        {memory.noLogLimit.length ? (
          <span className="error" data-testid="health-log-no-limit"> Logs with no size limit, can grow until the disk is full: {memory.noLogLimit.join(", ")}.</span>
        ) : null}
        {memory.logSizeNotMeasured ? (
          <span className="muted" data-testid="health-log-size-not-measured"> Log size is not measured on this install.</span>
        ) : null}
      </li>
    );
  }
  // Biggest first, but always the total; a part with 0 in use is kept so the list reads as the whole.
  const parts = [...memory.parts].sort((a, b) => b.memoryBytes - a.memoryBytes);
  return (
    <li data-testid="health-memory">
      Memory in use by part ({readNote}; {memGb(memory.totalBytes)} in all{missingMemory.length ? ", partial" : ""}):{" "}
      {parts.map((p) => `${p.label} ${memGb(p.memoryBytes)}${p.memoryLimitBytes !== null ? ` of ${memGb(p.memoryLimitBytes)} allowed` : ""}`).join(" · ")}.
      {missingMemory.length ? (
        <span className="error" data-testid="health-memory-partial"> Memory was not read for {missingMemory.join(", ")}, so the total leaves them out.</span>
      ) : null}
      {memory.noLogLimit.length ? (
        <span className="error" data-testid="health-log-no-limit"> Logs with no size limit, can grow until the disk is full: {memory.noLogLimit.join(", ")}.</span>
      ) : null}
      {memory.logSizeNotMeasured ? (
        <span className="muted" data-testid="health-log-size-not-measured"> Log size is not measured on this install.</span>
      ) : null}
    </li>
  );
}

/**
 * BOS-3623: the 10 slowest of your screens over the last day, typical and slowest load time each. The figures are every
 * owner screen load the server timed (not only the slow ones), from when the server last started. Read-only. The table
 * fits its box on every width (the Screen column wraps; the short number columns keep their place), so on a phone
 * nothing is cut off and the page never scrolls sideways.
 */
export function ScreenSpeed({ speed }: { speed: ServerHealthView["screenSpeed"] }) {
  if (!speed) return null;
  const rows = slowestScreens(speed.routes);
  const since = speed.since ? when(speed.since) : null;
  return (
    <li data-testid="health-screen-speed">
      How long your screens take to load, over the last day{since ? ` (since ${since})` : ""}.
      {rows.length === 0 ? (
        <p className="muted" style={{ margin: "4px 0" }}>No screen has been opened since the server last started.</p>
      ) : (
        <div style={{ maxWidth: "100%", marginTop: 4 }}>
          {/* stack-table: on a phone each row stacks as label/value lines instead of scrolling sideways (styles.css, BOS-3137). */}
          <table className="table stack-table" style={{ width: "100%" }} data-testid="health-screen-speed-table">
            <thead>
              <tr>
                <th>Screen</th>
                <th>Times loaded</th>
                <th>Typical</th>
                <th>Slowest</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.route}>
                  <td data-label="Screen" style={{ overflowWrap: "anywhere" }}>{screenName(r.route)}</td>
                  <td data-label="Times loaded">{r.count}</td>
                  <td data-label="Typical">{speedMs(r.medianMs)}</td>
                  <td data-label="Slowest">{speedMs(r.maxMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted" style={{ margin: "4px 0", fontSize: 13 }} data-testid="health-screen-speed-note">
            Times loaded includes the page's own automatic refreshes.
          </p>
        </div>
      )}
      {speed.droppedPatterns ? (
        <p className="muted" style={{ margin: "4px 0", fontSize: 13 }} data-testid="health-screen-speed-dropped">
          {speed.droppedPatterns} more screen{speed.droppedPatterns === 1 ? "" : "s"} could not be timed: the server is already keeping times for as many screens as it allows.
        </p>
      ) : null}
    </li>
  );
}

/** BOS-4051: kept scratch folders over the per-ticket ceiling, named in the Server health runner-folder list.
 * Nothing is deleted for them: a live ticket's scratch holds its proofs, and its agent is told on its next run to clear it. */
export function BiggestScratch({ scratch }: { scratch: { ticketId: string; title: string; bytes: number }[] | undefined }) {
  if (!scratch?.length) return null;
  return (
    <li className="muted" style={{ listStyle: "none", margin: "4px 0", fontSize: 13 }} data-testid="health-scratch">
      Working files on the runner over the {healthGb(SCRATCH_TICKET_CEILING_BYTES)} size limit: {scratch.map((s) => `${s.title} (${healthGb(s.bytes)})`).join(", ")}. The agent concerned is asked on its next run to clear what it no longer
      needs. Nothing is deleted for being too big, but a folder left untouched for a week is still removed.
    </li>
  );
}

/** BOS-4241: last 24 hours' GitHub writes per kind and token, plus any writes waiting for the hourly budget. */
export function GithubWritesLine({ writes }: { writes: GithubWriteHealthView | undefined }) {
  if (!writes) return null;
  const KINDS: Array<{ key: "push" | "branch_delete" | "rerun" | "cancel"; label: string }> = [
    { key: "push", label: "Pushes" },
    { key: "branch_delete", label: "Deletes" },
    { key: "rerun", label: "Re-runs" },
    { key: "cancel", label: "Cancels" },
  ];
  const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);
  return (
    <li data-testid="health-github-writes" style={{ minWidth: 0 }}>
      GitHub writes (last 24 hours):{" "}
      {writes.total === 0 && writes.queued === 0 ? (
        <span className="muted">none yet (default cap {writes.defaultCap}/hour per token).</span>
      ) : (
        <>
          <strong>{writes.total}</strong> in all
          {writes.queued > 0 && writes.nextSlotAt ? (
            <span className="muted" data-testid="health-github-writes-queued">
              {" "}· {writes.queued} waiting for GitHub budget, next slot at {hhmm(writes.nextSlotAt)} UTC
            </span>
          ) : null}
          <div style={{ display: "grid", gap: 6, marginTop: 6 }}>
            {writes.byToken.map((row) => (
              <div
                key={row.token}
                data-testid={`health-github-writes-${row.token}`}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: "4px 12px",
                  alignItems: "baseline",
                  padding: "6px 10px",
                  border: "1px solid var(--line)",
                  borderRadius: 6,
                  fontSize: 13,
                  minWidth: 0,
                }}
              >
                <span className="mono" style={{ fontWeight: 600 }}>{row.token}</span>
                <span>{row.total} in 24 h ({row.lastHour}/{row.cap} this hour)</span>
                <span className="muted">{KINDS.map((k) => `${k.label}: ${row.counts[k.key]}`).join(" · ")}</span>
                {row.queued > 0 && row.nextSlotAt ? (
                  <span className="muted">
                    {row.queued} queued, next slot at {hhmm(row.nextSlotAt)} UTC
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        </>
      )}
    </li>
  );
}

/** BOS-2380: the server's own disk, database size and query limits, read when the page loads. Read-only: no buttons. */
export function ServerHealth() {
  const view = usePoll((signal) => api<ServerHealthView>("/api/data-health", { signal }), 60_000, "data-health");
  // An answer without the expected parts (an old server, a stub) shows the loader, not a blank page.
  const v = view.data && view.data.database && view.data.limits ? view.data : undefined;
  return (
    <Section id="server-health-h" title="Server health">
      <p className="muted" style={{ fontSize: 14 }}>
        Free space on the disk holding the server's data, where the used space goes (the lines add up to it, and "Not itemised" is what is not broken down), how much of it Docker's images, rebuild leftovers, volumes and containers use, the size of the database, and queries that were cut off or are running long. It also shows, when the host reports it, how much memory each part of Boss Man is using (the server, the database, the runners and other containers) with the total, and names any container whose log has no size limit and so can grow until the disk is full (on image installs, log size is not measured). You get one notice a day when free space drops below 10% or 5 GB, the database grows more than 50% in 7 days, or the disk would be full in under 30 days at its 7-day rate (or grew more than 5% of its size in 7 days); that warning names the Docker part (images, rebuild leftovers, volumes or containers) or the ticket workspaces that grew most, and how much of that Docker part in all can be freed, so you know what to clean up. Nothing is stopped by it. Each Boss Man folder in the list shows the ceiling its clean-up is set to keep it under; the CEO is told, not you, when a folder stays over its ceiling for 24 hours or, with no ceiling, grows 7 days in a row. Below, the 10 slowest of your screens over the last day, with how long each typically takes and the slowest single load.
      </p>
      {view.error && !v ? <LoadError what="server health" message={view.error.message} onRetry={view.reload} /> : !v ? <Loader /> : (
        <>
          {(v.warnings ?? []).map((w) => (
            <p key={w} className="error" role="alert">{w}</p>
          ))}
          <ul style={{ fontSize: 14, margin: 0, paddingLeft: 18, minWidth: 0 }}>
            <GithubRateLimitLine limits={v.githubRateLimits} />
            <li data-testid="health-disk">Data disk: {v.disk ? `${healthGb(v.disk.freeBytes)} free of ${healthGb(v.disk.totalBytes)} (${v.disk.freePercent.toFixed(0)}% free)` : "not available"}<DiskHistory history={v.diskHistory} trend={v.diskTrend} /></li>
            <DiskBreakdown breakdown={v.breakdown} />
            <BiggestScratch scratch={v.scratch} />
            <DockerLine docker={v.docker} />
            <MemoryByPart memory={v.memory} missing={v.memoryMissing} staleSince={v.memoryStaleSince} />
            <li data-testid="health-db">
              Database: {healthGb(v.database.bytes)}. 1 day ago {healthGb(v.database.dayAgoBytes)}, 7 days ago {healthGb(v.database.weekAgoBytes)}
              {v.database.growthPercent7d !== null ? ` (growth: ${v.database.growthPercent7d > 0 ? "+" : ""}${v.database.growthPercent7d}% in 7 days)` : " (growth: not enough history yet)"}. Earlier days fill in as the server keeps one reading a day.
              <BiggestTables tables={v.biggestTables} />
              <DbHistory history={v.history} />
            </li>
            <li data-testid="health-limits">Last 24 hours (since the server started, if less): {v.limits.statementTimeouts} queries cut off for running too long, {v.limits.poolFull} times the connection pool was full.</li>
            <GithubWritesLine writes={v.githubWrites} />
            <li data-testid="health-slow">
              {v.slowQueries?.length ? "Running over 60 seconds now:" : "No query is running over 60 seconds."}
              {(v.slowQueries ?? []).map((q, i) => (
                <div key={i} className="mono" style={{ fontSize: 13 }}>{q.seconds} s: {q.query}</div>
              ))}
            </li>
            <ScreenSpeed speed={v.screenSpeed} />
          </ul>
        </>
      )}
    </Section>
  );
}

/** A clock that ticks every 15 s, so a countdown on the page moves without waiting for the next poll (BOS-953). */
export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** Boss Man's merges record the ticket as `Merge "<title>" (<ticket id>)` (BOS-213). */
const MERGE_SUBJECT = /^Merge "(.*)" \(([^)]*)\)$/;
/** A ticket id, as the brackets of a merge subject hold it (BOS-883); anything else in them is not one. */
const TICKET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The merges waiting to go live, newest first (BOS-875), each with the ticket id from its subject's brackets, or null
 * when they hold no ticket id (BOS-883). Non-merge commits and untitled ones are left out.
 */
function waitingMerges(commits: { subject?: string }[] | undefined): { title: string; ticketId: string | null }[] {
  return (commits ?? []).flatMap((c) => {
    const m = c.subject?.match(MERGE_SUBJECT);
    if (!m?.[1]) return [];
    const id = m[2] ?? "";
    return [{ title: m[1], ticketId: TICKET_ID.test(id) ? id : null }];
  });
}

/** What is waiting to go live, by ticket title, each opening its ticket (BOS-875, BOS-883). Nothing when no merges are waiting. */
function WaitingChanges({ commits }: { commits: { subject?: string }[] | undefined }) {
  const changes = waitingMerges(commits);
  if (!changes.length) return null;
  const shown = changes.slice(0, 5);
  return (
    <div style={{ fontSize: 14 }} data-testid="waiting-changes">
      <p style={{ margin: 0 }}>{changes.length === 1 ? "1 change waiting:" : `${changes.length} changes waiting:`}</p>
      <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
        {shown.map((c, i) => (
          <li key={`${i}:${c.title}`}>
            {c.ticketId ? <a href={`#/tickets/${c.ticketId}`}>{c.title}</a> : c.title}
          </li>
        ))}
      </ul>
      {changes.length > shown.length && <p style={{ margin: "4px 0 0" }}>and {changes.length - shown.length} more</p>}
    </div>
  );
}

/**
 * The runner trial and any rate-limit wait (BOS-953), both counted from their own time so they never show the
 * host's frozen text and never disagree with the BLUE/GREEN rows (the trial comes from the same colour probe).
 * Pure, so a layout test can render it on its own.
 */
export function TrialLines({ trial, wait, now, queue, cancelled, held, failureHolds, wrapNamesRunner, pressBlocked, runnerUpdate }: { /** BOS-3240: the server's answer to "is a runner update needed?" (null: no runner, so nothing to say about one). */ runnerUpdate?: SelfDeployView["runnerUpdate"]; trial?: { endsAt: string } | null; wait?: { until: string; target?: string } | null; now: number; queue?: { startsAt: string | null; why: string; blocked?: string | null } | null; cancelled?: { why: string } | null; held?: { commit: string } | null; failureHolds?: { subject: string; words: string; notNow?: boolean }[]; /** BOS-2672: the wrap-up line above already names the runner update and its time, so it isn't said twice. */ wrapNamesRunner?: boolean; /** BOS-2701: the button can't take a press now, so the trial line doesn't invite one. */ pressBlocked?: boolean }) {
  const trialOver = wrapNamesRunner || (trial ? Date.parse(trial.endsAt) <= now : false);
  if (wrapNamesRunner) queue = null;
  const waitOver = wait ? Date.parse(wait.until) <= now : false;
  // BOS-3079: with a server hold and a runner hold both saying to wait, the advice is said once, not twice.
  const holds = failureHolds ?? [];
  const bothWait = holds.filter((h) => h.notNow !== false).length > 1;
  const answer = trialRunnerLine(runnerUpdate ?? null, !!pressBlocked);
  const trialLine = queue
    ? queue.blocked
      ? null
      : "The runner update is queued; it starts by itself when the trial ends."
    : pressBlocked
      ? [answer, "Nothing new starts meanwhile; fewer merge checks run and fewer runs start."].filter(Boolean).join(" ")
      : answer;
  return (
    <>
      {/* BOS-2562: a failed update is held during diagnosis, so no Deploy card is on the queue. The server's words, one line per hold. BOS-3090: the failure time shows in the browser's own zone, the box's form. */}
      {holds.map((h) => {
        const words = holdWordsLocal(h);
        return (
          <p className="muted" role="status" key={h.subject} data-testid="failure-hold" style={{ fontSize: 14, overflowWrap: "anywhere" }}>
            {bothWait ? words.replace(/ Trying again now may fail the same way, so wait until we tell you a retry is safe\./, "").replace(/: wait until we tell you a retry is safe\./, ".") : words}
          </p>
        );
      })}
      {bothWait && (
        <p className="muted" role="status" data-testid="failure-hold-advice" style={{ fontSize: 14, overflowWrap: "anywhere" }}>
          Wait until we tell you a retry is safe.
        </p>
      )}
      {trial && !trialOver && trialLine && (
        <p className="muted" role="status" data-testid="runner-trial" style={{ fontSize: 14, overflowWrap: "anywhere" }}>
          {/* BOS-3079: the trial's end is named once (the status box's sentence says it). BOS-3090: "Boss Man watches…" is
              in the box's own sentence, so this line never repeats it. BOS-3240: whether the runners need an update is the
              server's one answer (needed, not needed, or can't tell with its reason), never "if its build changed…". */}
          {trialLine}
        </p>
      )}
      {queue?.blocked && (
        <p className="error" role="status" data-testid="runner-queue-blocked" style={{ fontSize: 14, overflowWrap: "anywhere" }}>
          The runner update is queued and waiting. {queue.blocked[0]!.toUpperCase() + queue.blocked.slice(1)} You don't need to do anything for the runner update: it starts by itself once that is done. If a server update is needed to bring it in, you may be asked to approve it, and the runner update then waits for that update's trial.
        </p>
      )}
      {queue && !queue.blocked && !(trial && !trialOver) && (
        <p className="muted" role="status" data-testid="runner-queue" style={{ fontSize: 14 }}>
          The runner update is queued. It is waiting for {queue.why.replace(/\.$/, "")}, and starts by itself as soon as that is over.
        </p>
      )}
      {held && (
        <p className="muted" role="status" data-testid="deploy-held" style={{ fontSize: 14 }}>
          The server update you approved ({held.commit.slice(0, 8)}) waits for the runner update to finish, then goes by itself.
        </p>
      )}
      {cancelled && (
        <p className="error" role="status" data-testid="queue-cancelled" style={{ fontSize: 14 }}>
          {cancelled.why}
        </p>
      )}
      {wait && (
        <p className={waitOver ? "muted" : "error"} role="status" data-testid="deploy-wait" style={{ fontSize: 14 }}>
          {waitOver ? "You can deploy now." : `A ${wait.target === "runner" ? "runner" : "server"} deploy was refused to keep one every 10 minutes. You can deploy again from ${atTime(wait.until)}, ${inAbout(wait.until, now)}.`}
        </p>
      )}
    </>
  );
}

/** BOS-4811, BOS-5186: the plain line under the release notice on an image install. */
export function updatesImageLine(
  rw: Extract<ReleaseWatchView, { active: true }>,
  opts: { runnerDrainKind?: "update" | "settings" | null; outdatedRunners?: number } = {},
): string {
  if (opts.runnerDrainKind === "settings") return `You run ${rw.current}. Restarting runners with your new settings now.`;
  if (opts.runnerDrainKind === "update") return `You run ${rw.current}. Updating runners now.`;
  const outdated = opts.outdatedRunners ?? 0;
  if (outdated > 0) return `You run ${rw.current}, but ${outdated === 1 ? "1 runner is" : `${outdated} runners are`} still on an older version.`;
  return `You run ${rw.current}. New releases appear here; ${releaseNoticeAsks(rw) ? "see the notice above for what to do now." : "nothing to do now."}`;
}

/** What the host deployer last did, and a button to ask for the newest main (docs/09-self-deploy.md). Hidden when self-deploy is off. */
export function SelfDeploy({ go }: { go: (to: string) => void }) {
  const view = usePoll((signal) => api<SelfDeployView>("/api/self-deploy", { signal }), 10_000, "self-deploy");
  // BOS-2821: an image install (the updater is present) has no host deployer, so the no-deployer text does not apply; tell
  // it apart from a build-from-source install by the release watch, which only runs on an image install.
  const releaseWatch = usePoll((signal) => api<ReleaseWatchView>("/api/release-watch", { signal }), 10_000, "release-watch");
  const wait = usePoll((signal) => api<DeployWaitView>("/api/self-deploy/wait", { signal }), 10_000, "self-deploy-wait");
  const maint = usePoll((signal) => api<MaintenanceView>("/api/maintenance", { signal }), 5_000, "maintenance-updates");
  const report = usePoll((signal) => api<Report>("/api/runner-report", { signal }), 5_000, "runner-report");
  const history = usePoll((signal) => api<HistoryRow[]>(`/api/self-deploy/history?limit=${HISTORY_FIRST}`, { signal }), 30_000, "self-deploy-history");
  // "Show older" (BOS-2277): 10 more rows each press, after the newest 5.
  const newestHistory = Array.isArray(history.data) ? history.data : null; // a non-list reply (a stub, an error body) is no rows
  const olderHistory = useOlder(newestHistory, HISTORY_FIRST, (before) => api<HistoryRow[]>(`/api/self-deploy/history?limit=${HISTORY_MORE}&before=${before}`), "self-deploy-history", HISTORY_MORE);
  const act = useAction();
  // A clock so the trial and rate-limit lines count down between polls (BOS-953).
  const now = useNow();
  const v = view.data;
  if (v && !v.enabled) {
    const rw = releaseWatch.data;
    // BOS-2821 (F27): on an image install the updater delivers releases, so there is no deployer, no scripts/update-runner.sh
    // and nothing to press here. The release notice above already says what is new; one plain line says whether to act.
    if (rw?.active === true) {
      // BOS-4180, BOS-4811, BOS-5186: never "nothing to do" right under a notice that asks for something (a newer release, an
      // update running or failed, or a command to run), while a runner drain is running, or while any runner is still outdated.
      const runnerDrainKind = maint.data?.on && maint.data.kind !== "wrapup" ? (maint.data.kind === "settings" ? "settings" : "update") : null;
      const outdatedRunners = (report.data?.live ?? []).filter((r) => r.current === false).length;
      return (
        <Section id="deploy-h" title="Updates">
          <ReleaseNotice />
          <p className="muted" style={{ fontSize: 14 }} data-testid="updates-image-line">
            {updatesImageLine(rw, { runnerDrainKind, outdatedRunners })}
          </p>
          {!runnerDrainKind && outdatedRunners > 0 && (
            <div style={{ margin: "8px 0" }}>
              <button
                type="button"
                className="btn"
                data-testid="image-update-runners"
                disabled={act.busy}
                onClick={() =>
                  act.run(async () => {
                    await api("/api/maintenance/start", { method: "POST", body: {} });
                    maint.reload();
                    report.reload();
                  })
                }
              >
                Update runners
              </button>
              {act.view}
            </div>
          )}
          <p style={{ fontSize: 14 }}>
            <GuideLink slug="how-updates-work">What happens in an update?</GuideLink>
          </p>
        </Section>
      );
    }
    // While the release watch loads, show only the release notice: never flash the host-deployer words on an image install.
    if (!rw) {
      return (
        <Section id="deploy-h" title="Updates">
          <ReleaseNotice />
        </Section>
      );
    }
    // BOS-1486: a build-from-source install with no host deployer keeps the hand-built image steps (no updater here).
    return (
      <Section id="deploy-h" title="Updates">
        <ReleaseNotice />
        <p className="muted" style={{ fontSize: 14 }}>
          Building the image from here needs the host deployer, and this install doesn't have one, so there is no Build and update runners button. Build the image on the host with scripts/update-runner.sh, then use the button below. To get in-app updates, set up the host deployer (<a href="https://github.com/Leonfinn/Boss_Man/blob/main/docs/30-in-app-updates.md" target="_blank" rel="noreferrer">how to set it up</a>).
        </p>
        <button
          type="button"
          className="btn"
          disabled={act.busy || !!maint.data?.on}
          onClick={() =>
            act.run(async () => {
              await api("/api/maintenance/start", { method: "POST", body: {} });
              maint.reload();
            })
          }
        >
          Update runners (finish runs first)
        </button>
        {act.view}
      </Section>
    );
  }
  const s =v?.status ?? null;
  const progress = runnerProgress(report.data?.live, maint.data, v?.runnerImage?.needed);
  const st = updateStatus(v, maint.data, wait.data, now, { runnersAt: report.data?.update?.at ?? null });
  const wrap = maint.data && maint.data.on && ((maint.data as WrapUpStatus).wrapAsked || maint.data.kind === "wrapup") ? (maint.data as WrapUpStatus) : null;
  const busy = act.busy || !v;
  const idle = !!v && !v.pending && s?.result !== "running";
  // BOS-2701: the server queues every press except while the deployer never reported or is late; then say so and disable.
  const runnersBlocked = v ? runnerPressBlocked(v) : null;

  const deployLatest = () =>
    act.run(async () => {
      try {
        await api("/api/self-deploy/deploy-latest", { method: "POST", body: {} });
      } catch (err) {
        // Nothing new is not a failure: the server says so, and has asked the host to look at main again.
        if (err instanceof ApiError && err.status === 409) return err.message;
        throw err;
      }
      go("decisions");
    });
  const wrapUp = () =>
    act.run(async () => {
      await api("/api/maintenance/wrapup", { method: "POST", body: {} });
      maint.reload();
      return "Every running agent was asked to wrap up.";
    });
  const stopThem = (runIds: string[]) =>
    act.run(async () => {
      if (!window.confirm(`Stop ${runIds.length} run${runIds.length === 1 ? "" : "s"} and carry on with the update? They stop mid-step, so anything they have not saved is lost. They are not woken again afterwards: their tickets wait where they stopped.`)) return;
      const r = await api<{ stopped: number; skipped: number }>("/api/maintenance/stop-stragglers", { method: "POST", body: { runIds } });
      maint.reload();
      return `Stopped ${r.stopped}${r.skipped ? `; ${r.skipped} had already ended` : ""}. The update goes ahead once no run is left.`;
    });
  const updateNow = () =>
    act.run(async () => {
      if (!window.confirm("Stop the running checks and update the runners now? Each check starts again from the beginning afterwards, so the time it has already spent is lost.")) return;
      try {
        await api("/api/maintenance/update-now", { method: "POST", body: {} });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) return err.message;
        throw err;
      }
      maint.reload();
      // BOS-2531: the press only lets the swap go ahead; the status above says "being swapped now" once a runner is.
      return "The checks are stopped and the runners are swapped next. The checks start again afterwards.";
    });
  const press = (id: NonNullable<UpdateStatus["primary"]>["id"]) => {
    if (id === "ask-wrapup") return wrapUp();
    if (id === "update-now") return updateNow();
    if (id === "stop-stragglers") return stopThem(st.primary?.runIds ?? []);
    return deployLatest(); // Try again, Review and deploy, Check for updates now: all are deploy-latest.
  };
  const normal = (id: UpdateStatus["normal"][number]["id"]) =>
    act.run(async () => {
      // BOS-3079: the held update's plain button: same as the main one, but never the advised one while a hold says to wait.
      if (id === "review-deploy-normal") return deployLatest();
      if (id === "cancel-queue") {
        await api("/api/self-deploy/cancel-runner-queue", { method: "POST", body: {} });
        view.reload();
        return "The queued runner update is cancelled.";
      }
      if (id === "cancel-update") {
        await api("/api/maintenance/cancel", { method: "POST", body: {} });
        maint.reload();
        return;
      }
      try {
        await api("/api/self-deploy/wait/cancel", { method: "POST", body: {} });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) return err.message;
        throw err;
      }
    });
  const stopOne = (run: WrapUpRun) =>
    act.run(async () => {
      const said = await stopRun(run.runId, run.agent);
      if (!said) return;
      maint.reload();
      return said;
    });

  return (
    <Section id="deploy-h" title="Updates">
      <ReleaseNotice />
      {/* One status box in every state, at the same height while loading (BOS-1238). */}
      <div className={`upd-status ${st.tone}`} role={st.alert ? "alert" : "status"} aria-live={st.alert ? "assertive" : "polite"} data-testid="update-status" data-state={st.tag}>
        <span className={`tag ${st.tone}`} data-testid="update-tag">{st.tag}</span>
        <div className="upd-status-body">
          <p className="upd-say" data-testid="update-say">{st.tag === "Checking…" ? "" : st.say}</p>
          {st.progress && (
            <div className="upd-bar" role="img" aria-label={`Trial ${st.progress.doneMin} of ${st.progress.totalMin} minutes done`}>
              <span style={{ width: `${Math.round((st.progress.doneMin / st.progress.totalMin) * 100)}%` }} />
            </div>
          )}
          {st.more && <p className="muted" style={{ fontSize: 14 }}>{st.more}</p>}
          {st.deployWaiting && <DeployWaiting w={st.deployWaiting} />}
          {st.next && <p style={{ fontSize: 14 }} data-testid="update-next">{st.next}</p>}
          {v && <TrialLines trial={v.trial ?? null} wait={v.deployWait ?? null} now={now} queue={v.runnerQueue ?? null} cancelled={v.queueCancelled ?? null} held={v.heldDeploy ?? null} failureHolds={v.failureHolds ?? []} wrapNamesRunner={!!wrap?.wrapTie?.runner} pressBlocked={!!runnersBlocked} runnerUpdate={v.runnerUpdate ?? null} />}
          {st.raw && (
            <details>
              <summary className="muted" style={{ fontSize: 13 }}>What the host said</summary>
              <p className="mono" style={{ fontSize: 13, overflowWrap: "anywhere" }} data-testid="host-said">{st.raw}</p>
            </details>
          )}
        </div>
      </div>
      <p style={{ margin: 0 }}>
        <GuideLink slug="how-updates-work">What happens in an update?</GuideLink>
      </p>
      {(st.primary || st.normal.length > 0) && (
        <div className="upd-main">
          {st.primary && (
            <>
              <button type="button" className={`btn${st.primary.blue ? " primary" : ""}`} data-testid="update-main" disabled={busy || st.primary.disabled || (st.primary.id !== "ask-wrapup" && st.primary.id !== "stop-stragglers" && !idle)} onClick={() => void press(st.primary!.id)}>
                {st.primary.label}
              </button>
              {st.primary.hint && <span className="muted" style={{ fontSize: 13 }}>{st.primary.hint}</span>}
            </>
          )}
          {st.normal.map((b) => (
            <button key={b.id} type="button" className="btn" disabled={act.busy} onClick={() => void normal(b.id)}>
              {b.label}
            </button>
          ))}
        </div>
      )}
      {act.view}
      <div className="upd-cols">
        <div className="upd-col">
          {wrap && wrap.runsList.length > 0 ? (
            <WrapUpRuns s={wrap} busy={act.busy} onStop={stopOne} />
          ) : (
            v?.available && st.tag === "Update ready" && <WaitingChanges commits={v.available.commits} />
          )}
          <NowRunning v={v} report={report.data} progress={progress} />
        </div>
        <RecentUpdates rows={olderHistory.rows} liveRows={newestHistory} older={olderHistory} progress={progress} wait={wait.data} maint={maint.data} queued={!!v?.runnerQueue} />
      </div>
      {v && (
        <div className="upd-other" data-testid="other-actions">
          <h3 style={{ fontSize: 14, fontWeight: 600 }}>Other actions</h3>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
            <button
              type="button"
              className="btn"
              disabled={act.busy || !idle || !!runnersBlocked}
              title="Builds a new runner image from the deployed code (for example new tools in apps/runner/Dockerfile), checks it, then swaps each runner when its company is idle."
              onClick={() =>
                act.run(async () => {
                  const r = await api<{ queued?: boolean; approved?: boolean; message?: string; note?: string | null }>("/api/self-deploy/update-runners", { method: "POST", body: {} });
                  // BOS-2859: the press is the approval, so the page stays here and the status box above shows how it goes.
                  view.reload();
                  maint.reload();
                  // BOS-1086: a press that cannot run yet is queued, not refused; the status box says when it starts.
                  // BOS-2672: the status box above says when it starts; repeating the time here put it on screen twice.
                  // BOS-1644: when Boss Man could not confirm a fix is live and went ahead, the note says why.
                  const said = r?.queued ? RUNNER_QUEUED_REPLY : r?.approved === false ? `${r.message ?? "The runner update could not start."} Its card is in Decisions.` : RUNNER_APPROVED_REPLY;
                  return r?.note ? `${said} ${r.note}` : said;
                })
              }
            >
              Build and update runners
            </button>
            <button type="button" className="btn" disabled={act.busy} onClick={() => void wrapUp()} title="Stop the running agents cleanly before an update, if any are going.">
              Ask agents to wrap up
            </button>
            <button
              type="button"
              className="btn"
              disabled={act.busy || !idle || !v.available?.deployed}
              title="Starts the server again at the version it runs now. Use it when a server-health card says memory is high or freezes are piling up and no update is waiting."
              onClick={() => {
                const bg = v.available?.bluegreen === true;
                const ask = bg
                  ? "Restart the server? It starts a fresh copy of the current version and switches over; pages keep working. The one-step rollback to the release before this one is lost. Continue?"
                  : "Restart the server? It stops for about a minute while it restarts; runs pick up again after. Continue?";
                if (!window.confirm(ask)) return;
                act.run(async () => {
                  await api("/api/self-deploy/restart", { method: "POST", body: {} });
                  return "Restart requested. The host picks it up within a minute; the status above shows how it went.";
                });
              }}
            >
              Restart the server…
            </button>
          </div>
          {runnersBlocked && (
            <p className="muted" data-testid="runners-not-ready" style={{ fontSize: 13, margin: "6px 0 0" }}>
              {runnersBlocked}
            </p>
          )}
          {wrap && (
            <div>
              <button type="button" className="btn" disabled={act.busy} onClick={() => void act.run(async () => { await api("/api/maintenance/cancel-wrap", { method: "POST", body: {} }); maint.reload(); return cancelWrapLine(wrap.kind !== "wrapup"); })}>
                Cancel wrap-up
              </button>
            </div>
          )}
          <details>
            <summary className="muted" style={{ fontSize: 13 }}>For a hand-built runner image</summary>
            <p className="muted" style={{ fontSize: 13 }}>
              Only after you ran scripts/update-runner.sh yourself: puts every company's runner on the newest image. Nothing new starts, runs in progress finish, and each runner is swapped as its company goes idle.
            </p>
            <button
              type="button"
              className="btn"
              disabled={act.busy || !!maint.data?.on}
              onClick={() =>
                act.run(async () => {
                  await api("/api/maintenance/start", { method: "POST", body: {} });
                  maint.reload();
                })
              }
            >
              Update runners (finish runs first)
            </button>
          </details>
        </div>
      )}
      {v?.staging?.configured && (
        <div data-testid="staging-lane" style={{ marginTop: 8 }}>
          <p style={{ margin: "0 0 4px", fontSize: 14 }}>
            <strong>Staging</strong>
            {v.staging.last
              ? v.staging.last.result === "deployed"
                ? `: runs ${v.staging.last.commit.slice(0, 8)}${v.staging.last.runnerImage ? ` (runner image ${v.staging.last.runnerImage})` : ""}. Smoke checks: ${stagingSmokeWords(v.staging.last.smoke)}.`
                : `: ${stagingResultLine(v.staging.last.result, v.staging.last.message)}`
              : ": no staging deploy yet."}
          </p>
          {v.staging.last && v.staging.last.checks.length > 0 && (
            <ul className="muted" style={{ margin: "0 0 4px", paddingLeft: 18, fontSize: 14 }}>
              {v.staging.last.checks.map((c) => (
                <li key={c.name}>
                  {c.name}: {stagingCheckWords(c.result)}
                  {c.result !== "pass" && c.why ? ` (${c.why})` : ""}
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            className="btn"
            disabled={act.busy || v.staging.pending || v.staging.last?.result === "running"}
            title="Deploys main's newest commit to staging and runs the smoke checks. Staging isn't production: no card, nothing to approve."
            onClick={() =>
              act.run(async () => {
                try {
                  await api("/api/self-deploy/deploy-staging", { method: "POST", body: {} });
                } catch (err) {
                  if (err instanceof ApiError && err.status === 409) return err.message;
                  throw err;
                }
                return "Staging deploy requested. The host picks it up within a minute; the result shows here.";
              })
            }
          >
            Deploy to staging
          </button>
          <p className="muted" data-testid="staging-help" style={{ margin: "6px 0 0", fontSize: 14 }}>
            Optional: agents deploy to staging themselves. Press this to put the newest merged code on staging and re-run the checks, for example before you allow a deploy to your real server.
          </p>
        </div>
      )}
    </Section>
  );
}

/** The agents still running while an update or wrap-up waits, each with its ticket and, once stuck, a Stop (BOS-929, BOS-1238). */
export function WrapUpRuns({ s, busy, onStop }: { s: WrapUpStatus; busy: boolean; onStop: (run: WrapUpRun) => void }) {
  return (
    <div data-testid="wrapup-box">
      <p style={{ margin: 0, fontSize: 14 }}>{s.runsList.length === 1 ? "1 agent still running:" : `${s.runsList.length} agents still running:`}</p>
      <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 8, fontSize: 14 }} data-testid="wrapup-runs">
        {s.runsList.map((run) => {
          const onCard = !!run.waitingOn;
          const late = !onCard && run.sinceWrapUpMinutes >= s.notRespondingAfter;
          // BOS-1016: a run inside one long step (a check, a build) is busy, not stuck.
          const step = run.step ?? null;
          return (
            <li key={run.runId} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline" }}>
              <strong title={run.agent ?? undefined}>{run.agent ? run.agent.split(/\s+[-–]\s+/)[0] : "An agent"}</strong>
              <span className="muted">
                {run.ticket ? `${run.ticket}${run.ticketTitle ? `: ${run.ticketTitle}` : ""}` : "no ticket"} · {run.askAt ? `Boss Man asks it to finish at ${atTime(run.askAt)}` : `asked to wrap up ${run.sinceWrapUpMinutes} min ago${run.gotMessage === false ? ", hasn't received the message yet" : ""}`}
                {step ? ` · running ${step.title} for ${step.sinceMinutes} min` : ""}
              </span>
              {onCard ? (
                <span className="tag amber" title={plainText(run.waitingOn!.question)}>Waiting for an answer</span>
              ) : late ? (
                <span className="tag red" title={`Still going ${s.notRespondingAfter} minutes or more after being asked to wrap up.`}>Still going after {run.sinceWrapUpMinutes} min</span>
              ) : run.gotMessage ? (
                <span className="tag grey" title="It has the message and is saving its work.">Finishing up</span>
              ) : step ? (
                <span className="tag grey" title={`It is running ${step.title}. Some agents can only read the wrap-up message when this step ends; Boss Man ends the step within 2 minutes of the ask so they can. If you want it to stop right now, use Stop this run.`}>In a long step: it will stop when this step ends</span>
              ) : (
                <span className="tag grey">Working</span>
              )}
              <button type="button" className="btn small" disabled={busy} onClick={() => onStop(run)}>
                Stop this run
              </button>
            </li>
          );
        })}
      </ul>
      <p className="muted" style={{ fontSize: 13 }} data-testid="wrapup-note">
        Stopping ends that agent where it got to, so anything it hasn't saved yet is lost. It isn't woken again afterwards: its ticket waits where it stopped.
      </p>
    </div>
  );
}

/** Now running: the server's version as a date and each company's runner (BOS-1238). Replaces the Runner update box's "Now" list. */
function NowRunning({ v, report, progress }: { v: SelfDeployView | null; report: Report | null; progress: RunnerProgress }) {
  const s = v?.status;
  const server = s && s.target === "server" && s.result === "deployed" ? when(s.ended || s.started) : null;
  return (
    <div role="status" data-testid="runner-live">
      <h3 style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>Now running</h3>
      <ul style={{ margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4, fontSize: 14 }}>
        {server && (
          <li style={{ listStyle: "none" }}>
            <strong>Server</strong> <span className="muted">updated {server}</span>
          </li>
        )}
        {report?.live?.map((l) => <LiveState key={l.slug} r={l} progress={progress} />)}
      </ul>
      {report?.live && !report.live.length &&<p className="muted" style={{ fontSize: 14 }}>No company has a runner yet.</p>}
    </div>
  );
}

/** Recent updates: the last 5 server updates and runner rebuilds, newest first (BOS-1238). */
const HISTORY_FIRST = 5;
const HISTORY_MORE = 10;
function RecentUpdates({ rows, liveRows, older, progress, wait, maint, queued }: { rows: HistoryRow[] | null; liveRows: HistoryRow[] | null; older: React.ComponentProps<typeof ShowOlder>["older"]; progress: RunnerProgress; wait: DeployWaitView | null; maint: MaintenanceView | null; queued: boolean }) {
  // Only the newest runner row can be mid-swap; older ones are history. BOS-2277: only the newest page (`liveRows`)
  // can hold it, so rows loaded by "Show older" never show as swapping or waiting.
  const newestRunner = liveRows?.find((r) => r.target === "runner")?.id;
  const newestServer = liveRows?.find((r) => r.target !== "runner")?.id;
  return (
    <div className="upd-col" data-testid="recent-updates">
      <h3 style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>Recent updates</h3>
      {rows === null ? (
        <p className="muted" style={{ fontSize: 14 }}>Checking…</p>
      ) : rows.length === 0 ? (
        <p className="muted" style={{ fontSize: 14 }}>No update has gone in yet.</p>
      ) : (
        <ul style={{ margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6, fontSize: 14 }}>
          {rows.map((r) => {
            const t = historyTag(r, r.id === newestRunner ? progress : null);
            // BOS-2056: only the newest row of each kind can be the one that is live; older "Waiting" rows are history.
            const waitsOn = r.id === newestRunner || r.id === newestServer ? historyWaitingOn(r, wait, maint, queued) : null;
            return (
              <li key={r.id} className="upd-row" style={{ listStyle: "none" }}>
                <span>{when(r.at)}</span>
                <span>{historyWhat(r)}{r.result === "by_hand" && <> · <a href="#/decisions">Open its card</a></>}</span>
                <span className={`tag ${t.tone}`}>{t.tag}</span>
                <HistoryReason r={r} />
                {waitsOn && <span className="muted" style={{ fontSize: 13, gridColumn: "1 / -1" }} data-testid="waiting-on">{waitsOn}</span>}
              </li>
            );
          })}
        </ul>
      )}
      <ShowOlder older={older} />
      <PastWaits />
      <p style={{ fontSize: 13 }}><a href="#/decisions">Update questions and answers, on the Decisions page</a></p>
    </div>
  );
}

/** BOS-2408: what each update wait did (a runner's, and since BOS-4330 the server's), kept in the database so a restart doesn't erase it. */
export type PastWait = { id: string; startedAt: string; kind: string; reason: string; endedAt: string | null; endOk: boolean | null; endTitle: string | null; swapTries: { slug: string; n: number; at: string; outcome: string; error?: string }[]; events: { at: string; text: string }[] };
/** BOS-3437: what each kind of hold is called on screen (the kinds are update, settings, wrapup, building and server). */
export function pastWaitKindLabel(kind: string): string {
  switch (kind) {
    case "server": return "Server update";
    case "update": return "Runner update";
    case "settings": return "Setting change";
    case "wrapup": return "Wrap-up";
    case "building": return "Runner image build";
    default: return "Update";
  }
}
export function pastWaitLine(w: PastWait): string {
  const failed = w.swapTries.filter((t) => t.outcome === "failed").length;
  const how = w.endedAt ? (w.endTitle ?? "finished") : w.kind === "server" ? "still on" : "still waiting";
  return `${how}${failed ? `, ${failed} ${failed === 1 ? "attempt" : "attempts"} to switch a runner failed` : ""}${w.events.length ? `, ${w.events.length} ${w.events.length === 1 ? "note" : "notes"}` : ""}`;
}
/**
 * BOS-4330: who or what started a wait and why, as its own line, or null where the record says no more than the row's label
 * ("runner update", "setting change").
 */
export function pastWaitReason(w: PastWait): string | null {
  if ((w.kind !== "server" && w.kind !== "settings") || !w.reason || w.reason === "setting change") return null;
  return w.reason[0]!.toUpperCase() + w.reason.slice(1);
}
/** One attempt to switch a company's runner to the new image, in words (BOS-3437). */
export function swapTryLine(t: { slug: string; n: number; outcome: string; error?: string }): string {
  const result = t.outcome === "recreated" ? "worked" : t.outcome === "failed" ? "failed" : `ended in a way this page has no words for (reference: ${t.outcome})`;
  return `Switching ${t.slug}'s runner, attempt ${t.n}: ${result}${t.error ? ` (${t.error})` : ""}`;
}
/** BOS-3647: a stored staging result in words, never as the kept value or with an underscore. */
export function stagingResultLine(result: string, message: string): string {
  const said =
    result === "running"
      ? "The last staging request is running"
      : result === "held"
        ? "The last staging request is waiting for memory to free up"
        : result === "deployed"
          ? "The last staging request went live"
          : result === "failed"
            ? "The last staging request failed"
            : result === "rejected"
              ? "The last staging request was turned down"
              : `The last staging request ended in a way this page has no words for (reference: ${result.replace(/_/g, " ")})`;
  return `${said}. ${message}`;
}
/** BOS-3647: the smoke check summary in words ("not run" or the stored smoke result). */
export function stagingSmokeWords(smoke: string | null | undefined): string {
  if (!smoke) return "not run";
  if (smoke === "passed") return "all passed";
  if (smoke === "failed") return "some failed";
  if (smoke === "skipped") return "not run";
  return `ended in a way this page has no words for (reference: ${smoke.replace(/_/g, " ")})`;
}
/** BOS-3647: one smoke check's stored result in words (pass, fail or skipped). */
export function stagingCheckWords(result: string): string {
  if (result === "pass") return "passed";
  if (result === "fail") return "failed";
  if (result === "skipped") return "skipped";
  return `ended in a way this page has no words for (reference: ${result.replace(/_/g, " ")})`;
}
/** What the page says after "Cancel wrap-up": who was told what, and what happens to the update next (BOS-3437). */
export function cancelWrapLine(updateWaiting: boolean): string {
  return updateWaiting
    ? "Wrap-up cancelled. The agents that were asked to wrap up are not asked again: they carry on and finish by themselves. The runner update is still waiting for them to finish, and goes ahead once they have. New runs start again after it."
    : "Wrap-up cancelled. New runs start again. The agents that were asked to wrap up carry on and finish by themselves.";
}
function PastWaits() {
  const view = usePoll((signal) => api<{ holds: PastWait[] }>("/api/maintenance/history?limit=10", { signal }), 60_000, "maintenance-history");
  const holds = Array.isArray(view.data?.holds) ? view.data.holds : [];
  if (!holds.length) return null;
  return (
    <details data-testid="past-waits" style={{ fontSize: 13, margin: "6px 0" }}>
      <summary>Earlier waits for work to finish before an update ({holds.length})</summary>
      <p className="muted" style={{ margin: "6px 0 0" }}>
        Before Boss Man updates itself or a company's runner, it holds back new work and waits for the work already going to finish. Each line is one of those waits, with what happened during it.
      </p>
      <ul style={{ margin: 0, padding: 0 }}>
        {holds.map((w) => (
          <li key={w.id} style={{ listStyle: "none", marginTop: 6 }}>
            <strong>{when(w.startedAt)}</strong> {pastWaitKindLabel(w.kind)}: {pastWaitLine(w)}
            {pastWaitReason(w) && <div data-testid="past-wait-reason" style={{ overflowWrap: "anywhere" }}>{pastWaitReason(w)}</div>}
            {[...w.swapTries.map((t) => ({ at: t.at, text: swapTryLine(t) })), ...w.events]
              .sort((a, b) => a.at.localeCompare(b.at))
              .map((e, i) => (
                <div key={i} className="muted">{atTime(e.at)} {e.text}</div>
              ))}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * How many agents may run at once, in total and per company, plus the separate background slots for
 * Infinite-mode agents (BOS-279); the per-agent limit is fixed at one.
 */
/** BOS-1634: one limit's "Saved X · in force Y" line with its reason and a link to the update holding it; nothing when they match. */
function InForceLine({ limit, testId, updatesHref }: { limit: LimitInForce | undefined; testId: string; updatesHref?: string }) {
  const head = inForceHeadline(limit);
  if (!head || !limit) return null;
  return (
    <p role="status" data-testid={testId} style={{ fontSize: 14 }}>
      <strong>{head}</strong>. {inForceReason(limit)} {updatesHref ? <a href={updatesHref}>See the waiting update</a> : null}
    </p>
  );
}

export function RunLimits({ updatesHref }: { updatesHref?: string } = {}) {
  const view = usePoll(
    (signal) =>
      api<{
        instance: number;
        company: number;
        background: number;
        defaults: { instance: number; company: number; background: number };
        // BOS-1634: absent from an older server.
        inForce?: { allCompanies: LimitInForce; background: LimitInForce; mergeChecks: { paused: boolean; because: string | null; since: string | null; until: string | null } };
        // BOS-3703: absent from an older server.
        ceoBatch?: { minutes: number; default: number; max: number };
      }>("/api/run-limits", { signal }),
    30_000,
    "run-limits",
  );
  const act = useAction();
  const [edit, setEdit] = useState<{ instance: string; company: string; background: string; batch: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const d = view.data;
  if (!d) return null;
  const v = edit ?? { instance: String(d.instance), company: String(d.company), background: String(d.background), batch: String(d.ceoBatch?.minutes ?? 5) };
  const [i, c, g, b] = [Number(v.instance), Number(v.company), Number(v.background), Number(v.batch)];
  const batchMax = d.ceoBatch?.max ?? 30;
  const valid = Number.isInteger(i) && i >= 1 && i <= 32 && Number.isInteger(c) && c >= 1 && c <= 16 && c <= i && Number.isInteger(g) && g >= 0 && g <= 16 && v.batch.trim() !== "" && Number.isInteger(b) && b >= 0 && b <= batchMax;
  const batchChanged = !!d.ceoBatch && v.batch !== String(d.ceoBatch.minutes);
  return (
    <Section id="run-limits-h" title="Agents at once">
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="limit-instance">Across all companies (1 to 32)</label>
        <input id="limit-instance" type="number" min={1} max={32} value={v.instance} onChange={(e) => setEdit({ ...v, instance: e.target.value })} style={{ width: 80 }} />
        {/* BOS-1634: never a silent difference between the saved number and the one in force. */}
        <InForceLine limit={d.inForce?.allCompanies} testId="run-limits-in-force" updatesHref={updatesHref} />
        <p className="muted" style={{ fontSize: 14 }}>
          Agents running at once, across all companies (default {d.defaults.instance}). Each running agent uses memory and CPU on this machine and spends from its funding source. Higher: more work happens in parallel, but more spend at once and more load on the server. Lower: work queues for longer (a waiting run says "the limit on agents running at once, across all companies, is reached"). When a slot frees, a company with nothing running gets it first, so one busy company can't keep the others waiting.
        </p>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="limit-company">In one company (1 to 16, no more than the number above)</label>
        <input id="limit-company" type="number" min={1} max={16} value={v.company} onChange={(e) => setEdit({ ...v, company: e.target.value })} style={{ width: 80 }} />
        <p className="muted" style={{ fontSize: 14 }}>
          Agents running at once in one company (default {d.defaults.company}). Stops one busy company from using every slot. Higher: that company's tickets and reviews start sooner; spend can rise faster. Lower: tickets wait in the queue (a waiting run says "this company's limit on agents running at once is reached").
        </p>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="limit-background">
          Background agents at once (0 to 16) <code className="mono">infinite mode</code>
        </label>
        <input id="limit-background" type="number" min={0} max={16} value={v.background} onChange={(e) => setEdit({ ...v, background: e.target.value })} style={{ width: 80 }} />
        <InForceLine limit={d.inForce?.background} testId="run-limits-background-in-force" updatesHref={updatesHref} />
        <p className="muted" style={{ fontSize: 14 }}>
          Agents on Synthetic's Infinite mode ("free, slow" models) get their own slots (default {d.defaults.background}), separate from the two numbers above. They don't spend your Synthetic plan's credits, so they never wait for the quota; keeping them on their own small number means a slow free run can't take a normal slot or hold up paid work. 0 stops background runs starting.
        </p>
      </div>
      {d.ceoBatch ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <label htmlFor="limit-ceo-batch">Gather colleagues' notes for the CEO for (0 to 30 minutes)</label>
          <input id="limit-ceo-batch" type="number" min={0} max={batchMax} value={v.batch} onChange={(e) => setEdit({ ...v, batch: e.target.value })} style={{ width: 80 }} />
          <p className="muted" data-testid="ceo-batch-help" style={{ fontSize: 14 }}>
            Colleagues' notes to the CEO (nudges, check results, state changes) wait this many minutes (default {d.ceoBatch.default}) and the CEO reads them together in one run, grouped by ticket, instead of starting a run for each. Your messages, urgent tickets, permission requests, plans and alerts still reach the CEO at once. Higher: fewer CEO runs and less spend, but a colleague may wait that long longer for the CEO. 0 starts a run for every note, as before. A run that is already going finishes first; the gathered notes start when it ends.
          </p>
        </div>
      ) : null}
      {d.inForce?.mergeChecks.paused && d.inForce.mergeChecks.because ? (
        <p role="status" data-testid="run-limits-merge-checks" style={{ fontSize: 14 }}>
          New merge checks wait too, because {d.inForce.mergeChecks.because}; they start by themselves once it is done. Quick checks on a separate check worker keep going; on the company's own runner they wait too.
        </p>
      ) : null}
      <p className="muted" style={{ fontSize: 14 }}>
        Each agent always does one piece of work at a time (it has one working folder), plus one chat with you. Your chats are never held by these limits. A company's runner is given memory to match: 2 GB, plus 1 GB for each agent it can run at once (one company's number plus the background number), plus {CHECK_PEAK_GB} GB for each check; a change reaches each runner the next time it restarts.
      </p>
      <div>
        <SaveButton
          dirty={!!edit && (v.instance !== String(d.instance) || v.company !== String(d.company) || v.background !== String(d.background) || batchChanged)}
          saved={saved}
          busy={act.busy}
          disabled={!valid}
          onClick={() =>
            void act.run(async () => {
              await api("/api/run-limits", { method: "PUT", body: { instance: i, company: c, background: g } });
              if (batchChanged) await api("/api/ceo-batch", { method: "PUT", body: { minutes: b } });
              setEdit(null);
              setSaved(true);
              view.reload();
              return "Saved.";
            })
          }
        />
      </div>
      {act.view}
    </Section>
  );
}

/**
 * Hold new starts while the quick-check queue is long or cards wait for the owner (BOS-1489), per company. Empty = off. (The
 * merges-waiting hold was replaced by the work-in-hand limit, BOS-4466.) Only the
 * fields: WipLimits saves them together with the in-progress limits (BOS-1944), one Save for the section.
 */
function HoldStarts({ v, onChange }: { v: { checks: string; owner: string }; onChange: (next: { checks: string; owner: string }) => void }) {
  const setEdit = onChange;
  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>

        <label htmlFor="hold-checks">Hold new starts while this many quick checks are queued (leave empty for off)</label>
        <input id="hold-checks" type="number" min={1} max={1000} placeholder="Off" value={v.checks} onChange={(e) => setEdit({ ...v, checks: e.target.value })} style={{ width: 100 }} />
        <p className="muted" style={{ fontSize: 14 }}>Off by default. While at least this many quick checks are waiting in the check queue, a Ready ticket is not started: it shows "Held: 12 quick checks queued (limit 10)" and starts by itself when the queue is shorter. If this limit and the one below are both set, either one holds new starts. Work already started, tickets that need no code, tickets you or the CEO marked urgent or as fixing a live fault, and the CEO's own tickets are not held by this limit.</p>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="hold-owner">Hold new starts when this many need you (leave empty for off)</label>
        <input id="hold-owner" type="number" min={1} max={1000} placeholder="Off" value={v.owner} onChange={(e) => setEdit({ ...v, owner: e.target.value })} style={{ width: 100 }} />
        <p className="muted" style={{ fontSize: 14 }}>
          Off by default. Counts what Needs you counts on the Dashboard: reviews, sign-offs and other cards waiting for your answer. While at least this many need you, a Ready ticket is not started: it shows "Held: 6 need you (limit 5)" and starts by itself when fewer need you. Work already started, tickets you or the CEO marked urgent or as fixing a live fault, and the CEO's own tickets are not held by this limit.
        </p>
      </div>
    </>
  );
}

type InHandView = { agent: number; company: number; kept: number; defaults: { agent: number; company: number; kept: number }; byCompany?: Record<string, { count: number; mergedLast7Days: number; mergedPerDay: number }> };

/**
 * Work in hand (BOS-4466) and tickets in progress (BOS-1029). A ticket is work in hand from its first start until it is merged,
 * done or cancelled, whatever column it sits in; at the limit nothing new starts. The in-progress limits stay beside it. Empty box
 * = No limit for the in-progress ones; the work-in-hand ones always have a number.
 */
export function WipLimits({ company, onChanged }: { company?: Company; onChanged?: () => void } = {}) {
  const view = usePoll((signal) => api<{ agent: number | null; company: number | null; defaultAgent: number }>("/api/wip-limits", { signal }), 30_000, "wip-limits");
  const inHand = usePoll((signal) => api<InHandView>("/api/work-in-hand-limits", { signal }), 30_000, "work-in-hand-limits");
  const act = useAction();
  const [edit, setEdit] = useState<{ handAgent: string; handCompany: string; agent: string; company: string; checks: string; owner: string } | null>(null);
  const [saved, setSaved] = useState(false);
  // Right after a save, show what was just saved until the refetch brings the same values back (no stale numbers in between).
  const [last, setLast] = useState<{ handAgent: string; handCompany: string; agent: string; company: string; checks: string; owner: string } | null>(null);
  const d = view.data;
  const h = inHand.data;
  useEffect(() => setLast(null), [d, h, company?.holdStartsQuickChecksQueued, company?.holdStartsOwnerWaiting]);
  if (!d || !h) return null;
  const text = (n: number | null | undefined) => (n == null ? "" : String(n));
  const base = last ?? { handAgent: text(h.agent), handCompany: text(h.company), agent: text(d.agent), company: text(d.company), checks: text(company?.holdStartsQuickChecksQueued), owner: text(company?.holdStartsOwnerWaiting) };
  const v = edit ?? base;
  const parse = (s: string) => (s.trim() === "" ? null : Number(s));
  const [ha, hc, a, c, q, o] = [parse(v.handAgent), parse(v.handCompany), parse(v.agent), parse(v.company), parse(v.checks), parse(v.owner)];
  const okHold = (n: number | null) => n === null || (Number.isInteger(n) && n >= 1 && n <= 1000);
  const okHand = (n: number | null, max: number) => n !== null && Number.isInteger(n) && n >= 1 && n <= max;
  // The server refuses this pair; say so before Save writes the first half of the form.
  const handBelowProgress = a !== null && ha !== null && ha < a;
  const companyWithinKept = hc !== null && h.kept > 0 && hc <= h.kept;
  const valid = !handBelowProgress && okHand(ha, 50) && okHand(hc, 1000) && !companyWithinKept && (a === null || (Number.isInteger(a) && a >= 1 && a <= 50)) && (c === null || (Number.isInteger(c) && c >= 1 && c <= 1000)) && (!company || (okHold(q) && okHold(o)));
  const dirty = !!edit && (v.handAgent !== base.handAgent || v.handCompany !== base.handCompany || v.agent !== base.agent || v.company !== base.company || (!!company && (v.checks !== base.checks || v.owner !== base.owner)));
  return (
    <Section id="wip-limits-h" title="Work in hand and in progress">
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="hand-agent">Work in hand per agent</label>
        <input id="hand-agent" type="number" min={1} max={50} value={v.handAgent} onChange={(e) => setEdit({ ...v, handAgent: e.target.value })} style={{ width: 100 }} />
        <p className="muted" style={{ fontSize: 14 }}>
          A ticket is work in hand from the first time it starts until it is merged, done or cancelled, whichever column it sits in (in progress, blocked, held or in review). At this many, a new ticket for that agent waits in Ready with the reason on it, and starts by itself when enough of theirs are merged, done or cancelled. Parking a ticket in Blocked or Review does not free a place. Default {h.defaults.agent}. Work already started is never held, and an agent already over the limit is not interrupted.
        </p>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="hand-company">Work in hand, whole company</label>
        <input id="hand-company" type="number" min={1} max={1000} value={v.handCompany} onChange={(e) => setEdit({ ...v, handCompany: e.target.value })} style={{ width: 100 }} />
        {company && h.byCompany?.[company.id] ? (
          <p className="muted" style={{ fontSize: 14 }} data-testid="wih-measured">
            {workInHandSettingsLine(h.byCompany[company.id]!)}
          </p>
        ) : null}
        <p className="muted" style={{ fontSize: 14 }} data-testid="kept-places">
          Default {h.defaults.company}. The last {h.kept} places are kept, so at most {h.kept} tickets hold one at a time. They stay open even when the company is already over its number. A ticket may take one if you or the CEO marked it urgent or as fixing a live fault, or if it is the first ticket of a chain that started work is waiting on. So may an urgent ticket Boss Man opens itself when a check on the main branch fails, a server or runner update fails, or a secret leaks. An agent already at its limit may go one over this way, one ticket at a time. An agent's own urgent or live-fix mark does not take one. Only you can change these limits; each change is written in the company's history.
        </p>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="wip-agent">Tickets in progress per agent (leave empty for no limit)</label>
        <input id="wip-agent" type="number" min={1} max={50} placeholder="No limit" value={v.agent} onChange={(e) => setEdit({ ...v, agent: e.target.value })} style={{ width: 100 }} />
        <p className="muted" style={{ fontSize: 14 }}>
          How many of those an agent may have in progress at once (default {d.defaultAgent}: one being worked, one waiting on its check), inside the work-in-hand limit above. At the limit, a new ticket for that agent waits in Ready and starts by itself when one of their tickets goes to review, done or blocked. Only in-progress tickets count here. Work already started is never held (changes requested, a failed merge check). Agents already over the limit are not interrupted; they just start nothing new until they are back under.
        </p>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="wip-company">Tickets in progress, whole company (leave empty for no limit)</label>
        <input id="wip-company" type="number" min={1} max={1000} placeholder="No limit" value={v.company} onChange={(e) => setEdit({ ...v, company: e.target.value })} style={{ width: 100 }} />
        <p className="muted" style={{ fontSize: 14 }}>Off by default. A ceiling on all in-progress tickets together; new starts wait in Ready the same way.</p>
      </div>
      {company ? <HoldStarts v={v} onChange={(next) => setEdit({ ...v, ...next })} /> : null}
      <div>
        {handBelowProgress ? (
          <p role="alert" style={{ fontSize: 14 }}>
            Work in hand per agent ({ha}) can't be below the tickets in progress per agent ({a}). Change one of them to save.
          </p>
        ) : null}
        {companyWithinKept ? (
          <p role="alert" style={{ fontSize: 14 }}>
            The company's limit must be more than its {h.kept === 1 ? "one kept place" : `${h.kept} kept places`}, or no ordinary ticket could start.
          </p>
        ) : null}
        <SaveButton
          dirty={dirty}
          saved={saved}
          busy={act.busy}
          disabled={!valid}
          onClick={() =>
            void act.run(async () => {
              await api("/api/wip-limits", { method: "PUT", body: { agent: a, company: c } });
              await api("/api/work-in-hand-limits", { method: "PUT", body: { agent: ha, company: hc, kept: h.kept } });
              if (company) {
                await api(`/api/companies/${company.id}`, { method: "PATCH", body: { holdStartsQuickChecksQueued: q, holdStartsOwnerWaiting: o } });
                onChanged?.();
              }
              inHand.reload();
              setLast(v);
              setEdit(null);
              setSaved(true);
              view.reload();
              return "Saved.";
            })
          }
        />
      </div>
      {act.view}
    </Section>
  );
}

type CheckQueueView = { slots: number; effectiveSlots?: number; runnerSlotsReported?: number | null; maxSlots: number; defaultSlots: number; runnersTooOld: string[]; train?: boolean; runnersTooOldForTrain?: string[]; applying?: boolean; runner?: { slots: number; memoryBytes: number; perCheckBytes?: number; reason: string | null; pending: number; applying: boolean; runnerCount?: number; shared?: boolean; hasMemoryLimit?: boolean; memoryLine?: string | null } | null; workers?: CheckWorkerView[]; runnerPolicy?: SlotPolicy; laneAgeMinutes?: number; defaultLaneAgeMinutes?: number };
/** BOS-1803: the server's MAX_BACKGROUND_LANE_AGE_MINUTES (a day); the server refuses anything above it. */
const MAX_LANE_AGE_MINUTES = 1440;

/**
 * Settings → Server and runner → Stop all work (BOS-836): the server-wide hold the scheduler already honours. It only
 * stops new runs; ending the ones going is on the Runs page. Resume is on the banner every page shows while it's on.
 */
export function StopAllWork() {
  const hold = useHold();
  const act = useAction();
  const paused = hold.data?.paused;
  return (
    <Section id="stop-all-h" title="Stop all work">
      <MoreAbout lead="Stops every company from starting new agent runs until you press Resume.">
        <li>Runs already going are not cut off. They finish by themselves. To end one now, use the Runs page.</li>
        <li>Wake-ups and messages wait in line, and start when you resume.</li>
        <li>While work is stopped, every page shows a banner at the top. Press Resume on it to start work again.</li>
      </MoreAbout>
      {paused === true ? (
        <p style={{ fontSize: 14 }} data-testid="stop-all-on">
          <span className="tag red">On</span> All work is stopped.
        </p>
      ) : (
        <div>
          <button
            type="button"
            className="btn"
            disabled={act.busy || paused !== false}
            onClick={() =>
              void act.run(async () => {
                if (!window.confirm("Stop all work? Nothing new starts in any company until you press Resume. Runs already going finish by themselves.")) return;
                await setHold(true);
              })
            }
          >
            Stop all work
          </button>
        </div>
      )}
      {act.view}
    </Section>
  );
}

/**
 * Settings → Server and runner → Private details to block (BOS-979): the owner's real IPs, host names, NAS paths and personal
 * email that the merge-line check must keep out of the repo. Write-only: the saved list is never shown again, only how many
 * entries of each kind it holds.
 */
export function PrivateDetails() {
  const view = usePoll((signal) => api<{ total: number; counts: Record<string, number> }>("/api/private-details", { signal }), 30_000, "private-details");
  const act = useAction();
  const [text, setText] = useState("");
  const d = view.data;
  // Drawn at once, before the count arrives: a box that appears late pushes "This host" down mid-jump (the On this page link then stops short).
  const total = d?.total ?? 0;
  const kinds = Object.entries(d?.counts ?? {}).map(([k, n]) => `${n} ${k}`).join(", ");
  return (
    <Section id="private-details-h" title="Private details to block">
      <p className="muted" style={{ fontSize: 14 }}>
        The merge check stops any change that adds one of these to the code, so they can't be published when the repository goes public. Paste your real home IP addresses, host names, NAS or host folder paths and personal email addresses, one per line. Start a line with ip:, host:, path: or email: to say what it is, or just paste it and Boss Man guesses. An address ending in a dot (192.168.7.) blocks the whole range. Made-up examples such as 192.168.1.50, example.com and myserver are never blocked unless you list them. An entry is matched as plain text, so write each value the way it appears in the code; use at least 3 characters, and avoid short words such as "nas" that would match inside other words. It is stored encrypted, never shown again and never put in the repository or in a check log, and it is only given to the runner's own scan, never to the branch's code. The check for keys, tokens and passwords runs whether or not you add anything here.
      </p>
      <p style={{ fontSize: 14 }} data-testid="private-details-state">
        {!d ? "Loading…" : total === 0 ? "Nothing listed yet." : `${total} entr${total === 1 ? "y" : "ies"} saved (${kinds}). Saving a new list replaces it.`}
      </p>
      <label htmlFor="private-details-text">New list (replaces the saved one; leave empty and save to clear it)</label>
      <DraftTextarea draftKey={null} noDraft="holds the owner's real home details, which must not be kept in the browser" id="private-details-text" rows={6} value={text} onChange={setText} autoComplete="off" spellCheck={false} style={{ width: "100%", maxWidth: 520, fontFamily: "monospace" }} />
      <div>
        <button
          type="button"
          className="btn"
          disabled={act.busy || !d || (text.trim() === "" && total === 0)}
          onClick={() =>
            void act.run(async () => {
              const r = await api<{ total: number }>("/api/private-details", { method: "PUT", body: { text } });
              setText("");
              view.reload();
              return r.total === 0 ? "List cleared." : `Saved ${r.total} entr${r.total === 1 ? "y" : "ies"}.`;
            })
          }
        >
          Save
        </button>
      </div>
      {act.view}
    </Section>
  );
}

/** Settings → Server and runner → Limits and checks (BOS-798): the server-owned check queue's settings (DR-003; always on since BOS-1503). */
export function CheckQueueSetting({ companyId }: { companyId?: string } = {}) {
  const view = usePoll((signal) => api<CheckQueueView>("/api/settings/check-queue", { signal }), 30_000, "check-queue");
  const act = useAction();
  const [edit, setEdit] = useState<{ slots: string; train: boolean; policy: SlotPolicy; laneAge: string } | null>(null);
  const [savedQueue, setSavedQueue] = useState(false);
  const d = view.data;
  if (!d) return null;
  const hasLaneAge = d.laneAgeMinutes !== undefined;
  const v = edit ?? { slots: String(d.slots), train: !!d.train, policy: d.runnerPolicy ?? DEFAULT_POLICY, laneAge: String(d.laneAgeMinutes ?? "") };
  const n = Number(v.slots);
  const lane = Number(v.laneAge);
  const laneValid = !hasLaneAge || (v.laneAge.trim() !== "" && Number.isInteger(lane) && lane >= 0 && lane <= MAX_LANE_AGE_MINUTES);
  const valid = Number.isInteger(n) && n >= 1 && n <= d.maxSlots && policyValid(v.policy, n) && laneValid;
  const was = d.runnerPolicy ?? DEFAULT_POLICY;
  const changed = n !== d.slots || v.train !== !!d.train || v.policy.takes !== was.takes || v.policy.mergeKept !== was.mergeKept || (hasLaneAge && lane !== d.laneAgeMinutes);
  return (
    <Section id="check-queue-h" title="Checks">
      <p className="muted" style={{ fontSize: 14 }} data-testid="check-queue-intro">
        Boss Man runs every check on the runner. Agents ask for a check, it keeps going after the agent's session ends or the runner restarts, a pass on the same code is reused, and the agent is woken with the result. The merge check before each merge goes through the same line.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor="check-slots">Checks at once (1 to {d.maxSlots})</label>
        <input id="check-slots" type="number" min={1} max={d.maxSlots} value={v.slots} onChange={(e) => setEdit({ ...v, slots: e.target.value })} style={{ width: 80 }} />
        <p className="muted" style={{ fontSize: 14 }}>
          How many queued checks one company's runner runs at the same time (default {d.defaultSlots}). Each check uses a lot of memory and CPU: raise it only if the runner's machine has room, or checks start failing with out-of-memory errors. The runners' memory follows this number; there is nothing to edit on the host.
        </p>
        {/* BOS-1602: what the company runner's slots take; shown only to a server that knows the setting. */}
        {d.runnerPolicy && (
          <>
            <p style={{ fontSize: 14, margin: 0 }} data-testid="check-runner-split">
              Runner: <strong>{policyLine(d.runnerPolicy, d.slots)}</strong>.
            </p>
            <SlotSplitFields value={v.policy} onChange={(policy) => setEdit({ ...v, policy })} slots={Number.isInteger(n) && n >= 1 ? n : 1} idPrefix="check-runner" />
          </>
        )}
        {d.effectiveSlots !== undefined && (
          <p style={{ fontSize: 14 }} data-testid="check-effective-slots">
            Checks running at once right now: <strong>{d.effectiveSlots}</strong>.
            {d.runnerSlotsReported !== null && d.runnerSlotsReported !== undefined && d.runnerSlotsReported < d.slots ? <> The runner says it runs {d.runnerSlotsReported} at once, so Boss Man starts no more than that until the runner is restarted with the new setting.</> : null}
          </p>
        )}
        {d.runner && (
          <p style={{ fontSize: 14 }} data-testid="check-runner-limit">
            {/* BOS-4032 + BOS-5070: with the machine shared between runners, each runner has its own check count. */}
            {d.runner.shared ? (
              <>Each runner can run up to <strong>{d.runner.slots} {d.runner.slots === 1 ? "check" : "checks"}</strong> at once.</>
            ) : (
              <>
                Limit in force on the runners: <strong>{d.runner.slots} at once</strong> ({Math.round((d.runner.memoryBytes / 1024 ** 3) * 10) / 10} GB memory limit for the whole runner, shared by its agents and every check).
              </>
            )}
            {/* BOS-1498: what the runner is given and why, from Agents at once and Checks at once. */}
            {d.runner.memoryLine ? <> Runner memory: <span data-testid="runner-memory-line">{d.runner.memoryLine}</span></> : null}
            {d.runner.hasMemoryLimit ? <> A limit is the most a runner can use, not memory set aside for it.</> : null}
            {d.runner.perCheckBytes ? <> Separately, Boss Man's own check script stops a single check with a clear message if it uses more than {Math.round((d.runner.perCheckBytes / 1024 ** 3) * 10) / 10} GB, so one runaway check cannot starve the others. A check command you choose for your own project is not stopped at that figure: it can use memory until the runner's whole limit is reached. Keep <strong>Checks at once</strong> low enough for the checks your project runs; on a check worker, <strong>Memory limit per check</strong> sets the most memory one check may use on that machine.</> : null}
            {d.runner.reason && <> <span className="tag red">Lower than the setting</span> {d.runner.reason}</>}
            {d.runner.applying || d.runner.pending > 0 ? <> <span className="tag">Applying</span> {d.runner.pending} runner{d.runner.pending === 1 ? "" : "s"} still on the old limit. Each is restarted when its company has no run going, and agents are woken afterwards.</> : null}
          </p>
        )}
        {d.runner && !d.runner.shared && (d.runner.runnerCount ?? 0) > 1 && (
          <p className="muted" style={{ fontSize: 14 }} data-testid="check-runner-shared-host">
            This machine runs {d.runner.runnerCount} runners (one per company). Each is sized from the machine's whole memory, not a share of it, so together they can be promised more than the machine has. If several companies run checks at once, keep the number low.
          </p>
        )}
      </div>
      {d.runnersTooOld.length > 0 && (
        <p style={{ fontSize: 14 }} data-testid="check-queue-old-runner">
          <span className="tag red">Update needed</span> The runner for {d.runnersTooOld.join(", ")} is too old to run queued checks; their checks would wait until you update the runners (Updates → Build and update runners).
        </p>
      )}
      <label style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
        <input type="checkbox" data-testid="merge-train" checked={v.train} onChange={(e) => setEdit({ ...v, train: e.target.checked })} />
        <span>
          <strong>Merge approved work in the order it was approved.</strong> <code className="mono">merge queue</code>{" "}
          <span className="muted">Up to one approved ticket per check slot is checked on top of the tickets ahead of it, and they land in that order, so a merge landing ahead no longer spoils the long checks behind it. Main still only ever gets exactly what passed its check. For a project whose "GitHub CI" is "Every merge", each one also runs on GitHub, and a GitHub pass on a ticket further back lets the tickets ahead of it land too. Turning it off takes effect for the next merge.</span>
        </span>
      </label>
      {v.train && (d.runnersTooOldForTrain ?? []).length > 0 && (
        <p style={{ fontSize: 14 }} data-testid="merge-train-old-runner">
          <span className="tag red">Update needed</span> The runner for {d.runnersTooOldForTrain!.join(", ")} is too old to merge approved work in order; its merges go one at a time, as before, until you update the runners (Updates → Build and update runners).
        </p>
      )}
      {/* BOS-1803: how long a background-lane merge lets newer ordinary work go first, then it waits by when it joined. */}
      {hasLaneAge && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <label htmlFor="check-lane-age">Background checks give way for (minutes, 0 to {MAX_LANE_AGE_MINUTES})</label>
          <input id="check-lane-age" type="number" min={0} max={MAX_LANE_AGE_MINUTES} value={v.laneAge} onChange={(e) => setEdit({ ...v, laneAge: e.target.value })} style={{ width: 80 }} />
          <p className="muted" style={{ fontSize: 14 }}>
            Approved work from agents that do background work lets newer ordinary work merge first for this long; after that it takes its place by when it joined the line (default {d.defaultLaneAgeMinutes ?? 120}). 0 means it always goes after ordinary work.
          </p>
        </div>
      )}
      <CheckWorkers workers={d.workers ?? []} maxSlots={d.maxSlots} reload={view.reload} companyId={companyId} />
      <div>
        <SaveButton
          dirty={changed}
          saved={savedQueue}
          busy={act.busy}
          disabled={!valid}
          onClick={() =>
            void act.run(async () => {
              const r = await api<CheckQueueView>("/api/settings/check-queue", { method: "PUT", body: { slots: n, train: v.train, ...(d.runnerPolicy ? { runnerPolicy: v.policy } : {}), ...(hasLaneAge ? { laneAgeMinutes: lane } : {}) } });
              setSavedQueue(true);
              setEdit(null);
              view.reload();
              return `Saved.${r.applying ? " The runners are restarted with the new limit as each company goes idle." : ""}`;
            })
          }
        />
      </div>
      {act.view}
      <GithubCiPerProjectNote />
      <MergeCarrySetting />
    </Section>
  );
}

/** BOS-4370: GitHub CI is chosen for each project; there is no company-wide switch. This line only says where. */
export function GithubCiPerProjectNote() {
  return (
    <p style={{ fontSize: 14 }} data-testid="github-ci-per-project">
      Whether merges wait on GitHub CI is set for each project: press Edit settings next to a project on the <a href="#/projects">Projects page</a> and choose its "GitHub CI".
    </p>
  );
}

/** BOS-1762: land a passed merge when main's newer changes touch none of its files, and the landing turn's cap. Both on by default. */
export function MergeCarrySetting() {
  const view = usePoll((signal) => api<{ on: boolean; turnMinutes: number; refresh?: boolean }>("/api/settings/merge-carry", { signal }), 60_000, "merge-carry");
  const act = useAction();
  const [minutes, setMinutes] = useState<string | null>(null);
  const [savedTurn, setSavedTurn] = useState(false);
  const d = view.data;
  if (!d) return null;
  const shown = minutes ?? String(d.turnMinutes);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }} data-testid="merge-carry">
      <label style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
        <input
          type="checkbox"
          checked={d.on}
          disabled={act.busy}
          onChange={(e) => {
            const next = e.target.checked;
            void act.run(async () => {
              await api("/api/settings/merge-carry", { method: "PUT", body: { on: next } });
              view.reload();
              return next ? "Saved. A passed merge now lands when main's newer changes touch none of its files." : "Saved. A merge is tested again whenever main moves.";
            });
          }}
        />
        <span>
          <strong>Land passed merges when main moved elsewhere</strong>{" "}
          <span className="muted">
            When a change has passed its checks but main moved meanwhile, Boss Man lands it anyway if main's newer changes touch none of its files and none of the project's dependency, container or check-script files. A new database migration, CI workflow or build setting on main still means testing again, but only for a change that touches the same kind of file (or the same app's code). Main's own CI checks the result. Off: every main move means testing the change again.
          </span>
        </span>
      </label>
      {d.refresh === undefined ? null : (
        <label style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
          <input
            type="checkbox"
            checked={d.refresh}
            disabled={act.busy}
            onChange={(e) => {
              const next = e.target.checked;
              void act.run(async () => {
                await api("/api/settings/merge-carry", { method: "PUT", body: { refresh: next } });
                view.reload();
                return next ? "Saved. A waiting merge is now rebuilt as soon as main moves under it." : "Saved. A waiting merge is now rebuilt only when it comes to land.";
              });
            }}
          />
          <span>
            <strong>Rebuild waiting merges when main moves</strong>{" "}
            <span className="muted">
              When main moves while an approved change waits for its check or for another change's landing turn, Boss Man rebuilds it on the new main straight away instead of when it comes to land. With GitHub CI on, only a change that couldn't land across the move is rebuilt, and its GitHub run starts again. Off: a waiting merge is rebuilt only when it comes to land.
            </span>
          </span>
        </label>
      )}
      <label style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
        <span>
          <strong>Landing turn</strong>{" "}
          <span className="muted">A change rebuilt twice because main moved gets a turn: other changes wait to land for up to this many minutes. 0 turns it off.</span>
        </span>
        <NumberField aria-label="Landing turn in minutes" value={shown} style={{ width: 80 }} disabled={act.busy} onChange={setMinutes} />
        <SaveButton
          dirty={shown !== String(d.turnMinutes)}
          ariaLabel="Save landing turn"
          saved={savedTurn}
          busy={act.busy}
          disabled={!/^\d+$/.test(shown) || Number(shown) > 240}
          onClick={() =>
            void act.run(async () => {
              await api("/api/settings/merge-carry", { method: "PUT", body: { turnMinutes: Number(shown) } });
              setMinutes(null);
              setSavedTurn(true);
              view.reload();
              return Number(shown) === 0 ? "Saved. No landing turns." : `Saved. Landing turns last up to ${shown} minutes.`;
            })
          }
        />
      </label>
      {act.view}
    </div>
  );
}

type MainCiView = { on: boolean; projects: Array<{ projectId: string; project: string; status: { state: string; detail?: string } }> };

/** Settings → Server and runner → Main's CI (BOS-1072): the switch for the watcher that opens a ticket when GitHub CI fails on main, and its plain line per project. */
export function MainCiSetting() {  const view = usePoll((signal) => api<MainCiView>("/api/settings/main-ci", { signal }), 60_000, "main-ci");
  const act = useAction();
  const d = view.data;
  if (!d) {
    return (
      <Section id="main-ci-h" title="Main's CI">
        {view.error ? <LoadError what="the Main's CI setting" message={view.error.message} onRetry={view.reload} /> : <Loader label="Loading the Main's CI setting" />}
      </Section>
    );
  }
  return (
    <Section id="main-ci-h" title="Main's CI">
      <p className="muted" style={{ fontSize: 14 }}>
        When GitHub's CI fails on a project's main branch (a push or the nightly run), Boss Man opens one ticket for each failing step, adds later failed runs to it instead of opening another, and says so on it when main is green again. It sends no cards and no alerts.
      </p>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input
          type="checkbox"
          checked={d.on}
          disabled={act.busy}
          onChange={(e) =>
            void act.run(async () => {
              await api<MainCiView>("/api/settings/main-ci", { method: "PUT", body: { on: e.target.checked } });
              view.reload();
              return e.target.checked ? "Watching main's CI." : "Stopped watching main's CI.";
            })
          }
        />
        Watch main's CI and open tickets for failures
      </label>
      {d.on && d.projects.length > 0 && (
        <ul style={{ fontSize: 14 }} data-testid="main-ci-status">
          {d.projects.map((p) => (
            <li key={p.projectId}>
              <strong>{p.project}:</strong> {p.status.detail ?? "Not checked yet."}
            </li>
          ))}
        </ul>
      )}
      {act.view}
    </Section>
  );
}

type EmailView = { settings: { host: string; port: number; security: "starttls" | "tls" | "none"; username: string | null; fromAddress: string; fromName: string | null; hasPassword: boolean } | null; configured: boolean };

/** Outgoing email (BOS-1387): plain authenticated SMTP. The password goes to the secret store and is never shown again. */
export function EmailSetting() {
  const view = usePoll((signal) => api<EmailView>("/api/settings/email", { signal }), 60_000, "email-settings");
  const act = useAction();
  const testAct = useAction();
  const [edit, setEdit] = useState<{ host: string; port: string; security: "starttls" | "tls" | "none"; username: string; fromAddress: string; fromName: string; password: string } | null>(null);
  const [testTo, setTestTo] = useState("");
  const [savedEmail, setSavedEmail] = useState(false);
  const d = view.data;
  if (!d) {
    return (
      <Section id="email-h" title="Outgoing email">
        {view.error ? <LoadError what="the email setting" message={view.error.message} onRetry={view.reload} /> : <Loader label="Loading the email setting" />}
      </Section>
    );
  }
  const s = d.settings;
  const base = { host: s?.host ?? "", port: String(s?.port ?? 587), security: s?.security ?? "starttls", username: s?.username ?? "", fromAddress: s?.fromAddress ?? "", fromName: s?.fromName ?? "", password: "" };
  const v = edit ?? base;
  const dirty = (Object.keys(base) as (keyof typeof base)[]).some((k) => v[k] !== base[k]);
  const set = (patch: Partial<typeof v>) => setEdit({ ...v, ...patch });
  const port = Number(v.port);
  const valid = v.host.trim() !== "" && Number.isInteger(port) && port >= 1 && port <= 65535 && v.fromAddress.includes("@");
  const field = { display: "flex", flexDirection: "column", gap: 4 } as const;
  return (
    <Section id="email-h" title="Outgoing email">
      <p className="muted" style={{ fontSize: 14 }}>
        {d.configured ? "Outgoing email is on." : "Outgoing email is off: nothing that needs email (like the portal's confirmation emails) can send until you set it up."} Use the SMTP details your mail provider gives you (for Proton Mail: smtp.protonmail.ch, port 587, STARTTLS, your address and its SMTP token). The password is kept in Boss Man's secret store and is never shown again.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
        <div style={field}>
          <label htmlFor="email-host">Server</label>
          <input id="email-host" value={v.host} placeholder="smtp.example.com" onChange={(e) => set({ host: e.target.value })} />
        </div>
        <div style={field}>
          <label htmlFor="email-port">Port</label>
          <input id="email-port" type="number" min={1} max={65535} value={v.port} onChange={(e) => set({ port: e.target.value })} style={{ width: 100 }} />
        </div>
        <div style={field}>
          <label htmlFor="email-security">Security</label>
          <select id="email-security" value={v.security} onChange={(e) => set({ security: e.target.value as typeof v.security })}>
            <option value="starttls">STARTTLS (usually port 587)</option>
            <option value="tls">TLS from the start (usually port 465)</option>
            <option value="none">None (not encrypted)</option>
          </select>
        </div>
        <div style={field}>
          <label htmlFor="email-user">Username</label>
          <input id="email-user" value={v.username} autoComplete="off" onChange={(e) => set({ username: e.target.value })} />
        </div>
        <div style={field}>
          <label htmlFor="email-password">Password or token</label>
          <input id="email-password" type="password" value={v.password} autoComplete="new-password" placeholder={s?.hasPassword ? "Saved (type to replace)" : ""} onChange={(e) => set({ password: e.target.value })} />
        </div>
        <div style={field}>
          <label htmlFor="email-from">From address</label>
          <input id="email-from" type="email" value={v.fromAddress} placeholder="boss@example.com" onChange={(e) => set({ fromAddress: e.target.value })} />
        </div>
        <div style={field}>
          <label htmlFor="email-from-name">From name (optional)</label>
          <input id="email-from-name" value={v.fromName} onChange={(e) => set({ fromName: e.target.value })} />
        </div>
      </div>
      {v.security === "none" && <p role="note" className="error" style={{ fontSize: 14 }}>With no security the password and the mail cross the network in the clear. Use it only on a network you trust.</p>}
      <p className="muted" style={{ fontSize: 14 }}>
        The sending domain needs SPF, DKIM and DMARC records, or mail will land in spam. The Writer's guide has the details.
      </p>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <SaveButton
          dirty={dirty}
          saved={savedEmail}
          busy={act.busy}
          disabled={!valid}
          onClick={() =>
            void act.run(async () => {
              await api("/api/settings/email", { method: "PUT", body: { host: v.host, port, security: v.security, username: v.username.trim() || null, fromAddress: v.fromAddress, fromName: v.fromName.trim() || null, ...(v.password ? { password: v.password } : {}) } });
              setEdit(null);
              setSavedEmail(true);
              view.reload();
              return "Saved.";
            })
          }
        />
        {d.configured && (
          <button
            type="button"
            className="btn"
            disabled={act.busy}
            onClick={() => {
              if (!window.confirm("Turn off outgoing email? The mail server details and password are deleted, and you would need to enter them again.")) return;
              void act.run(async () => {
                await api("/api/settings/email", { method: "DELETE" });
                setEdit(null);
                view.reload();
                return "Outgoing email is off and the password is removed.";
              });
            }}
          >
            Turn off
          </button>
        )}
      </div>
      {act.view}
      {d.configured && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <label htmlFor="email-test-to">Send a test email to</label>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <input id="email-test-to" type="email" value={testTo} placeholder="you@example.com" onChange={(e) => setTestTo(e.target.value)} />
            <button
              type="button"
              className="btn"
              disabled={testAct.busy || !testTo.includes("@")}
              onClick={() =>
                void testAct.run(async () => {
                  await api("/api/settings/email/test", { method: "POST", body: { to: testTo } });
                  return `Sent. Check ${testTo} (and its spam folder).`;
                })
              }
            >
              Send test email
            </button>
          </div>
          <p className="muted" style={{ fontSize: 14 }}>The test uses the saved settings, so save first.</p>
          {testAct.view}
        </div>
      )}
    </Section>
  );
}

