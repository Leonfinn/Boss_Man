import type { WaitLine } from "../ticket-wait-line";

/** BOS-3077: what the ticket waits for, in the Board card's words, right under the page heading (above the fold on a phone too). */
export function TicketWaitLine({ wait }: { wait: WaitLine }) {
  return (
    <div className={`card ticket-wait-line ${wait.kind}`} role="status" data-testid="ticket-wait-line" style={{ marginBottom: 16 }}>
      <strong>
        {wait.text}
        {wait.link && (
          <>
            <a href={wait.link.href}>{wait.link.label}</a>
            {wait.link.after}
          </>
        )}
      </strong>{" "}
      <span className="muted">{wait.ownerAction}</span>
      {/* BOS-3157: with a card open on the ticket, the line names the question and links to it, as the Board card does. */}
      {wait.cardLink && (
        <>
          {" "}
          <a href={wait.cardLink} data-testid="ticket-wait-line-card-link">
            Open the card
          </a>
        </>
      )}
    </div>
  );
}
