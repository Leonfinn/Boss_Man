import type { TicketDetail, WaitChainLink } from "../api";

const STATE_WORDS: Record<string, string> = {
  backlog: "in Backlog",
  ready: "Ready to start",
  in_progress: "in progress",
  blocked: "Blocked",
  watching: "Watching",
  review: "in review",
  done: "Done",
};

/** A link's reference in plain words: "BOS-12", or a generic name for a card or another company's work. */
const refOf = (l: WaitChainLink) => (l.kind === "ticket" ? (l.ref ?? "a task") : l.kind === "engagement" ? "another company's work" : "your decision");

/** A link's state in words; a finished ticket whose state still says review is "merged" (its merge landed). */
function stateWord(l: WaitChainLink): string {
  if (!l.open && l.kind === "ticket" && l.state !== "done") return "merged";
  return STATE_WORDS[l.state] ?? l.state.replace(/_/g, " ");
}

/** How a link reads in one line: "BOS-12 Build the card (in review, with X)". */
export function linkWords(l: WaitChainLink): string {
  if (l.kind === "decision") return `${refOf(l)} ${l.title} (${l.rechecking ? "being re-checked" : stateWord(l)})`;
  const state = stateWord(l);
  const who = l.assignee ? `, with ${l.assignee}` : "";
  return `${refOf(l)} ${l.title} (${state}${who})`;
}

function stateAndWho(l: WaitChainLink): string {
  const state = stateWord(l);
  if (l.kind === "decision") return l.rechecking ? "being re-checked" : state;
  const who = l.assignee ? ` with ${l.assignee}` : ", with nobody assigned";
  return `${state}${who}`;
}

/**
 * BOS-3715: what an approval did when the work is still held: "approved; merges after BOS-n, which is in review with X".
 * It names the direct blocker(s) first, then says where the list ends when the wait runs deeper than that.
 */
export function approvalResultWords(links: WaitChainLink[]): string {
  const open = links.filter((l) => l.open);
  const direct = open.filter((l) => l.depth === 1);
  const named = direct.length ? direct : open.slice(0, 1);
  if (!named.length) return "approved; there is nothing left to wait on";
  const directWords =
    named.length === 1
      ? `merges after ${refOf(named[0]!)}, which is ${stateAndWho(named[0]!)}`
      : `merges after ${named.map((l) => `${refOf(l)}, which is ${stateAndWho(l)}`).join(" and ")}`;
  const deepest = Math.max(...open.map((l) => l.depth));
  if (deepest > 1) {
    const ends = open.filter((l) => l.depth === deepest);
    return `approved; ${directWords}; the list ends at ${ends.map((l) => `${refOf(l)} (${stateAndWho(l)})`).join(" and ")}`;
  }
  return `approved; ${directWords}`;
}

/**
 * BOS-3715: a ticket that is "Passed, held" or Blocked shows its whole wait chain to the end, each link with its
 * state and who is on it, so the owner can see why an approval did not land the work. Only shown when there is more
 * than the direct blocker (the wait line above already names that one), or after approval on a held ticket.
 */
export function TicketWaitChain({ t, chain, approved }: { t: TicketDetail; chain: { links: WaitChainLink[]; chainEnds: boolean } | undefined; approved: boolean }) {
  const links = chain?.links ?? [];
  const open = links.filter((l) => l.open);
  if (!open.length) return null;
  const deeper = open.some((l) => l.depth > 1);
  if (!deeper && !approved) return null;
  return (
    <div className="card" role="status" data-ticket-wait-chain="true" style={{ marginBottom: 16 }}>
      {approved && (
        <p style={{ margin: "0 0 8px" }}>
          <strong>This approval did not put the work live.</strong> It is {approvalResultWords(links)}.
        </p>
      )}
      <p style={{ margin: "0 0 6px" }}>
        <strong>What it is waiting on, to the end:</strong>
      </p>
      <ol style={{ margin: 0, paddingLeft: 20 }}>
        {links.map((l, i) => (
          <li key={`${l.kind}:${l.id}:${i}`} style={{ marginBottom: 2 }}>
            <a href={l.link}>{linkWords(l)}</a>
            {l.rechecking ? <span className="muted"> — being re-checked, so the list stops here</span> : !l.open ? <span className="muted"> — {l.kind === "ticket" && l.state !== "done" ? "merged" : "done"}, so the list stops here</span> : null}
          </li>
        ))}
      </ol>
      {chain && !chain.chainEnds && (
        <p className="muted" style={{ margin: "6px 0 0" }}>
          The list runs deeper still; see the <a href={`#/plan/${t.companyId}`}>Plan</a> for the whole picture.
        </p>
      )}
    </div>
  );
}
