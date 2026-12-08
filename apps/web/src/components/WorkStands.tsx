// The "Where work stands" strip (BOS-1909, from the BOS-1905 mock-ups): how many tickets are being worked, then a lighter
// dashed group for the kinds that move by themselves and count toward no limit. An item at 0 is hidden; with all of them
// at 0 only "N in progress" shows. Each item links to its lane. BOS-2934: "waiting for go-live" is apart from
// "watching", so a held update reads as a held update and not as watches piling up.
import { useState, type MouseEvent } from "react";
import { GO_LIVE_EXPLAINED, WATCHING_EXPLAINED, WATCH_WORDS } from "@boss-man/shared";

/** BOS-2934: waitingGoLive (merged, waiting for the update) is counted apart from watching (live, check running); missing from an older server. */
export type WorkStandsCounts = { inProgress: number; nextUp: number; beingChecked: number; waitingGoLive?: number; watching: number; /** BOS-3106: really blocked (not merged work, not a recurring job parked until its date); hidden at 0 and missing from older callers. */ blocked?: number; /** BOS-3106: recurring jobs parked until a date. */ parkedUntil?: number };

/** The id of each lane's heading on the Board (`lane-<column id>`, or its own name for the review and blocked sub-lanes). */
export type WorkStandsTargets = { inProgress?: string; nextUp?: string; beingChecked?: string; waitingGoLive?: string; watching?: string; blocked?: string; parkedUntil?: string };

/**
 * Moves the view to a lane and puts keyboard focus on its heading. Plain `#lane-x` links would collide with the hash router.
 * BOS-3164: the tap centres the lane's column sideways and puts its heading at the top of the screen with the first card
 * showing; before, "block: nearest" left a lane below the fold scrolled only to the screen's last line, so it looked as
 * though nothing had happened.
 */
export function goToLane(id: string) {
  // Some lanes are given by a heading inside them (the "Merged" lane's is "lane-live-check"), so find the heading's lane
  // too. The heading is what focuses; its scroll-margin-top (12px) is where the page step below lands it.
  const head = document.getElementById(id);
  const lane = head?.closest<HTMLElement>("section.lane") ?? null;
  if (!head) return;
  // Bring the lane's column into view sideways (the Board scrolls horizontally on every width): the nearest ancestor
  // whose content is wider than its box and that scrolls, which is the board's sideways scroller (the lane's own parent
  // is the board grid, which overflows but does not scroll).
  const scrolls = (el: HTMLElement) => /auto|scroll/.test(getComputedStyle(el).overflowX);
  let scroller: HTMLElement | null = lane?.parentElement ?? null;
  while (scroller && !(scrolls(scroller) && scroller.scrollWidth > scroller.clientWidth + 1)) scroller = scroller.parentElement;
  const box = lane?.getBoundingClientRect();
  if (scroller && box) scroller.scrollLeft = scroller.scrollLeft + box.left - (scroller.clientWidth - box.width) / 2;
  // Put the heading at the top, so its first card shows (BOS-3164). Before, "nearest" left a lane below the fold scrolled
  // only to the screen's last line, and the tap looked like nothing happened. The board re-renders after a sideways move
  // (its "more columns to the right" note disappears), which lifts the lanes; so re-read the heading's document place on
  // the next frame, once that has settled, and scroll the page to it (less its 12px scroll margin). An already-at-top
  // heading (a second tap) is left where it is.
  const toTop = () => {
    const top = head.getBoundingClientRect().top;
    if (top < 0 || top > 48) window.scrollBy({ top: top - 12, behavior: "smooth" });
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(toTop)); else toTop();
  head.focus({ preventScroll: true });
}

type Item = { key: keyof WorkStandsCounts; icon: string; words: string; /** Its meaning, from the owner terms list. */ title?: string };
const QUIET: Item[] = [
  { key: "nextUp", icon: "→", words: "next up" },
  { key: "beingChecked", icon: "⧗", words: "being checked" },
  { key: "waitingGoLive", icon: "⏸", words: WATCH_WORDS.goLive, title: GO_LIVE_EXPLAINED },
  // BOS-2965: "watching" alone, the same words and number as the lane's "N watching" (the lane heading "Merged" is the total).
  { key: "watching", icon: "👁", words: WATCH_WORDS.watching, title: WATCHING_EXPLAINED },
  { key: "parkedUntil", icon: "🗓", words: "parked until a date", title: "Repeating jobs waiting for their date. Nothing is stuck." },
];

/** Moves the view to a card (BOS-1910) and puts keyboard focus on its title link. */
export function goToCard(ticketId: string) {
  const el = document.querySelector<HTMLElement>(`[data-ticket-id="${ticketId}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  el.querySelector<HTMLElement>("a")?.focus({ preventScroll: true });
}

export function WorkStands({ counts, targets, hrefFor, stuck = 0, stuckTicketId, onShowStuck, working, idle, startOpen = false }: { /** Opens the idle list at first (a static render in a test cannot click). */ startOpen?: boolean; /** BOS-3527: the Board's In progress tickets with no run now, each with why; replaces the green "in progress" pill and opens as a list. */ idle?: Array<{ id: string; ref: string | null; title: string; reason: string }>; /** BOS-2879: agents with a live run now (the figure of "N agents running now"); leads the strip so "in progress" is not read as agents. BOS-3527, DR-089: required, the server's one figure, so the strip never pulses green without it. */ working: number; /** BOS-2351: on the Board, clicking "looks stuck" calls this to show only the stuck cards, instead of moving to the first. */ onShowStuck?: () => void; counts: WorkStandsCounts; targets?: WorkStandsTargets; /** Off the Board: where each item goes instead (the Board page). */ hrefFor?: string; /** BOS-1910: tickets the watchdog has handed to the Scrum Master; hidden at 0. */ stuck?: number; /** The first of them, which the item links to. */ stuckTicketId?: string }) {
  const [idleOpen, setIdleOpen] = useState(startOpen);
  const quiet = QUIET.filter((i) => (counts[i.key] ?? 0) > 0);
  const link = (i: Item | "inProgress", text: string, icon: string) => {
    const key = i === "inProgress" ? "inProgress" : i.key;
    const target = targets?.[key];
    const onClick = target ? (e: MouseEvent) => { e.preventDefault(); goToLane(target); } : undefined;
    return (
      <a key={key} className={`standing-item ${key}`} title={i === "inProgress" ? undefined : i.title} href={hrefFor ?? `#lane-${target ?? key}`} onClick={onClick} data-testid={`standing-${key}`}>
        {icon && <span aria-hidden="true" className="standing-icon">{icon}</span>}
        <b>{counts[key]}</b> {text}
      </a>
    );
  };
  return (
    <div className="standing" role="group" aria-label="Where work stands" data-testid="work-stands">
      {/* BOS-3527: green and pulsing only while a run is going; at 0 the pill is plain. */}
      {/* With nobody running and tickets listed below, the plain "nobody on them now" button says it all, so no second pill (one row on a phone). */}
      {!(working === 0 && idle && idle.length > 0) && <a className={`standing-item working${working > 0 ? "" : " idle"}`} href={idle ? undefined : "#/agents"} data-testid="standing-working">
        <span aria-hidden="true" className="standing-icon">{working > 0 ? "●" : "○"}</span>
        {working > 0 ? <><b>{working}</b> {idle ? "being worked on now" : working === 1 ? "agent working now" : "agents working now"}</> : "Nobody working now"}
      </a>}
      {idle ? (
        idle.length > 0 && (
          <div className="standing-idle" data-testid="standing-idle">
            <button type="button" className="standing-item inProgress plain" aria-expanded={idleOpen} onClick={() => setIdleOpen(!idleOpen)} data-testid="standing-inProgress">
              <b>{idle.length}</b> {working ? "more " : ""}in progress, nobody on {idle.length === 1 ? "it" : "them"} now
            </button>
            {idleOpen && (
              <ul className="standing-idle-list" data-testid="standing-idle-list">
                {idle.map((i) => (
                  <li key={i.id}><a href={`#/tickets/${i.id}`}>{i.ref ? `${i.ref} · ` : ""}{i.title}</a>: {i.reason}</li>
                ))}
              </ul>
            )}
          </div>
        )
      ) : (
        link("inProgress", counts.inProgress === 1 ? "task in progress" : "tasks in progress", "")
      )}
      {stuck > 0 && (
        <a className="standing-item stuck" href={hrefFor ?? "#"} onClick={hrefFor ? undefined : onShowStuck ? (e) => { e.preventDefault(); onShowStuck(); } : stuckTicketId ? (e) => { e.preventDefault(); goToCard(stuckTicketId); } : undefined} data-testid="standing-stuck">
          <span aria-hidden="true" className="standing-icon">⚠</span>
          <b>{stuck}</b> looks stuck
        </a>
      )}
      {(counts.blocked ?? 0) > 0 && (
        <a className="standing-item blocked" href={hrefFor ?? `#lane-${targets?.blocked ?? "blocked"}`} onClick={targets?.blocked ? (e) => { e.preventDefault(); goToLane(targets.blocked!); } : undefined} data-testid="standing-blocked">
          <span aria-hidden="true" className="standing-icon">⛔</span>
          <b>{counts.blocked}</b> blocked
        </a>
      )}
      {quiet.length > 0 && (
        <div className="standing-quiet" role="group" aria-label="Moving by itself, nothing to do">
          <span className="standing-quiet-title">Moving by itself, nothing to do:</span>
          {quiet.map((i) => link(i, i.words, i.icon))}
        </div>
      )}
    </div>
  );
}
