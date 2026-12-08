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

/** How a link reads in one line: "BOS-12 Build the card (in review, with X)". */
export function linkWords(l: WaitChainLink): string {
  const state = STATE_WORDS[l.state] ?? l.state.replace(/_/g, " ");
  const who = l.assignee ? `, with ${l.assignee}` : "";
  return `${refOf(l)} ${l.title} (${state}${who})`;
}

/** BOS-3715: what an approval did when the work is still held: "approved; merges after BOS-n, which is in review with X". */
export function approvalResultWords(last: WaitChainLink): string {
  const state = STATE_WORDS[last.state] ?? last.state.replace(/_/g, " ");
  const who = last.assignee ? ` with ${last.assignee}` : ", with nobody assigned";
  return `approved; merges after ${refOf(last)}, which is ${state}${who}`;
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
  const deeper = links.some((l) => l.depth > 1);
  if (!deeper && !approved) return null;
  return (
    <div className="card" role="status" data-ticket-wait-chain="true" style={{ marginBottom: 16 }}>
      {approved && (
        <p style={{ margin: "0 0 8px" }}>
          <strong>This approval did not put the work live.</strong> It is {approvalResultWords(open[open.length - 1]!)}.
        </p>
      )}
      <p style={{ margin: "0 0 6px" }}>
        <strong>What it is waiting on, to the end:</strong>
      </p>
      <ol style={{ margin: 0, paddingLeft: 20 }}>
        {links.map((l, i) => (
          <li key={`${l.kind}:${l.id}:${i}`} style={{ marginBottom: 2 }}>
            <a href={l.link}>{linkWords(l)}</a>
            {!l.open && <span className="muted"> — done, so the list stops here</span>}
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
