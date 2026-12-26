import { api, type TicketLinks } from "../api";
import { usePoll } from "../hooks";
import { MessageText } from "./MessageText";

/**
 * The open decision cards a ticket waits on (BOS-1159), at the top of the ticket page with an answer
 * button each. The Board says a ticket "waits on your decision"; before this the page only listed the
 * card inside a folded dependencies section, so the owner found no pending card on the ticket.
 * Shares its read with the dependencies section, so it adds no request of its own.
 */
export function TicketOpenCards({ ticketId, companyId, prefix }: { ticketId: string; /** The company whose wiki a page named on the card links into. */ companyId?: string; /** The ticket's prefix, for a reference like BOS-12. */ prefix?: string | null }) {
  const links = usePoll((signal) => api<TicketLinks>(`/api/tickets/${ticketId}/links`, { signal }), 30_000, `links-${ticketId}`);
  const cards = (links.data?.waitsOn ?? []).filter((w) => w.kind === "decision" && w.open);
  if (!cards.length) return null;
  return (
    <section className="card" aria-label="Waiting on your decision" data-testid="ticket-open-cards" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <h2 style={{ fontSize: 17, fontWeight: 600 }}>{cards.length === 1 ? "Waiting on your decision" : `Waiting on ${cards.length} decisions from you`}</h2>
      {cards.map((c) => {
        // BOS-4167: the card's own resolved ticket references, so a standalone BOS-3455 links its ticket here too.
        const tickets = c.refs ? Object.values(c.refs).map((t) => ({ id: t.ticketId, number: Number(t.ref.replace(/^.*-/, "")), prefix: t.ref.replace(/-\d+$/, "") })) : undefined;
        return (
          <div key={c.dependencyId} style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            {/* BOS-4167: the card's first line keeps the links a decision card shows, so a wiki page named there opens. */}
            <span style={{ flex: "1 1 280px", whiteSpace: "pre-wrap" }}><MessageText text={c.title.split("\n")[0]!} wikiCompanyId={companyId} ctx={{ prefix, tickets }} /></span>
            <a className="btn primary small" href={c.link}>
              Answer in Decisions
            </a>
          </div>
        );
      })}
    </section>
  );
}
