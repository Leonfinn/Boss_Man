// The merge line banner (BOS-1507, design BOS-1490; two states since BOS-1594): one component for the Dashboard and
// Decisions. The server decides the line's state once (merge-line-health.ts, carried on the Merge queue read as
// `line`) and the jam alert reads the same verdict, so the two never disagree.
//  - stuck: nothing is moving and someone has to act. Red, names the cause and the one step that fixes it.
//  - over capacity: merges land, but slowly. Calm blue-grey, no alarm, says how long the queue will take.
//  - healthy: no banner.
// No dismiss button: it leaves when the problem does.
// Every count here is written with its one label from @boss-man/shared owner-figures (R43, BOS-1716).
import { figureText, slowEstimateClause, slowLineCounts, type EstimateUnreliable } from "@boss-man/shared";
import { api } from "../api";
import { usePoll } from "../hooks";

/** The server's verdict on the merge line (merge-line-health.ts). */
export type MergeLine =
  | { state: "healthy" }
  | { state: "stuck"; cause: string; title: string; reason: string; fix: string; others: number }
  | { state: "over_capacity"; waiting: number; inQueue?: number; covered?: number; unreliable?: EstimateUnreliable | null; etaMinutes: number | null; etaAt?: string | null; lastLandedAt: string | null; advice: string | null }
  | { state: "held_behind_fix"; held: number; fixes: HeldFix[]; since: string | null }
  | { state: "paused"; reason: string; since: string; until: string; startedBy?: string; endsBy?: PauseEnd; inUse: number; slots: number };

/**
 * BOS-4330: what happens when an update's wait to start ends (the server's QuietWaitEnd): it goes ahead, it goes ahead only
 * with enough free memory, or it waits for a person to apply it and the pause just lifts. Absent once it is under way.
 */
export type PauseEnd = "go-ahead" | "if-memory" | "by-hand";

/**
 * R44: new checks are paused on purpose (a server update). BOS-4330: `until` is when the wait it is in now ends (the same
 * time server_status updateWaits gives), `startedBy` who or what started it, and `endsBy` what happens then.
 */
export type PausedSummary = { reason: string; since: string; until: string; startedBy?: string; endsBy?: PauseEnd; inUse: number; slots: number };

/** The deliberate pause, or null: only the server's "paused" verdict counts. */
export function pausedSummary(view: Pick<MergeHealthView, "line"> | null | undefined): PausedSummary | null {
  const l = view?.line;
  return l?.state === "paused" ? { reason: l.reason, since: l.since, until: l.until, ...(l.startedBy ? { startedBy: l.startedBy } : {}), ...(l.endsBy ? { endsBy: l.endsBy } : {}), inUse: l.inUse, slots: l.slots } : null;
}

/**
 * BOS-4330: "Paused for a server update since 17:42, started by the owner (alex) with Deploy on the update card for 996d01a4; it
 * goes ahead by 18:42 at the latest, and new checks start once it is done." What follows the start depends on `endsBy`. The
 * server's pausedHead (merge-line-health.ts) words it the same.
 */
export function pausedText(p: PausedSummary): string {
  const by = p.startedBy ? `, started by ${p.startedBy}` : "";
  const at = clock(p.until);
  const end =
    p.endsBy === "go-ahead"
      ? `it goes ahead by ${at} at the latest, and new checks start once it is done.`
      : p.endsBy === "if-memory"
        ? `it goes ahead by ${at} only if the machine reports enough free memory; if not, it is not sent and new checks start again.`
        : p.endsBy === "by-hand"
          ? `it waits to be applied by hand, and if it hasn't been by ${at}, new checks start again.`
          : `new checks start once it is done; the step it is on ends by ${at} at the latest.`;
  return `Paused for ${p.reason} since ${clock(p.since)}${by}; ${end}`;
}

/**
 * BOS-1800: what the pause waits for, so the owner need not ask whether to stop the running checks. BOS-4330: "can start
 * now" and "is waiting for the checks" only for an update that starts by itself once they finish.
 */
export function pausedWaitText(p: PausedSummary): string {
  const reason = `${p.reason.charAt(0).toUpperCase()}${p.reason.slice(1)}`;
  const finish = p.inUse === 0 ? "" : p.inUse === 1 ? " The 1 running check finishes as usual; nothing needs stopping." : ` The ${p.inUse} running checks finish as usual; nothing needs stopping.`;
  if (p.endsBy === "by-hand") return `${reason} is applied by hand, from its to-do in Decisions. No new merge starts until then.${finish}`;
  if (p.endsBy === "if-memory") return `${reason} is waiting for the machine to report enough free memory. No new merge starts until it is done or its wait ends.${finish}`;
  if (!p.endsBy) return `${reason} is under way. No new merge starts until it is done.${finish}`;
  if (p.inUse === 0) return `Nothing is running, so ${p.reason} can start now. No new merge starts until it is done.`;
  return `${reason} is waiting for ${p.inUse === 1 ? "the 1 running check" : `these ${p.inUse} running checks`} to finish; no new merges start until it's done. Nothing needs stopping.`;
}

/** "2 of 5 in use: new checks paused": the slot line while the pause lasts. */
export function pausedSlotsText(p: PausedSummary): string {
  return `${p.inUse} of ${p.slots} ${p.slots === 1 ? "slot" : "slots"} in use: new checks paused`;
}

/** A ticket that fixes the merge check and holds approved work (R28). */
export type HeldFix = { ticketId: string; ref: string | null; title: string; stateText: string; ownerUpdate: boolean; updateCardId?: string | null };
export type HeldSummary = { held: number; fixes: HeldFix[]; since: string | null };

/** Approved work held behind a main fix, or null: only the server's "held_behind_fix" verdict counts. */
export function heldSummary(view: Pick<MergeHealthView, "line"> | null | undefined): HeldSummary | null {
  const l = view?.line;
  return l?.state === "held_behind_fix" ? { held: l.held, fixes: l.fixes, since: l.since } : null;
}

/** The one plain sentence for the line, with what ends it; the same words everywhere it shows. */
export function heldText(h: HeldSummary): string {
  const fixes = h.fixes.map((f) => `${f.ref ?? `"${f.title}"`} (${f.stateText})`).join(" and ");
  const end = h.fixes.some((f) => f.ownerUpdate) ? "They go on once the server update runs." : "They merge by themselves once it is merged and live.";
  return `Merges are held: ${figureText("mergeQueue.heldBehindFix", h.held)} the fix ${fixes}${h.since ? `, since ${clock(h.since)}` : ""}. ${end}`;
}

/** The calm amber line (never the red "stuck" banner); links the fix tickets. */
export function HeldBehindFixLine({ held }: { held: HeldSummary }) {
  return (
    <div className="mq-held-fix" role="status" data-held-behind-fix="true">
      <strong>Merges are held: {figureText("mergeQueue.heldBehindFix", held.held)} the fix</strong>{" "}
      {held.fixes.map((f, i) => (
        <span key={f.ticketId}>
          {i > 0 ? " and " : ""}
          <a href={`#/tickets/${f.ticketId}`} title={f.title}>{f.ref ?? f.title}</a> ({f.stateText})
        </span>
      ))}
      {held.since ? `, since ${clock(held.since)}` : ""}. {held.fixes.some((f) => f.ownerUpdate) ? "They go on once the server update runs." : "They merge by themselves once it is merged and live."}
      {held.fixes.filter((f) => f.ownerUpdate && f.updateCardId).slice(0, 1).map((f) => (
        <span key={f.updateCardId}>
          {" "}
          <a href={`#/decisions/${f.updateCardId}`} data-update-card={f.updateCardId}>Open the update card</a>.
        </span>
      ))}
    </div>
  );
}

/** The part of the Merge queue read the banner and the Dashboard's Merges line need. */
export type MergeHealthView = {
  waitingCount: number;
  /** R43 mergeQueue.inLine: waiting and running, the badge's figure; absent from an older server (use waitingCount). */
  lineCount?: number;
  stuckCount?: number;
  /** Absent from a server older than BOS-1594: then nothing is shown rather than a guess. */
  line?: MergeLine;
  /** R47: absent from an older server, and null when a limit is set or the line has not grown. */
  startBrakeOff?: BrakeOffSummary | null;
};

/** R43 mergeQueue.inLine: the one "N in the merge line" figure the badge, the Merges tab and the Dashboard show. */
export function inLineOf(view: Pick<MergeHealthView, "waitingCount" | "lineCount">): number {
  return view.lineCount ?? view.waitingCount;
}

export type StuckSummary = { title: string; reason: string; fix: string; others: number };
export type SlowSummary = { waiting: number; inQueue?: number; covered?: number; unreliable?: EstimateUnreliable | null; etaMinutes: number | null; etaAt?: string | null; lastLandedAt: string | null; advice: string | null };

/** "16 h", "1 h 20 min", "45 min": the same words as the server's alert. */
export function waitedText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** What is stuck, or null: only the server's "stuck" verdict counts. */
export function stuckSummary(view: Pick<MergeHealthView, "line">): StuckSummary | null {
  const l = view.line;
  return l?.state === "stuck" ? { title: l.title, reason: l.reason, fix: l.fix, others: l.others } : null;
}

/** Merging but slowly, or null. */
export function slowSummary(view: Pick<MergeHealthView, "line">): SlowSummary | null {
  const l = view.line;
  return l?.state === "over_capacity" ? { waiting: l.waiting, inQueue: l.inQueue, ...(l.covered !== undefined ? { covered: l.covered } : {}), ...(l.unreliable ? { unreliable: l.unreliable } : {}), etaMinutes: l.etaMinutes, etaAt: l.etaAt ?? null, lastLandedAt: l.lastLandedAt, advice: l.advice } : null;
}

/** "Merging, but slowly: 17 for Boss Man to merge, about 4 h to clear at the current rate, last landed 19:03." */
export function slowText(s: SlowSummary): string {
  const eta = slowEstimateClause(s, clock);
  const last = s.lastLandedAt ? `, last landed ${clock(s.lastLandedAt)}` : "";
  return `Merging, but slowly: ${slowLineCounts(s)}${eta}${last}.`;
}

/** R47: the start brake has no limit and the line has grown for an hour; null when a limit is set (nothing is said then). */
export type BrakeOffSummary = { waiting: number; suggestedLimit: number };
export function brakeOffSummary(view: Pick<MergeHealthView, "startBrakeOff">): BrakeOffSummary | null {
  return view.startBrakeOff ?? null;
}
export const brakeOffText = (b: BrakeOffSummary) => `Start brake off, ${b.waiting} waiting; suggested limit ${b.suggestedLimit}`;

export function MergesStuckBanner({ stuck, slow, paused, brakeOff, companyId, part = "all" }: { stuck: StuckSummary | null; slow?: SlowSummary | null; paused?: PausedSummary | null; brakeOff?: BrakeOffSummary | null; companyId?: string; /** BOS-3136: on Decisions the alarm leads the page and the in-place banner must not draw the stuck line again. */ part?: "all" | "stuck" | "calm" }) {
  const href = companyId ? `#/merge-queue/${companyId}` : "#/merge-queue";
  // A part of the banner only draws its own states (BOS-3136): the alarm is "stuck" alone, the in-place banner "calm".
  const showStuck: StuckSummary | null = part === "calm" ? null : stuck;
  const calm = part === "stuck" ? { slow: null, paused: null, brakeOff: null } : { slow, paused, brakeOff };
  if (!showStuck && !calm.slow && !calm.paused && calm.brakeOff) {
    return (
      <div className="merges-banner merges-banner-slow" role="status">
        <a className="merges-banner-link" href="#/settings">
          <span className="merges-banner-sym" aria-hidden="true">…</span>
          <span className="merges-banner-text">
            <strong>{brakeOffText(calm.brakeOff)}</strong>
            <span>The merge queue has grown for an hour and new starts are not held. Set "Hold new starts while this many merges are waiting" in Settings.</span>
          </span>
          <span className="merges-banner-go">Open Settings</span>
        </a>
      </div>
    );
  }
  if (calm.paused) {
    return (
      <div className="merges-banner merges-banner-slow" role="status" data-merge-paused="true">
        <a className="merges-banner-link" href={href}>
          <span className="merges-banner-sym" aria-hidden="true">‖</span>
          <span className="merges-banner-text">
            <strong>{pausedText(calm.paused)}</strong>
            <span>{sentence(pausedSlotsText(calm.paused))}</span>
          </span>
          <span className="merges-banner-go">Open Merge queue</span>
        </a>
      </div>
    );
  }
  if (showStuck) {
    const behind = showStuck.others > 0 ? ` ${figureText("mergeQueue.behindIt", showStuck.others)}.` : "";
    return (
      <div className="merges-banner" role="status">
        <a className="merges-banner-link" href={href}>
          <span className="merges-banner-sym" aria-hidden="true">!</span>
          <span className="merges-banner-text">
            <strong>Merges are stuck: {showStuck.title}</strong>
            {showStuck.reason ? (
              <span>
                {sentence(showStuck.reason)}
                {behind}
              </span>
            ) : behind ? (
              <span>{behind.trim()}</span>
            ) : null}
            <span>Fix: {sentence(showStuck.fix)}</span>
          </span>
          <span className="merges-banner-go">Open Merge queue</span>
        </a>
      </div>
    );
  }
  if (calm.slow) {
    return (
      <div className="merges-banner merges-banner-slow" role="status">
        <a className="merges-banner-link" href={href}>
          <span className="merges-banner-sym" aria-hidden="true">…</span>
          <span className="merges-banner-text">
            <strong>{slowText(calm.slow)}</strong>
            {calm.slow.advice ? <span>{calm.slow.advice}</span> : null}
          </span>
          <span className="merges-banner-go">Open Merge queue</span>
        </a>
      </div>
    );
  }
  return null;
}

/**
 * BOS-3136: the "Merges are stuck" alarm on its own, for the top of Decisions, where the owner sees it before the
 * cards. Null when nothing is stuck: the calm states (slow, paused, brake off) are not an alarm worth the top of
 * the page, and Decisions shows them in its usual place when it asks for the whole banner.
 */
export function MergesStuckAlarmFor({ companyId }: { companyId: string | undefined }) {
  const view = usePoll(
    (signal) => (companyId ? api<MergeHealthView>(`/api/companies/${companyId}/merge-queue`, { signal }).catch(() => null) : Promise.resolve(null)),
    20_000,
    `merge-banner-${companyId}`,
  );
  const stuck = view.data ? stuckSummary(view.data) : null;
  return stuck ? <MergesStuckBanner stuck={stuck} companyId={companyId} part="stuck" /> : null;
}

/** The banner with its own read, for a page that has no Merge queue read of its own (Decisions). A failed read shows nothing. */
export function MergesStuckBannerFor({ companyId }: { companyId: string | undefined }) {
  const view = usePoll(
    (signal) => (companyId ? api<MergeHealthView>(`/api/companies/${companyId}/merge-queue`, { signal }).catch(() => null) : Promise.resolve(null)),
    20_000,
    `merge-banner-${companyId}`,
  );
  return <MergesStuckBanner stuck={view.data ? stuckSummary(view.data) : null} slow={view.data ? slowSummary(view.data) : null} paused={view.data ? pausedSummary(view.data) : null} brakeOff={view.data ? brakeOffSummary(view.data) : null} companyId={companyId} part="calm" />;
}
