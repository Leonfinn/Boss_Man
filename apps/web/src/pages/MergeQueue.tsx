// The merge queue (BOS-587): approved work waiting to merge, the check running now, and how the
// last ones ended. Read-only and in plain words; it never changes the queue. It reloads on the
// usual live-update poll, so a merge that starts or finishes shows without a page reload.
// BOS-1239 (design BOS-1207): what needs the owner comes first (status pills, a Needs you card), the
// merge order stays as it is, rows carry one short state word, and "main is red" is said once.
import { useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { Company } from "../api";
import { api } from "../api";
import { linked } from "../components/MessageText";
import { hashQuery, usePoll, useRoute } from "../hooks";
import { ago } from "./Dashboard";
import { Loader } from "../components/Loader";
import { checkDoneOnText, runningOnText, slotSplitText, SERVER_PLACE } from "../check-place";
import { HeldBehindFixLine, heldSummary, inLineOf, pausedSlotsText, pausedSummary, pausedText, pausedWaitText, type HeldSummary, type MergeLine, type PausedSummary } from "../components/MergesStuckBanner";
import { boardLane, figureText, lineEstimateText, stateWords, type EstimateUnreliable, type OwnerFigureName } from "@boss-man/shared";
import { filterWords, matchesFilter, searchableText, shownCountText, shownOfTotalText } from "../merge-queue-filter";

type Phase = "queued" | "checking" | "merging" | "waiting_to_retry" | "retrying_git";
/** BOS-3945: one earlier GitHub CI run of a seat, with the cause the merge records give it. */
export type CiRestart = { at: string; reason: string };
/** BOS-3945: a seat's GitHub CI wait. Restarts and the total seat wait are absent when it never restarted. */
export type CiWaitInfo = { minutes: number; waiting: string[]; /** BOS-4239: it pushed nothing itself; it rides on this ticket's run (BOS-n). */ rides?: string; restarts?: CiRestart[]; seatMinutes?: number | null };
type RunningNow = { ticketId: string; ref: string | null; title: string; phase: Phase; startedAt: string; startedBy: string; minutes: number; what: "merge_check" | "agent_check"; slot: number; overLimit: boolean; stall?: { why: keyof typeof STALL_TAG }; ci?: CiWaitInfo; ciBudget?: { since: string; nextSlotAt: string }; ranOn?: string | null; statusLine?: StatusLine };
export type WaitingState = "waiting_for_seat" | "waiting_for_slot" | "check_failed_retrying" | "needs_you" | "waiting_for_sign_off" | "waiting_for_check_capacity" | "checking" | "waiting_host" | "waiting_for_decision" | "waiting_for_other_ticket" | "held" | "waiting_for_ci" | "waiting_for_turn";
/** BOS-4671: what the tag of a running row that looks stuck says, by the server's reason. */
const STALL_TAG = { silent: "no output", too_long: "taking too long", push: "push not finishing" } as const;
/** Approved work held by the carried-work guard (BOS-130, BOS-766): the ticket(s) it waits for. */
type CarriedHold = { ticketId: string | null; ref: string | null; title: string };
/** The card a waiting merge is held by (BOS-1078): named, with who raised it and a link straight to it. */
type HoldingCard = { id: string; kind: "sign_off" | "hold" | "merge"; question: string; raisedBy: string | null; raisedAt: string; staleHint: string | null };
type WaitingRow = { ticketId: string; ref: string | null; title: string; minutes: number; state: WaitingState; label: string; stuck: boolean; next: string | null; actor: "agent" | "ceo" | "owner" | "system" | null; decisionId: string | null; risk: string; urgent: boolean; failedCheck: boolean; carried?: CarriedHold[]; card?: HoldingCard | null; signedOffAt?: string | null; place?: number | null; why?: string | null; ranOn?: string | null; ci?: CiWaitInfo; statusLine?: StatusLine };
type RecentRow = { ticketId: string; ref: string | null; title: string; result: "merged" | "check_failed"; detail: string; at: string; stageLine?: string };
type MergeQueueData = { companyId: string; slots: number; serverHost?: string | null; slotSplit?: Array<{ ranOn: string; slots: number }>; running: RunningNow[]; waiting: WaitingRow[]; recent: RecentRow[]; waitingCount: number; lineCount?: number; line?: MergeLine; clearAt?: string | null; clearTickets?: Array<{ ticketId: string; ref: string }>; estimateUnreliable?: EstimateUnreliable | null; landingTurns?: LandingTurn[]; updateWait?: UpdateWait; releaseWindows?: ReleaseWindow[]; crowdedBlockers?: CrowdedBlocker[] };
/** BOS-3211: a project's open release window (server: release-window.ts companyReleaseWindows). `closes` is its own closing sentence. */
export type ReleaseWindow = { projectId: string; project: string; label: string; closes: string; why: string; closesBy: string };
/** BOS-3715: an open ticket three finished or more are waiting on, shown at the top of the Merge queue. */
export type CrowdedBlocker = { ticketId: string; ref: string | null; title: string; state: string; /** BOS-3711: the ticket's lane facts, so an owner-waiting crowded blocker reads "waiting for you" here too. */ reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null; waitingOnOwner?: boolean; assignee: string | null; urgent: boolean; waitingFinished: number; waitingRefs: string[] };

function listWords(xs: string[]): string {
  if (xs.length <= 1) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** BOS-3715: finished tickets held behind one open ticket. Shown above the rest of the queue, so that ticket is seen first. */
export function CrowdedBlockers({ rows }: { rows: CrowdedBlocker[] }) {
  if (!rows.length) return null;
  return (
    <section className="mq-crowded" aria-labelledby="mq-crowded-h" data-crowded-blockers="true">
      <SectionHead title="Finished work waiting on one ticket" fact={rows.some((r) => r.urgent) ? "shown first, marked urgent" : "shown first"} />
      <div className="mq-list">
        {rows.map((r) => (
          <article key={r.ticketId} className="card mq-item" data-crowded-blocker={r.ticketId}>
            <div className="mq-head">
              <TicketLink id={r.ticketId} ref={r.ref} title={r.title} />
              {r.urgent && <span className="tag amber">urgent</span>}
            </div>
            <p className="mq-line">
              {r.waitingFinished} finished {r.waitingFinished === 1 ? "ticket waits" : "tickets wait"} on this one{r.waitingRefs.length ? ` (${listWords(r.waitingRefs)})` : ""}. It is{" "}
              {boardLane({ systemState: r.state, reviewStage: r.reviewStage ?? null, waitingOnOwner: r.waitingOnOwner ?? null }).words || stateWords(r.state).toLowerCase()}.{" "}
              {r.assignee ? `Assigned to ${r.assignee}.` : "Nobody is assigned."}
            </p>
          </article>
        ))}
      </div>
    </section>
  );
}

/** BOS-3211: one line per open release window: what waits, why, and when it closes. Nothing when none is open. */
export function ReleaseWindowLines({ windows }: { windows: ReleaseWindow[] }) {
  return (
    <>
      {windows.map((w) => (
        <p key={w.projectId} className="mq-held-fix" role="status" data-release-window="true">
          <strong>Release window open{windows.length > 1 ? ` in ${w.project}` : ""}: changes to workflow files or the docs-check line wait.</strong> {w.why} {w.closes}
        </p>
      ))}
    </>
  );
}

/**
 * BOS-2861: while an update drains, the server's own list of which running checks that update waits for (the drain's
 * waited and not-waited sets, runner-busy.ts updateCheckMarks). Absent when no update waits; an older server never sends it.
 */
export type UpdateWait = { update: "runner" | "server"; checks: Array<{ jobId: string; ticketId: string | null; kind: string; holdsUpdate: boolean }> };
type UpdateMark = UpdateWait["checks"][number];

/**
 * BOS-2861: where a running check runs, and whether the draining update waits for it. "Running on this server (Docker01).
 * The runner update waits for this." / "Running on the check worker Truenas: doesn't hold up the runner update." Without a
 * mark it is the plain place line. On 27 Nov the owner read a worker's new quick check, shown only as "Running", as another
 * 20 minutes of the runner update.
 */
export function placeAndUpdateText(ranOn: string | null | undefined, serverHost: string | null | undefined, mark: UpdateMark | undefined, update: UpdateWait["update"] | undefined): string | null {
  const place = runningOnText(ranOn, serverHost);
  if (!mark || !update) return place;
  if (mark.holdsUpdate) return `${place ? `${place} ` : ""}The ${update} update waits for this.`;
  return place ? `${place.replace(/\.$/, "")}: doesn't hold up the ${update} update.` : `Doesn't hold up the ${update} update.`;
}

function PlaceLine({ ranOn, serverHost, mark, update, as = "p" }: { ranOn?: string | null; serverHost?: string | null; mark?: UpdateMark; update?: UpdateWait["update"]; as?: "p" | "span" }) {
  const text = placeAndUpdateText(ranOn, serverHost, mark, update);
  if (!text) return null;
  const attrs = { "data-check-ran-on": ranOn ? (ranOn === SERVER_PLACE ? "server" : "worker") : undefined, "data-update-wait": mark && update ? (mark.holdsUpdate ? "waits" : "not-waited") : undefined };
  return as === "span" ? <span {...attrs}> {text}</span> : <p className="mq-line" {...attrs}>{text}</p>;
}

const PHASE: Record<Phase, string> = { queued: "about to start the check", checking: "running the check", merging: "merging", waiting_to_retry: "trying again after the runner restarted", retrying_git: "retrying after a push/fetch failure to the git host" };
const ACTOR: Record<NonNullable<WaitingRow["actor"]>, string> = { agent: "the agent", ceo: "the CEO", owner: "you", system: "Boss Man" };

/** "12m", "1h 20m", "3h". */
function waited(minutes: number): string {
  if (minutes < 60) return `${Math.max(0, minutes)}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** BOS-1070: "Waiting for GitHub CI: images (arm64), check, 12 min so far." */
export function ciWaitText(ci: { minutes: number; waiting: string[]; rides?: string; restarts?: CiRestart[]; seatMinutes?: number | null }): string {
  const seat = ci.restarts?.length && ci.seatMinutes != null && ci.seatMinutes > ci.minutes ? ` (${ci.seatMinutes} min since it took its place in the merge queue)` : "";
  // BOS-4239: a ticket stacked ahead in the merge queue pushes no copy of its own; it lands on the pass of the one behind it.
  if (ci.rides) return `Waiting for GitHub CI on ${ci.rides}'s run, which includes this change, ${Math.max(0, ci.minutes)} min so far${seat}. It merges only once that run passes.`;
  return `Waiting for GitHub CI${ci.waiting.length ? `: ${ci.waiting.join(", ")}` : ""}, ${Math.max(0, ci.minutes)} min so far${seat}. It merges only once CI passes.`;
}

/** BOS-4241: "Waiting for GitHub budget, next slot at 14:30 UTC." */
export function ciBudgetWaitText(budget: { nextSlotAt: string }): string {
  return `Waiting for GitHub budget, next slot at ${new Date(budget.nextSlotAt).toISOString().slice(11, 16)} UTC.`;
}

/** "12:55" today, "9 Nov, 12:55" on another day. */
export function clockText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
}

/** BOS-1517: the one status line of a ticket in the merge pipeline, from the server's live view (the queue and the ticket page show the same). */
export type StatusLine = { step: string; since: string; next: string; blocker: string | null; /** BOS-4217: why a seat wait is happening, in plain words. */ message?: string; /** BOS-2359: estimated land time (ISO), when the server could work one out. */ landsAt?: string; /** BOS-3945: a GitHub CI wait's restart history, when it restarted. */ ci?: CiWaitInfo };

/** "Attempt 4 (3 restarts)." — BOS-3945: the attempt number and the count of restarts, shown only when the run restarted. */
export function attemptText(restarts: number): string {
  return `Attempt ${restarts + 1} (${restarts} restart${restarts === 1 ? "" : "s"}).`;
}

/** "+2 earlier restarts" — BOS-3945: the collapsed line for restarts older than the latest. */
export function earlierRestartsText(count: number): string {
  return `+${count} earlier restart${count === 1 ? "" : "s"}`;
}

/**
 * BOS-3945: a seat's GitHub CI restarts. The latest is one line ("Restarted 12:26: …"); older ones fold behind a
 * "+N earlier restarts" line. Nothing at all when the run never restarted.
 */
export function CiRestarts({ ci }: { ci: Pick<CiWaitInfo, "restarts"> }) {
  const restarts = ci.restarts ?? [];
  if (!restarts.length) return null;
  const latest = restarts[restarts.length - 1]!;
  const earlier = restarts.slice(0, -1);
  return (
    <div className="mq-ci-restarts" data-ci-restarts={restarts.length}>
      <p className="mq-line" data-ci-restart-line="true">
        <strong data-ci-attempt="true">{attemptText(restarts.length)}</strong> <span data-ci-restart-latest="true">Restarted {clockText(latest.at)}: {latest.reason}.</span>
      </p>
      {earlier.length ? (
        <details className="mq-ci-earlier">
          <summary>{earlierRestartsText(earlier.length)}</summary>
          <ul>
            {earlier.map((r, i) => (
              <li key={`${r.at}-${i}`} data-ci-earlier-restart="true">
                Restarted {clockText(r.at)}: {r.reason}.
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** BOS-2359: " Expected to land about 15:12." or "" when no estimate. */
function landsText(line: StatusLine): string {
  return line.landsAt ? ` Expected to land about ${clockText(line.landsAt)}.` : "";
}

/** BOS-1546: the same line as one short sentence for a board card: "Waiting for a check slot (2 ahead) · since 09:10. In the way: BOS-7 must merge first." */
export function statusLineText(line: StatusLine): string {
  const blocker = line.blocker ? ` In the way: ${line.blocker.replace(/\.$/, "")}.` : "";
  const reason = line.message ? ` Why: ${line.message.replace(/\.$/, "")}.` : "";
  return `${upFirst(line.step)} · since ${clockText(line.since)}.${reason}${blocker}${landsText(line)}`;
}

/** BOS-2359: a project's landing turn: the holder, what it waits for, when it should land (see the server's LandingTurnView). */
export type LandingTurn = {
  projectId: string;
  holder: { ticketId: string; ref: string | null; title: string | null; since: string; waitingFor: string; waitingSince: string | null; landsAt: string | null; overdue: boolean };
  usualWaitMin: number | null;
  samples: number;
  line: Array<{ ticketId: string; ref: string | null; title: string | null; landsAt: string | null }>;
};

/** "BOS-2337 holds the landing turn since 14:50, waiting for the GitHub run, started 14:52. A landing usually waits about 23 min." */
export function landingTurnText(t: LandingTurn): string {
  const h = t.holder;
  const who = h.ref ?? (h.title ? `"${h.title}"` : "A ticket");
  const wait = `waiting for ${h.waitingFor === "GitHub run" ? "the GitHub run" : h.waitingFor}${h.waitingSince ? `, started ${clockText(h.waitingSince)}` : ""}`;
  const usual = t.usualWaitMin === null ? "" : ` A landing usually waits about ${t.usualWaitMin} min for GitHub${h.overdue ? "; this one is well past that" : ""}.`;
  const lands = h.landsAt ? ` Expected to land about ${clockText(h.landsAt)}.` : "";
  return `${who} holds the landing turn since ${clockText(h.since)}, ${wait}.${usual}${lands}`;
}

/** "Waiting for a place in the merge queue · since 20:39 (12m). Why: …. Next: …. In the way: …." */
export function StatusLineView({ line }: { line: StatusLine }) {
  return (
    <>
      <p className="mq-line" data-status-line="true">
        <strong>{upFirst(line.step)}</strong> · since {clockText(line.since)} ({waited(Math.max(0, Math.round((Date.now() - new Date(line.since).getTime()) / 60_000)))}).
        {line.message ? <span className="mq-sl-part" data-seat-why="true"> Why: {line.message.replace(/\.$/, "")}.</span> : null}
        {line.next ? <span className="mq-sl-part"> Next: {line.next.replace(/\.$/, "")}.</span> : null}
        {line.blocker ? <span className="mq-sl-part" data-in-the-way="true"> In the way: {line.blocker.replace(/\.$/, "")}.</span> : null}
        {line.landsAt ? <span className="mq-sl-part" data-lands-at="true">{landsText(line)}</span> : null}
      </p>
      {line.ci ? <CiRestarts ci={line.ci} /> : null}
    </>
  );
}

/** Who is acting, in plain grammar: "you're acting", "the CEO is acting". */
export function actingText(actor: NonNullable<WaitingRow["actor"]>): string {
  return actor === "owner" ? "you're acting" : `${ACTOR[actor]} is acting`;
}

const upFirst = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The one short state word on a waiting row (BOS-1207): the colour on its left edge only repeats it. */
export function rowState(r: WaitingRow): { word: string; tone: "amber" | "red" | "grey" | "blue" } {
  if (r.actor === "owner") return { word: "Needs you", tone: "amber" };
  if (r.state === "check_failed_retrying") return { word: "Check failed", tone: "red" };
  if (r.stuck) return { word: "Stuck", tone: "red" };
  if (r.state === "checking") return { word: "Checking", tone: "blue" };
  // BOS-2605: its check is over and it waits on GitHub's tests for its merge copy: under way, not queued for a slot.
  if (r.state === "waiting_for_ci") return { word: "On GitHub", tone: "blue" };
  if (r.state === "held" || r.state === "waiting_host" || r.state === "waiting_for_other_ticket" || r.state === "waiting_for_decision") return { word: "Held", tone: "grey" };
  return { word: "Waiting", tone: "grey" };
}

/** The free-slot sentence: never "the slot" when there are several slots. */
export function freeSlotsText(free: number, slots: number): string {
  if (free >= slots) return slots === 1 ? "The slot is free." : slots === 2 ? "Both slots are free." : `All ${slots} slots are free.`;
  if (free === 0) return slots === 1 ? "The slot is busy." : "No slot is free.";
  return `${free} of ${slots} slots are free.`;
}

/**
 * BOS-1896: the empty Quick checks tab lists no checks, so a busy slot is a merge check's (the queue
 * counts merge checks in `running` too). Name it rather than leave "the slot is busy" unexplained.
 */
export function emptyQuickChecksSlotText(free: number, slots: number): string {
  if (free === 0) return slots === 1 ? "A merge check is using the slot." : `Merge checks are using all ${slots} slots.`;
  return freeSlotsText(free, slots);
}

/** The Needs you button for a row, by the kind of card behind it. Null when there is no card to open. */
function needsButton(r: WaitingRow): { text: string; href: string } | null {
  const id = r.card?.id ?? r.decisionId;
  if (!id) return null;
  const href = `#/decisions/${id}`;
  if (r.card?.kind === "sign_off" || (!r.card && r.state === "waiting_for_sign_off")) return { text: "Open the sign-off", href };
  if (!r.card || r.card.kind === "merge") return { text: "Open the stopped check", href };
  return { text: r.card.raisedBy ? `Open ${r.card.raisedBy}'s card` : "Open the CEO's card", href };
}

/**
 * The card that holds this merge (BOS-1078): its question, who raised it and a link straight to it. When the owner
 * has already signed off, it says so, so a different card holding the merge never reads as a second sign-off.
 */
function HeldBy({ row, companyId }: { row: WaitingRow; companyId?: string }) {
  const card = row.card;
  if (!card || card.kind === "merge") return null;
  const link = (
    <a href={`#/decisions/${card.id}`} data-card-link={card.id}>
      {card.kind === "sign_off" ? "Open the sign-off card" : "Open that card"}
    </a>
  );
  if (card.kind === "sign_off")
    return (
      <p className="mq-line" data-held-by="sign_off">
        Needs you: your sign-off on this work. {link}
      </p>
    );
  const who = card.raisedBy ?? "Boss Man";
  return (
    <p className="mq-line" data-held-by="card">
      {row.signedOffAt ? <>You signed this off at {clockText(row.signedOffAt)}. It's held by a different card: </> : <>Held by a card: </>}
      <q>{linked(card.question, companyId)}</q>, raised by {who}. {link}
      {card.staleHint ? (
        <>
          {" "}
          <span className="tag amber" data-stale="true">probably stale</span> {card.staleHint} The CEO has been asked to check it.
        </>
      ) : null}
    </p>
  );
}

function TicketLink({ id, ref, title }: { id: string; ref: string | null; title: string }) {
  return (
    <a href={`#/tickets/${id}`} title={title}>
      {ref && <span className="mono">{ref}</span>} {title}
    </a>
  );
}

function SectionHead({ title, fact }: { title: string; fact: string }) {
  return (
    <div className="mq-sec-head">
      <h2>{title}</h2>
      <span className="muted">{fact}</span>
    </div>
  );
}

export function Running({ rows, slots, paused, serverHost, slotSplit, updateWait, ciWaiting, filtered, total, onClearFilter }: { rows: RunningNow[]; slots: number; paused?: PausedSummary | null; serverHost?: string | null; slotSplit?: Array<{ ranOn: string; slots: number }>; updateWait?: UpdateWait; ciWaiting?: number; filtered?: boolean; total?: number; onClearFilter?: () => void }) {
  const split = slotSplitText(slotSplit, serverHost);
  // BOS-3116: merges waiting on GitHub CI use no slot, so they are named beside the running checks rather than left looking idle.
  const ciPart = ciWaiting ? ` · ${ciWaiting} waiting for GitHub CI` : "";
  const countText = filtered && total !== undefined ? `${shownCountText(rows.length, total)} merge ${total === 1 ? "check" : "checks"} running` : `${rows.length} merge ${rows.length === 1 ? "check" : "checks"} running`;
  return (
    <section>
      <SectionHead title="Running now" fact={paused ? pausedSlotsText(paused) : `${countText}${ciPart} · ${slots} check ${slots === 1 ? "slot" : "slots"} in all${split ? ` (${split})` : ""}, shared with quick checks · flagged when one looks stuck`} />
      {!rows.length ? (
        filtered ? <NothingMatches onClear={onClearFilter ?? (() => {})} /> : <p className="muted">Nothing is checking or merging right now.</p>
      ) : (
        <div className="mq-list">
          {rows.map((r) => (
            <article key={r.ticketId} className={`card mq-item${r.overLimit ? " stuck" : ""}`}>
              <div className="mq-head">
                <TicketLink id={r.ticketId} ref={r.ref} title={r.title} />
                <span className={`tag ${r.overLimit ? "red" : "blue"}`}>{r.overLimit ? (r.stall ? STALL_TAG[r.stall.why] : "looks stuck") : "in progress"}</span>
              </div>
              {r.statusLine ? (
                <StatusLineView line={r.statusLine} />
              ) : (
                <p className="mq-line">
                  Slot {r.slot}: {PHASE[r.phase]} (the {r.what === "merge_check" ? "merge check" : "agent's own check"}). Started {waited(r.minutes)} ago at {new Date(r.startedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} by {r.startedBy}.
                </p>
              )}
              <PlaceLine ranOn={r.ranOn} serverHost={serverHost} mark={updateWait?.checks.find((m) => m.kind === "merge" && m.ticketId === r.ticketId)} update={updateWait?.update} />
              {r.ciBudget && (
                <p className="mq-line" data-ci-budget-wait>
                  {ciBudgetWaitText(r.ciBudget)}
                </p>
              )}
              {r.ci && (
                <>
                  <p className="mq-line" data-ci-wait>
                    {ciWaitText(r.ci)}
                  </p>
                  <CiRestarts ci={r.ci} />
                </>
              )}
              {r.overLimit && <p className="mq-next">Next: Boss Man keeps trying by itself; if it can't finish, it puts a card in your Decisions.</p>}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/** BOS-3944: the one search box at the top of the page. It filters whichever tab is open; the text is kept in the address (?q=). */
function QueueSearch({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="mq-search" style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
      <input
        type="search"
        aria-label="Search the merge queue"
        placeholder="Search: ticket (BOS-3379 or 3379), title or agent"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={{ maxWidth: 360 }}
        data-merge-queue-search="true"
      />
    </div>
  );
}

/** BOS-3944: a line saying what the filter is hiding, with a way to clear it. Nothing when the box is empty. */
function NothingMatches({ onClear }: { onClear: () => void }) {
  return (
    <p className="muted" data-filter-empty="true">
      Nothing here matches your search. <button type="button" className="link" onClick={onClear}>Clear it</button>
    </p>
  );
}

/** The Needs you card (BOS-1207): only items where the owner is the one to act, each with a button to its card. */
function NeedsYou({ rows }: { rows: WaitingRow[] }) {
  if (!rows.length) return null;
  return (
    <section id="mq-needs" tabIndex={-1} className="mq-needs" aria-labelledby="mq-needs-h">
      <h2 id="mq-needs-h">Needs you</h2>
      <ul>
        {rows.map((r) => {
          const b = needsButton(r) ?? { text: "Open ticket", href: `#/tickets/${r.ticketId}` };
          return (
            <li key={r.ticketId} data-needs-row={r.ticketId}>
              <div className="mq-needs-text">
                <TicketLink id={r.ticketId} ref={r.ref} title={r.title} />
                <span className="mq-line">
                  {upFirst(r.label)}. <span className="mq-wait">waiting {waited(r.minutes)}</span>
                </span>
              </div>
              <a className="btn" href={b.href} data-needs-button="true">
                {b.text}
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** BOS-1384: "Move to front" for a merge that is queued for a check slot, is not already next, and is not held by something else. */
function MoveToFront({ companyId, row, onMoved }: { companyId: string; row: WaitingRow; onMoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <span className="mq-front">
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await api(`/api/companies/${companyId}/merge-queue/${row.ticketId}/front`, { method: "POST" });
            onMoved();
          } catch (e) {
            setErr(e instanceof Error ? e.message : "Couldn't move it.");
          } finally {
            setBusy(false);
          }
        }}
      >
        Move to front
      </button>
      {err ? <span role="alert" className="muted"> {err}</span> : null}
    </span>
  );
}

/** The states where a merge attempt is running for the ticket (it holds, or waits for, a seat, a turn, a check or GitHub CI): "Stop this merge" applies. */
const STOPPABLE: WaitingState[] = ["waiting_for_ci", "waiting_for_seat", "waiting_for_turn", "checking"];

/**
 * BOS-3542: gives up a merge attempt that waits too long (most often on GitHub CI), so its place in line is free. The task keeps
 * its approvals and stays in review; the server says what happens next, and the line starts the next merge.
 */
function StopMerge({ row, onStopped }: { row: WaitingRow; onStopped: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <span className="mq-front">
      <button
        type="button"
        className="btn"
        disabled={busy}
        title="Gives up this merge's place in line. The task stays approved; you can start the merge again."
        onClick={async () => {
          setBusy(true);
          setNote(null);
          try {
            const r = await api<{ message?: string }>(`/api/tickets/${row.ticketId}/merge/cancel`, { method: "POST" });
            setNote({ ok: true, text: r.message ?? "Stopping the merge." });
            onStopped();
          } catch (e) {
            setNote({ ok: false, text: e instanceof Error ? e.message : "Couldn't stop it." });
          } finally {
            setBusy(false);
          }
        }}
      >
        Stop this merge
      </button>
      {note ? <span role={note.ok ? "status" : "alert"} className="muted"> {note.text}</span> : null}
    </span>
  );
}

/**
/**
 * BOS-3948: how far along a waiting merge is, for the Merges tab's order. A ticket holding a seat in the line (its landing
 * is under way: waiting for GitHub CI, or for another ticket's landing turn) comes first; then one next in line for a seat
 * or a check; then everything else (held by a card, waiting on another ticket, a failed check to retry, waiting on the host).
 * The owner saw the On GitHub tickets buried at the bottom of 29 rows, below tickets that were only waiting.
 */
export const mergeWaitingTier = (state: WaitingState): number =>
  state === "waiting_for_ci" || state === "waiting_for_turn" || state === "checking"
    ? 0
    : state === "waiting_for_seat" || state === "waiting_for_check_capacity" || state === "waiting_for_slot"
      ? 1
      : 2;

/**
 * BOS-3948: the Merges tab's order, most active first. Within a tier the server's order is kept (Array.prototype.sort is
 * stable), so the waiting tickets stay in their current queue order and rows never jump while nothing has changed.
 */
export function orderMergeWaiting<T extends { state: WaitingState }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => mergeWaitingTier(a.state) - mergeWaitingTier(b.state));
}

/**
 * BOS-3948: the Quick checks tab's order: running checks first, then queued (and held) ones. The server already lists them
 * this way; the sort keeps that rule here too, and a stable sort leaves the queue order inside each group as it was.
 */
export function orderQuickChecks<T extends { state: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => Number(a.state !== "running") - Number(b.state !== "running"));
}

/** The order faces of the waiting list: "Most active first: …" plus, while a search is on, "x of y". */
const WAITING_ORDER_FACT = "Most active first: on GitHub or next in line, then the rest; within each group, urgent then the longest wait";

/**
 * `firstNumber` (BOS-2508): the running rows above are unnumbered, so the first waiting merge is (running shown + 1) and the
 * last number equals the tab's count. `places` (BOS-3944) maps each ticket to its real place in the full line, so a row found
 * by a search keeps its true position rather than being renumbered in the filtered list.
 */
export function Waiting({ rows: given, companyId, onMoved, serverHost, firstNumber = 1, places, filtered, total, onClearFilter }: { rows: WaitingRow[]; companyId?: string; onMoved?: () => void; serverHost?: string | null; firstNumber?: number; places?: Map<string, number>; filtered?: boolean; total?: number; onClearFilter?: () => void }) {
  // BOS-3948: seated and next-in-line merges first; waiting ones keep their queue order below them.
  const rows = orderMergeWaiting(given);
  const firstFailed = rows.findIndex((r) => r.actor !== "owner" && r.state === "check_failed_retrying");
  const firstStuck = rows.findIndex((r) => r.actor !== "owner" && r.state !== "check_failed_retrying" && r.stuck);
  const fact = filtered && total !== undefined ? `${WAITING_ORDER_FACT} · ${shownCountText(rows.length, total)}` : WAITING_ORDER_FACT;
  return (
    <section>
      <SectionHead title="Waiting to merge" fact={fact} />
      {!rows.length ? (
        filtered ? <NothingMatches onClear={onClearFilter ?? (() => {})} /> : <p className="muted">No approved work is waiting to merge.</p>
      ) : (
        <div className="mq-list" data-waiting-list="true">
          {rows.map((r, i) => {
            const s = rowState(r);
            const edge = r.actor === "owner" ? " need" : s.tone === "red" ? " stuck" : "";
            return (
              <article key={r.ticketId} id={i === firstFailed ? "mq-first-failed" : i === firstStuck ? "mq-first-stuck" : undefined} tabIndex={i === firstFailed || i === firstStuck ? -1 : undefined} className={`card mq-item${edge}`} data-stuck={r.stuck ? "true" : undefined} data-state-word={s.word}>
                <div className="mq-head">
                  <span className="mq-title">
                    <span className="mq-pos">{places?.get(r.ticketId) ?? firstNumber + i}</span>
                    <TicketLink id={r.ticketId} ref={r.ref} title={r.title} />
                  </span>
                  <span className="mq-wait">{r.state === "waiting_for_ci" ? `on GitHub ${waited(r.minutes)}` : `waiting ${waited(r.minutes)}`}</span>
                </div>
                <p className="mq-line">
                  <span className={`tag ${s.tone}`}>{s.word}</span>
                  {r.urgent && <span className="tag blue"> urgent</span>}{" "}
                  {r.statusLine ? null : `${upFirst(r.label)}.${r.next ? ` ${r.next}` : ""}`}
                  {r.actor && r.actor !== "system" ? ` (${actingText(r.actor)})` : ""}
                  {r.why ? <span className="tag grey" data-why="true"> next because: {r.why}</span> : null}
                  {companyId && onMoved && ((r.place && r.place > 1 && (r.state === "waiting_for_slot" || r.state === "waiting_for_check_capacity")) || r.state === "waiting_for_seat") ? <> <MoveToFront companyId={companyId} row={r} onMoved={onMoved} /></> : null}
                  {onMoved && STOPPABLE.includes(r.state) ? <> <StopMerge row={r} onStopped={onMoved} /></> : null}
                </p>
                {r.statusLine ? <StatusLineView line={r.statusLine} /> : null}
                {/* BOS-1942: no check is running (it waits only for GitHub CI), so say where the finished check ran. */}
                {r.ranOn && r.state === "waiting_for_ci" ? <p className="mq-line" data-check-ran-on={r.ranOn === SERVER_PLACE ? "server" : "worker"}>{checkDoneOnText(r.ranOn, serverHost)} Waiting for GitHub CI.</p> : null}
                {/* A carried-work hold (BOS-130, BOS-766, BOS-819): name the ticket it waits for, from the typed
                    list, so the row never depends on reading a title out of the hold's sentence. */}
                {r.carried?.length ? (
                  <p className="mq-line" data-carried="true">
                    It needs{" "}
                    {r.carried.map((c, j) => (
                      <span key={c.ticketId ?? `${c.title}-${j}`}>
                        {j > 0 ? (j === r.carried!.length - 1 ? " and " : ", ") : null}
                        {c.ticketId ? (
                          <a href={`#/tickets/${c.ticketId}`} title={c.title}>
                            {c.ref ?? c.title}
                          </a>
                        ) : (
                          c.ref ?? c.title
                        )}
                      </span>
                    ))}{" "}
                    to merge first.
                  </p>
                ) : null}
                <HeldBy row={r} companyId={companyId} />
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

const RECENT_SHOWN = 3;

export function Recent({ rows, filtered, onClearFilter }: { rows: RecentRow[]; filtered?: boolean; onClearFilter?: () => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, RECENT_SHOWN);
  const more = rows.length - shown.length;
  return (
    <section>
      <SectionHead title="Recently finished" fact="" />
      {!rows.length ? (
        filtered ? <NothingMatches onClear={onClearFilter ?? (() => {})} /> : <p className="muted">Nothing has merged or failed recently.</p>
      ) : (
        <div className="mq-list">
          {shown.map((r, i) => (
            <article key={`${r.ticketId}-${i}`} className="card mq-item">
              <div className="mq-head">
                <TicketLink id={r.ticketId} ref={r.ref} title={r.title} />
                <span className={`tag ${r.result === "merged" ? "green" : "red"}`}>{r.result === "merged" ? "merged" : "check failed"}</span>
              </div>
              <p className="mq-line">
                {r.detail} · {ago(r.at)}
              </p>
              {r.stageLine ? <p className="mq-line muted" data-stage-line="">{r.stageLine}</p> : null}
            </article>
          ))}
          {more > 0 && (
            <button type="button" className="btn small" onClick={() => setAll(true)} aria-expanded={false}>
              Show {more} more
            </button>
          )}
        </div>
      )}
    </section>
  );
}

type CheckRow = { id: string; ticketId: string; ref: string | null; title: string; kind: "merge" | "quick" | "full"; requestedBy: string | null; state: "running" | "waiting"; position: number | null; minutes: number; fixesMain: boolean; why?: string | null; heldBy: string | null; heldByMain: boolean; ranOn?: string | null; seatPlace?: number | null; lane?: string | null };
type IdleSlotRow = { machine: string; line: string; expected: boolean };
type FinishedCheck = { id: string; ticketId: string; ref: string | null; title: string; passed: boolean; at: string; stageLine: string | null };
type CheckQueueData = { slots: number; running: number; serverHost?: string | null; rows: CheckRow[]; idleSlots?: IdleSlotRow[]; finished?: FinishedCheck[]; updateWait?: UpdateWait };
const KIND: Record<CheckRow["kind"], string> = { merge: "merge check", quick: "quick check", full: "full check" };

/** The one "main is red" banner (BOS-1207): said once, naming the ticket that fixes main when one is queued. */
function MainRedBanner({ held, rows, heldBehind }: { held: number; rows: CheckRow[]; heldBehind?: HeldSummary | null }) {
  const fix = rows.find((r) => r.fixesMain);
  // The other red (R28): approved tickets held behind a marked fix before any check was queued. Same banner, same fact.
  if (held === 0 && heldBehind) {
    return (
      <div className="mq-red" data-main-red="true">
        <strong>Merges are held.</strong> {heldBehind.held} approved {heldBehind.held === 1 ? "ticket is" : "tickets are"} held until the fix{" "}
        {heldBehind.fixes.map((f, i) => (
          <span key={f.ticketId}>
            {i > 0 ? " and " : ""}
            (<a href={`#/tickets/${f.ticketId}`} title={f.title}>{f.ref ?? f.title}</a>, {f.stateText})
          </span>
        ))}{" "}
        is merged and live. No new merge starts until then; checks that fix main, and merges already running, carry on.
      </div>
    );
  }
  return (
    <div className="mq-red" data-main-red="true">
      <strong>Main is failing its check, so new checks wait.</strong>{" "}
      {held} {held === 1 ? "check is" : "checks are"} held until{" "}
      {fix ? (
        <>
          the fix (<a href={`#/tickets/${fix.ticketId}`} title={fix.title}>{fix.ref ?? fix.title}</a>) merges
        </>
      ) : (
        "main is fixed"
      )}
      . Checks that fix main still run.
    </div>
  );
}

/** BOS-1800: the checks the Quick checks tab lists and counts: everything in the check queue except merge checks (the Merges tab's). */
export const quickChecksOf = (rows: CheckRow[]): CheckRow[] => rows.filter((r) => r.kind !== "merge");

/**
 * BOS-2507: the number on a waiting check = its place in the line shown, so the last one equals the tab count. The server's
 * `position` counts every waiting check, merge checks too (which this tab leaves out), so it cannot be shown as it is.
 * Running checks stay unnumbered; held ones (no position) too.
 * BOS-3944: `all` is the unfiltered list, so a search keeps each row's real place; QueuedChecks keeps places from it.
 */
export const quickCheckPlaces = (rows: CheckRow[]): Map<string, number> => {
  let n = rows.filter((r) => r.state === "running").length;
  const places = new Map<string, number>();
  for (const r of rows) if (r.state === "waiting" && r.position) places.set(r.id, ++n);
  return places;
};

/**
 * The "Quick checks" tab (BOS-1174, BOS-1800): every non-merge check running or waiting in the server's check queue. Read-only.
 * `allRows` (BOS-3944) is the unfiltered list the places are numbered from, so a searched row keeps its true place.
 */
export function QueuedChecks({ data, allRows, heldBehind, paused, filtered, total, onClearFilter }: { data: CheckQueueData; allRows?: CheckRow[]; heldBehind?: HeldSummary | null; paused?: PausedSummary | null; filtered?: boolean; total?: number; onClearFilter?: () => void }) {
  const held = data.rows.filter((r) => r.heldByMain).length;
  const free = Math.max(0, data.slots - data.running);
  // BOS-3948: running checks above queued ones (the server already orders them so; this keeps the rule in one place too).
  const rows = orderQuickChecks(quickChecksOf(data.rows));
  const places = quickCheckPlaces(quickChecksOf(allRows ?? data.rows));
  const filteredPart = filtered && total !== undefined && total !== rows.length ? ` · showing ${rows.length} of ${total}` : "";
  return (
    <section>
      <SectionHead title="Quick checks" fact={`${data.running} of ${data.slots} check ${data.slots === 1 ? "slot" : "slots"} busy, shared with merge checks · running first, then in line order (background work goes after ordinary work)${filteredPart}`} />
      {(held > 0 || heldBehind) && <MainRedBanner held={held} rows={data.rows} heldBehind={heldBehind} />}
      {paused && (
        <p className="mq-held-fix" role="status" data-merge-paused="true"><strong>{pausedText(paused)}</strong> {pausedWaitText(paused)}</p>
      )}
      {(data.idleSlots ?? []).map((s) => (
        <p key={s.line} className="muted" style={{ fontSize: 14 }} data-idle-slot={s.expected ? "expected" : "alarm"}>
          {s.expected ? "" : <strong>Idle check capacity. </strong>}
          {upFirst(s.line)}
        </p>
      ))}
      {!rows.length ? (
        filtered && total ? (
          <NothingMatches onClear={onClearFilter ?? (() => {})} />
        ) : (
          <div className="card mq-empty" data-checks-empty="true">
            <strong>No quick checks queued.</strong> When an agent asks for a quick check, it shows here until it finishes. Merge checks are on the Merges tab.{" "}
            {emptyQuickChecksSlotText(free, data.slots)}
          </div>
        )
      ) : (
        <div className="mq-list" data-checks-list="true">
          {rows.map((r) => (
            <article key={r.id} className="card mq-item" data-check-state={r.state}>
              <div className="mq-head">
                <span className="mq-title">
                  {places.has(r.id) ? <span className="mq-pos">{places.get(r.id)}</span> : null}
                  <TicketLink id={r.ticketId} ref={r.ref} title={r.title} />
                </span>
                <span className="mq-wait">for {waited(r.minutes)}</span>
              </div>
              <p className="mq-line">
                <span className={`tag ${r.state === "running" ? "blue" : r.heldByMain ? "amber" : "grey"}`}>{r.state === "running" ? "Running" : r.heldByMain ? "Held" : "Waiting"}</span>
                {r.fixesMain && <span className="tag green"> fixes main</span>}
                {r.why && !r.fixesMain ? <span className="tag grey"> {r.why}</span> : null}{" "}
                {upFirst(KIND[r.kind])}
                {r.requestedBy ? `, requested by ${r.requestedBy}` : ""}.
                {/* BOS-1435, BOS-1942: where a running check runs, in the same words as the Merges tab; BOS-2861: and whether a draining update waits for it. */}
                {r.state === "running" ? <PlaceLine as="span" ranOn={r.ranOn} serverHost={data.serverHost} mark={data.updateWait?.checks.find((m) => m.jobId === r.id)} update={data.updateWait?.update} /> : null}
                {/* BOS-1602: why a waiting check waits, e.g. "waiting for a merge slot: 2 of 2 busy". */}
                {r.state === "waiting" && r.heldBy ? <span className="muted" data-check-wait-why=""> {upFirst(r.heldBy)}{r.seatPlace ? ` (${r.seatPlace === 1 ? "next in line" : `${r.seatPlace - 1} ahead in line`})` : ""}.</span> : null}
                {/* BOS-1803: a background-work wait says so, and for how long newer ordinary work still goes first. */}
                {r.lane ? <span className="muted" data-check-lane=""> {upFirst(r.lane)}.</span> : null}
              </p>
            </article>
          ))}
        </div>
      )}
      {/* BOS-1938: the last finished quick and full checks, each with its stage line when step times were kept. */}
      {data.finished?.length ? (
        <>
          <SectionHead title="Recently finished" fact="" />
          <div className="mq-list" data-checks-finished="true">
            {data.finished.map((f) => (
              <article key={f.id} className="card mq-item">
                <div className="mq-head">
                  <TicketLink id={f.ticketId} ref={f.ref} title={f.title} />
                  <span className={`tag ${f.passed ? "green" : "red"}`}>{f.passed ? "passed" : "failed"}</span>
                </div>
                <p className="mq-line">{ago(f.at)}</p>
                {f.stageLine ? <p className="mq-line muted" data-stage-line="">{f.stageLine}</p> : null}
              </article>
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}

type Tab = "merges" | "checks";
const TABS: Tab[] = ["merges", "checks"];

export function MergeQueue({ companies, companyId }: { companies: Company[]; companyId: string | undefined }) {
  const company = companies.find((c) => c.id === companyId);
  // The chosen tab lives in the address (#/merge-queue/<company>/checks), so a reload or a link keeps it.
  const [route, go] = useRoute();
  const tab: Tab = route[0] === "merge-queue" && route[2] === "checks" ? "checks" : "merges";
  // BOS-3944: the search box's text, kept in the page link (?q=) without adding history entries, as Merge history does.
  const [search, setSearchState] = useState(() => hashQuery().get("q") ?? "");
  const setSearch = (q: string) => {
    setSearchState(q);
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    const base = window.location.hash.split("?")[0] || "#/merge-queue";
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${base}${p.size ? `?${p}` : ""}`);
  };
  const words = filterWords(search);
  const mq = usePoll((signal) => (companyId ? api<MergeQueueData>(`/api/companies/${companyId}/merge-queue`, { signal }) : Promise.resolve(null)), 10_000, `merge-queue-${companyId}`);
  const cqPoll = usePoll((signal) => (companyId ? api<CheckQueueData>(`/api/companies/${companyId}/check-queue`, { signal }) : Promise.resolve(null)), 10_000, `check-queue-${companyId}`);
  if (!companyId) return <p className="muted">Pick a company to see its merge queue.</p>;
  const data = mq.data;
  const cq = cqPoll.data && Array.isArray(cqPoll.data.rows) ? cqPoll.data : null;
  const needsYou = data ? data.waiting.filter((r) => r.actor === "owner") : [];
  const failed = data ? data.waiting.filter((r) => r.actor !== "owner" && r.state === "check_failed_retrying").length : 0;
  const stuck = data ? data.waiting.filter((r) => r.actor !== "owner" && r.state !== "check_failed_retrying" && r.stuck).length : 0;
  const heldChecks = cq ? cq.rows.filter((r) => r.heldByMain).length : 0;
  const heldBehind = heldSummary(data);
  const pausedLine = pausedSummary(data);
  // BOS-3477: the same words as the banner: what the time covers, what it doesn't, or "no reliable estimate yet".
  const estimateLine = data ? lineEstimateText({ waiting: data.waitingCount, inQueue: inLineOf(data), covered: data.clearTickets?.length, etaAt: data.estimateUnreliable ? null : data.clearAt, unreliable: data.estimateUnreliable ?? null }, clockText) : null;
  const base = `#/merge-queue/${companyId}`;
  const filtering = words.length > 0;
  const clearFilter = () => setSearch("");
  // BOS-3944: the rows each tab shows, filtered by the search box. The tab counts stay the unfiltered totals (BOS-1800);
  // each section says "x of y" while a filter is on.
  const match = (ref: string | null, title: string, agent: string | null | undefined) => !filtering || matchesFilter(words, searchableText(ref, title, agent));
  const runningRows = data ? data.running.filter((r) => match(r.ref, r.title, r.startedBy)) : [];
  // BOS-3948: most active first, worked out once on the full list so the rows shown and their place numbers agree.
  const orderedWaiting = data ? orderMergeWaiting(data.waiting) : [];
  const waitingRows = orderedWaiting.filter((r) => match(r.ref, r.title, null));
  const recentRows = data ? data.recent.filter((r) => match(r.ref, r.title, null)) : [];
  const checkRows = cq ? orderQuickChecks(quickChecksOf(cq.rows)) : [];
  // BOS-3944: each waiting merge's real place in the full line, from the unfiltered rows, so a searched row keeps its number.
  const waitingPlaces = new Map<string, number>();
  orderedWaiting.forEach((r, i) => waitingPlaces.set(r.ticketId, data!.running.length + 1 + i));
  const checkMatch = (r: CheckRow) => !filtering || matchesFilter(words, searchableText(r.ref, r.title, r.requestedBy));
  const cqFiltered: CheckQueueData | null = cq
    ? { ...cq, rows: cq.rows.filter((r) => r.kind === "merge" || checkMatch(r)), finished: cq.finished?.filter((f) => !filtering || matchesFilter(words, searchableText(f.ref, f.title, null))) }
    : null;

  const pick = (t: Tab) => go((t === "checks" ? `merge-queue/${companyId}/checks` : `merge-queue/${companyId}`) + (search ? `?q=${encodeURIComponent(search)}` : ""));
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = TABS[(TABS.indexOf(tab) + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length]!;
    pick(next);
    document.getElementById(`mq-tab-${next}`)?.focus();
  };
  // A pill on the open tab moves focus to its target; one aimed at the other tab just follows its link.
  const jump = (id: string, onTab: Tab) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (onTab !== tab) return;
    const el = document.getElementById(id);
    if (!el) return;
    e.preventDefault();
    el.focus();
    el.scrollIntoView?.({ block: "start" });
  };
  const pills = [
    // R43 (BOS-1716): each pill's count is one figure under its one label from the shared list; none says "need you"
    // (the Decisions figure) or "stuck" (the badge's line-stuck flag).
    needsYou.length > 0 && { key: "needs", tone: "amber", text: figureText("mergeQueue.forYou", needsYou.length), href: tab === "merges" ? undefined : base, onClick: jump("mq-needs", "merges") },
    heldChecks > 0 && { key: "red", tone: "red", text: `Main is red: ${figureText("checkQueue.onHold", heldChecks)}`, href: `${base}/checks`, onClick: undefined },
    // R28: the other "main is red": approved tickets held behind a marked fix, before any check was queued. One pill per red.
    heldBehind && heldChecks === 0 && { key: "red-fix", tone: "amber", text: `Merges are held: ${figureText("mergeQueue.heldBehindFix", heldBehind.held)} ${heldBehind.fixes.map((f) => f.ref ?? f.title).join(" and ")}`, href: tab === "merges" ? undefined : base, onClick: jump("mq-held-fix", "merges") },
    failed > 0 && { key: "failed", tone: "red", text: figureText("mergeQueue.checkFailed", failed), href: tab === "merges" ? undefined : base, onClick: jump("mq-first-failed", "merges") },
    stuck > 0 && { key: "stuck", tone: "red", text: figureText("mergeQueue.overAnHour", stuck), href: tab === "merges" ? undefined : base, onClick: jump("mq-first-stuck", "merges") },
  ].filter(Boolean) as { key: string; tone: string; text: string; href: string | undefined; onClick: ((e: MouseEvent<HTMLAnchorElement>) => void) | undefined }[];

  // BOS-3944: the tab badge is one figure (BOS-1716); while a search is on it reads "x of y" so the badge and the rows agree
  // (BOS-1800). The aria-label/title keep the figure's own words, written out.
  const tabButton = (t: Tab, label: string, count: number | null, figure: OwnerFigureName, warn: boolean, shown?: number) => (
    <button key={t} type="button" role="tab" id={`mq-tab-${t}`} aria-selected={tab === t} aria-controls={`mq-panel-${t}`} tabIndex={tab === t ? 0 : -1} onClick={() => pick(t)} onKeyDown={onKey}>
      {label}
      {count !== null && <span className={`tab-count${warn ? " warn" : ""}`} aria-label={figureText(figure, count)} title={figureText(figure, count)}>{filtering && shown !== undefined ? shownOfTotalText(shown, count) : count}</span>}
    </button>
  );

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Merge queue</h1>
          {company && <p className="sub">{company.name}: approved work on its way to merge. <a href="#/merge-history">Merge history</a></p>}
        </div>
        <QueueSearch value={search} onChange={setSearch} />
      </header>
      {data &&
        (pills.length ? (
          <ul className="mq-status" aria-label="What needs attention">
            {pills.map((p) => (
              <li key={p.key}>
                <a className={`mq-pill ${p.tone}`} href={p.href ?? base} onClick={p.onClick}>
                  {p.text}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted mq-calm">Nothing needs you. Everything here is moving by itself.</p>
        ))}
      <div className="tabs" role="tablist" aria-label="Merge queue views">
        {tabButton("merges", "Merges", data ? inLineOf(data) : null, "mergeQueue.inLine", needsYou.length > 0, data ? runningRows.length + waitingRows.length : undefined)}
        {tabButton("checks", "Quick checks", cq ? quickChecksOf(cq.rows).length : null, "checkQueue.queued", heldChecks > 0, cq ? cqFiltered!.rows.filter((r) => r.kind !== "merge").length : undefined)}
      </div>
      {tab === "checks" ? (
        <div role="tabpanel" id="mq-panel-checks" aria-labelledby="mq-tab-checks">
          {cqPoll.error && !cqPoll.data ? <p className="banner" role="alert">Couldn't load the quick checks. It will try again shortly.</p> : cqFiltered ? <QueuedChecks data={cqFiltered} allRows={checkRows} heldBehind={heldBehind} paused={pausedLine} filtered={filtering} total={checkRows.length} onClearFilter={clearFilter} /> : <Loader label="Loading the quick checks" />}
        </div>
      ) : (
        <div role="tabpanel" id="mq-panel-merges" aria-labelledby="mq-tab-merges">
          {mq.error ? <p className="banner" role="alert">Couldn't load the merge queue. It will try again shortly.</p> : null}
          {!data && !mq.error ? (
            <Loader label="Loading the merge queue" />
          ) : data ? (
            <>
              <CrowdedBlockers rows={data.crowdedBlockers ?? []} />
              {heldBehind && (
                <div id="mq-held-fix" tabIndex={-1}>
                  <HeldBehindFixLine held={heldBehind} />
                </div>
              )}
              <NeedsYou rows={needsYou} />
              {estimateLine && !pausedLine ? (
                <p className="muted" data-clear-at={data.estimateUnreliable ? undefined : (data.clearAt ?? undefined)} data-estimate-unreliable={data.estimateUnreliable ? "true" : undefined}>{estimateLine}</p>
              ) : null}
              {pausedLine && (
                <p className="mq-held-fix" role="status" data-merge-paused="true"><strong>{pausedText(pausedLine)}</strong> {pausedWaitText(pausedLine)}</p>
              )}
              <ReleaseWindowLines windows={data.releaseWindows ?? []} />
              {(data.landingTurns ?? []).map((t) => (
                <p key={t.projectId} className="mq-held-fix" role="status" data-landing-turn="true">{landingTurnText(t)}</p>
              ))}
              <Running rows={runningRows} slots={data.slots} paused={pausedLine} serverHost={data.serverHost} slotSplit={data.slotSplit} updateWait={data.updateWait} ciWaiting={data.waiting.filter((w) => w.state === "waiting_for_ci").length} filtered={filtering} total={data.running.length} onClearFilter={clearFilter} />
              <Waiting serverHost={data.serverHost} firstNumber={data.running.length + 1} places={waitingPlaces} rows={waitingRows} companyId={companyId} onMoved={() => { mq.reload(); cqPoll.reload(); }} filtered={filtering} total={data.waiting.length} onClearFilter={clearFilter} />
              <Recent rows={recentRows} filtered={filtering} onClearFilter={clearFilter} />
            </>
          ) : null}
        </div>
      )}
    </>
  );
}
