// The "Where work stands" strip (BOS-1909, from the BOS-1905 mock-ups): how many tickets are being worked, then a lighter
// dashed group for the kinds that move by themselves and count toward no limit. An item at 0 is hidden; with all of them
// at 0 only "N in progress" shows. Each item links to its lane. BOS-2934: "waiting for go-live" is apart from
// "watching", so a held update reads as a held update and not as watches piling up.
import type { MouseEvent } from "react";
import { GO_LIVE_EXPLAINED, WATCHING_EXPLAINED, WATCH_WORDS } from "@boss-man/shared";

/** BOS-2934: waitingGoLive (merged, waiting for the update) is counted apart from watching (live, check running); missing from an older server. */
export type WorkStandsCounts = { inProgress: number; nextUp: number; beingChecked: number; waitingGoLive?: number; watching: number; /** BOS-3106: really blocked (not merged work, not a recurring job parked until its date); hidden at 0 and missing from older callers. */ blocked?: number; /** BOS-3106: recurring jobs parked until a date. */ parkedUntil?: number };

/** The id of each lane's heading on the Board (`lane-<column id>`, or its own name for the review and blocked sub-lanes). */
export type WorkStandsTargets = { inProgress?: string; nextUp?: string; beingChecked?: string; waitingGoLive?: string; watching?: string; blocked?: string; parkedUntil?: string };

/**
 * Moves the view to a lane and puts keyboard focus on its heading. Plain `#lane-x` links would collide with the hash router.
 * On a phone the board scrolls sideways, so `inline: "center"` brings the lane into view without scrolling the page. If the
 * lane is already in view ("nearest") the page does not move at all, so the tap looks like nothing happened (BOS-3164):
 * only jump when the heading is more than a little below the top, and then put it at the top with its first card showing.
 */
export function goToLane(id: string) {
  // Some lanes are given by a heading inside them (the "Merged" lane's is "lane-live-check"), so find the lane too: it is
  // what scrolls, and the heading focuses. Its scroll-margin-top keeps the heading below the lane's top edge.
  const head = document.getElementById(id);
  const lane = head?.closest<HTMLElement>("section.lane") ?? null;
  if (!head) return;
  if (head.getBoundingClientRect().top > 48) (lane ?? head).scrollIntoView({ behavior: "smooth", block: "start", inline: "center" });
  else (lane ?? head).scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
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

export function WorkStands({ counts, targets, hrefFor, stuck = 0, stuckTicketId, onShowStuck, working }: { /** BOS-2879: agents with a live run now (the figure of "N agents running now"); leads the strip so "in progress" is not read as agents. Omitted: no pill. */ working?: number; /** BOS-2351: on the Board, clicking "looks stuck" calls this to show only the stuck cards, instead of moving to the first. */ onShowStuck?: () => void; counts: WorkStandsCounts; targets?: WorkStandsTargets; /** Off the Board: where each item goes instead (the Board page). */ hrefFor?: string; /** BOS-1910: tickets the watchdog has handed to the Scrum Master; hidden at 0. */ stuck?: number; /** The first of them, which the item links to. */ stuckTicketId?: string }) {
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
      {working != null && (
        <a className="standing-item working" href="#/agents" data-testid="standing-working">
          <span aria-hidden="true" className="standing-icon">●</span>
          <b>{working}</b> {working === 1 ? "agent" : "agents"} working now
        </a>
      )}
      {link("inProgress", working != null ? (counts.inProgress === 1 ? "task in progress" : "tasks in progress") : "in progress", working != null ? "" : "●")}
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
