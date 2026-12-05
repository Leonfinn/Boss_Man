// BOS-3715 criteria 1 and 2: a held or Blocked ticket's page shows its whole wait chain to the end (each link's
// state and assignee), and after an approval on a held ticket it says what the approval did: what holds it and who.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TicketDetail } from "../src/api";
import { TicketWaitChain, approvalResultWords, linkWords } from "../src/components/TicketWaitChain";

const t = { companyId: "c1" } as TicketDetail;

const chain = (links: Array<Record<string, unknown>>, chainEnds = true) => ({ links: links as never, chainEnds });

const link = (over: Record<string, unknown>) => ({
  kind: "ticket",
  id: over.id ?? "x",
  ref: over.ref ?? "BOS-1",
  title: over.title ?? "A task",
  state: over.state ?? "review",
  assignee: over.assignee ?? "X",
  open: over.open ?? true,
  depth: over.depth ?? 1,
  link: `#/tickets/${over.id ?? "x"}`,
  ...over,
});

describe("TicketWaitChain (BOS-3715 criterion 1)", () => {
  it("lists every link of a four-link chain with its state and assignee", () => {
    const html = renderToStaticMarkup(
      <TicketWaitChain
        t={t}
        chain={chain([
          link({ id: "b", ref: "BOS-2", title: "Plan the card", state: "in_progress", assignee: "Bella", depth: 1 }),
          link({ id: "c", ref: "BOS-3", title: "Decide the plan", state: "review", assignee: "Carl", depth: 2 }),
          link({ id: "d", ref: "BOS-4", title: "Agree scope", state: "blocked", assignee: "Dana", depth: 3 }),
        ])}
        approved={false}
      />,
    );
    expect(html).toContain("What it is waiting on, to the end");
    expect(html).toContain("BOS-2 Plan the card (in progress, with Bella)");
    expect(html).toContain("BOS-3 Decide the plan (in review, with Carl)");
    expect(html).toContain("BOS-4 Agree scope (Blocked, with Dana)");
    // Every link is a link to its own ticket page.
    expect(html).toContain('href="#/tickets/b"');
    expect(html).toContain('href="#/tickets/d"');
  });

  it("says nothing for a simple one-link wait before approval (the wait line above already names it)", () => {
    const html = renderToStaticMarkup(<TicketWaitChain t={t} chain={chain([link({ id: "b", depth: 1 })])} approved={false} />);
    expect(html).toBe("");
  });

  it("names a finished link as the end of that branch", () => {
    const html = renderToStaticMarkup(
      <TicketWaitChain
        t={t}
        chain={chain([link({ id: "b", ref: "BOS-2", title: "Middle", state: "in_progress", depth: 1 }), link({ id: "z", ref: "BOS-9", title: "Last", state: "done", open: false, depth: 2 })])}
        approved={false}
      />,
    );
    expect(html).toContain("BOS-9 Last (Done, with X)");
    expect(html).toContain("done, so the chain stops here");
  });
});

describe("TicketWaitChain (BOS-3715 criterion 2): what the approval did", () => {
  it("says the approval did not put it live, and what it merges after and who is on it", () => {
    const held = link({ id: "b", ref: "BOS-7", title: "The fix", state: "review", assignee: "Bella", depth: 1 });
    const html = renderToStaticMarkup(<TicketWaitChain t={t} chain={chain([held])} approved={true} />);
    expect(html).toContain("This approval did not put the work live");
    expect(html).toContain("approved; merges after BOS-7, which is in review with Bella");
  });

  it("says nobody is on it when the holding ticket has no assignee", () => {
    expect(approvalResultWords(link({ ref: "BOS-8", state: "blocked", assignee: null }))).toBe("approved; merges after BOS-8, which is Blocked and nobody is on it");
  });

  it("names a decision as the holder in plain words", () => {
    expect(linkWords(link({ kind: "decision", ref: null, title: "Shall we ship?", state: "open", assignee: "The owner" }))).toBe("your decision Shall we ship? (open, with The owner)");
  });
});
