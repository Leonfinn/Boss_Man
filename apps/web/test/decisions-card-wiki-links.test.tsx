// @vitest-environment jsdom
// BOS-4167: a wiki page named on a decision card opens in one click, and a ticket number inside a page
// name or address is never turned into a ticket. The cause was the Decisions screen's own linker; it now
// uses the one shared builder (links.ts), so every card kind gets it, and the server works out refs with
// the same whole-word rule.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardTicket, ClosedNoticeCard, Company, Decision } from "../src/api";
import { NeedsYou } from "../src/components/DashboardPanels";
import { plainText } from "../src/components/MessageText";
import { TicketOpenCards } from "../src/components/TicketOpenCards";
import { linkPieces } from "../src/links";
import { TicketCard } from "../src/pages/Board";
import { AnsweredList, AnsweredRow, Decisions, answeredToCsv } from "../src/pages/Decisions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const COMPANY = "8c7f803d-8266-4cae-b17b-79e289142018";
const ctx = {
  companyId: COMPANY,
  prefix: "BOS",
  tickets: [
    { id: "t3455", number: 3455, prefix: "BOS" },
    { id: "t4167", number: 4167, prefix: "BOS" },
  ],
};

describe("the shared linker: a page name and a ticket number (BOS-4167)", () => {
  it("links the page title a report card writes, not the slug, and never a ticket inside the slug", () => {
    const text = `The report: [Where the 253 GB goes](#/wiki/${COMPANY}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes).`;
    const links = linkPieces(text, ctx).filter((p) => p.kind === "link");
    expect(links).toHaveLength(1);
    expect(links[0]).toEqual({ kind: "link", text: "Where the 253 GB goes", href: `#/wiki/${COMPANY}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes` });
  });

  it("keeps square brackets in a link title, balanced or not", () => {
    const bracketed = linkPieces(`The report: [The recommendation [draft]](#/wiki/${COMPANY}/reports/draft).`, ctx).filter((p) => p.kind === "link");
    expect(bracketed).toEqual([{ kind: "link", text: "The recommendation [draft]", href: `#/wiki/${COMPANY}/reports/draft` }]);
    const softened = linkPieces(`The report: [Notes (unfinished](#/wiki/${COMPANY}/reports/odd).`, ctx).filter((p) => p.kind === "link");
    expect(softened).toEqual([{ kind: "link", text: "Notes (unfinished", href: `#/wiki/${COMPANY}/reports/odd` }]);
  });

  it("links an old card's plain '(page <slug>)' to its wiki page and never turns the slug's number into a ticket (BOS-4494)", () => {
    const slug = "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
    const text = `BOS-3455 "Where the 253 GB goes" is done. The report: "Where the 253 GB goes" (page ${slug}).`;
    const links = linkPieces(text, ctx).filter((p) => p.kind === "link");
    expect(links).toEqual([
      { kind: "link", text: "BOS-3455", href: "#/tickets/t3455" },
      { kind: "link", text: `(page ${slug})`, href: `#/wiki/${COMPANY}/${slug}` },
    ]);
  });

  it("leaves ordinary prose that is not a legacy page address plain, and still links a standalone ticket", () => {
    const none = (text: string) => linkPieces(text, ctx).filter((p) => p.kind === "link");
    expect(none("See the notes (page 12) and (page two of three).")).toEqual([]);
    expect(none("We discussed (page foo) yesterday.")).toEqual([]);
    expect(none("The report: (page notes).")).toEqual([]);
    expect(none("A path like (page Reports/My Page) is not a slug.")).toEqual([]);
    expect(linkPieces("Done in BOS-3455, on (page engineering/bos-3455-x).", ctx).filter((p) => p.kind === "link")).toEqual([
      { kind: "link", text: "BOS-3455", href: "#/tickets/t3455" },
      { kind: "link", text: "(page engineering/bos-3455-x)", href: `#/wiki/${COMPANY}/engineering/bos-3455-x` },
    ]);
  });

  it("a card shown as plain text reads the page title, not the Markdown address", () => {
    const text = `The report: [Where the 253 GB goes](#/wiki/${COMPANY}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes).`;
    expect(plainText(text)).toBe("The report: Where the 253 GB goes.");
  });

  it("links a bare #/wiki/... address written on a card to that page", () => {
    const text = `Read #/wiki/${COMPANY}/engineering/architecture/cock-ups-answer-3-dec-2026.`;
    expect(linkPieces(text, ctx)).toContainEqual({ kind: "link", text: "wiki/" + COMPANY + "/engineering/architecture/cock-ups-answer-3-dec-2026", href: `#/wiki/${COMPANY}/engineering/architecture/cock-ups-answer-3-dec-2026` });
  });

  it("still links a real, standalone ticket number, including #BOS-12, a lower-case ref and a slash-separated list", () => {
    expect(linkPieces("Done in BOS-4167.", ctx)).toContainEqual({ kind: "link", text: "BOS-4167", href: "#/tickets/t4167" });
    expect(linkPieces("See #BOS-4167.", ctx)).toContainEqual({ kind: "link", text: "BOS-4167", href: "#/tickets/t4167" });
    expect(linkPieces("Done in bos-4167.", ctx)).toContainEqual({ kind: "link", text: "bos-4167", href: "#/tickets/t4167" });
    const list = linkPieces("BOS-3455/BOS-4167", ctx).filter((p) => p.kind === "link");
    expect(list).toEqual([
      { kind: "link", text: "BOS-3455", href: "#/tickets/t3455" },
      { kind: "link", text: "BOS-4167", href: "#/tickets/t4167" },
    ]);
  });

  it("never turns a long number into a ticket reference", () => {
    expect(linkPieces("The backup backup-20261224120000 failed. See BOS-4167.", ctx).filter((p) => p.kind === "link")).toEqual([{ kind: "link", text: "BOS-4167", href: "#/tickets/t4167" }]);
  });

  it("never turns a ticket number after a slash, dash or hash into a ticket link", () => {
    // A page slug like "bos-3455-x" must not become a ticket; the whole path is the page, not a reference inside it.
    const plain = (text: string) => linkPieces(text, ctx).filter((p) => p.kind === "link").every((p) => p.kind === "link" && !p.href.startsWith("#/tickets/"));
    for (const text of ["engineering/bos-3455-x", "page-bos-3455", "BOS-4167-3"]) expect(plain(text), text).toBe(true);
  });
});

const company: Company = { id: COMPANY, name: "App Co", mission: null, paused: false, agents: [] };
const decision = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: COMPANY,
  kind: "info",
  question: "",
  options: ["Got it"],
  recommendedOption: "Got it",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "Boss Man",
  blocks: [],
  about: [{ ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB goes" }],
  score: 0,
  parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  ...over,
});
const show = (d: Decision) => render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);

describe("a decision card's renderer (BOS-4167)", () => {
  it("the 'is done' report card shows the page title as the link to it, and no ticket link inside the slug", () => {
    show(
      decision({
        about: [],
        question: `BOS-3455 "Where the 253 GB goes" is done.\n\nThe report: [Where the 253 GB goes](#/wiki/${COMPANY}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes).`,
        refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB goes" } },
      }),
    );
    const page = screen.getByRole("link", { name: "Where the 253 GB goes" });
    expect(page.getAttribute("href")).toBe(`#/wiki/${COMPANY}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes`);
    // The address is not shown as raw Markdown or a second clickable slug; the title is the link.
    expect(screen.queryByRole("link", { name: /engineering\/bos-3455/ })).toBeNull();
    expect(document.body.textContent).not.toContain("](#/wiki/");
    // The one ticket link is the real reference in the first line; none comes from inside the slug.
    expect(screen.getAllByRole("link", { name: "BOS-3455" }).map((a) => a.getAttribute("href"))).toEqual(["#/tickets/t3455"]);
  });

  it("a report page title with square brackets is still one link with its whole title", () => {
    show(
      decision({
        about: [],
        question: `The report: [The recommendation [draft]](#/wiki/${COMPANY}/reports/draft).`,
      }),
    );
    const page = screen.getByRole("link", { name: "The recommendation [draft]" });
    expect(page.getAttribute("href")).toBe(`#/wiki/${COMPANY}/reports/draft`);
    expect(document.body.textContent).not.toContain("](#/wiki/");
  });

  it("an agent's own [[slug]] on a card is a page link too", () => {
    show(decision({ question: "Plan written up on [[engineering/architecture/plans]].", context: { type: "question" } }));
    expect(screen.getByRole("link", { name: "engineering/architecture/plans" }).getAttribute("href")).toBe(`#/wiki/${COMPANY}/engineering/architecture/plans`);
  });

  it("an old card's plain '(page <slug>)' opens its wiki page in one click, with no ticket link from inside the slug (BOS-4494)", () => {
    show(
      decision({
        about: [],
        question: `BOS-3455 "Where the 253 GB goes" is done. The report: "Where the 253 GB goes" (page engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes).`,
        refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB goes" } },
      }),
    );
    const slug = "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
    const page = screen.getByRole("link", { name: `(page ${slug})` });
    expect(page.getAttribute("href")).toBe(`#/wiki/${COMPANY}/${slug}`);
    // The one ticket link is the standalone BOS-3455 reference; none comes from inside the slug.
    expect(screen.getAllByRole("link", { name: "BOS-3455" }).map((a) => a.getAttribute("href"))).toEqual(["#/tickets/t3455"]);
  });
});

const SLUG = "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
const ARCH = "engineering/architecture/cock-ups-answer-3-dec-2026";

const boardCard = (over: Partial<BoardTicket> = {}): BoardTicket =>
  ({
    id: "t4167",
    number: 4167,
    title: "Wiki pages on decision cards",
    systemState: "review",
    outcome: null,
    assigneeAgentId: null,
    assignedToOwner: false,
    dueDate: null,
    blockedBy: [],
    branch: null,
    risk: null,
    planFirst: false,
    hasPlan: false,
    planApprovedAt: null,
    lastActivityAt: new Date().toISOString(),
    featureId: null,
    featureTitle: null,
    waitingOnOwner: true,
    ownerQuestionId: "d1",
    ...over,
  }) as BoardTicket;

describe("the Board's Your review card keeps the card's links (BOS-4167)", () => {
  it("links the page and the standalone ticket, never the number inside the slug, with no link inside a link", () => {
    const { container } = render(
      <TicketCard
        t={boardCard({
          ownerQuestion: `BOS-3455 "Where the 253 GB goes" is done.\n\nThe report: [Where the 253 GB goes](#/wiki/${COMPANY}/${SLUG}), and #/wiki/${COMPANY}/${ARCH}.`,
        })}
        mine
        merging={false}
        who={undefined}
        name="Boss Man"
        prefix="BOS"
        companyId={COMPANY}
        tickets={[{ id: "t3455", number: 3455, prefix: "BOS" }]}
        tiers={[]}
        numberOf={() => null}
        onRunNow={() => {}}
      />,
    );
    const page = screen.getByRole("link", { name: "Where the 253 GB goes" });
    expect(page.getAttribute("href")).toBe(`#/wiki/${COMPANY}/${SLUG}`);
    expect(screen.getByRole("link", { name: `wiki/${COMPANY}/${ARCH}` }).getAttribute("href")).toBe(`#/wiki/${COMPANY}/${ARCH}`);
    expect(screen.getAllByRole("link", { name: "BOS-3455" }).map((a) => a.getAttribute("href"))).toEqual(["#/tickets/t3455"]);
    // The page link is its own anchor, not nested inside the card's title or answer link (invalid HTML, and a click
    // could not open the page). The note line is no longer wrapped in an anchor at all.
    expect(page.closest("a")).toBe(page);
    expect(screen.getByText(/Waiting on your decision:/).closest("a")).toBeNull();
    expect(container.querySelectorAll("a a")).toHaveLength(0);
  });

  it("an old report card's plain '(page <slug>)' opens its wiki page, with the standalone ticket still linked (BOS-4494)", () => {
    const { container } = render(
      <TicketCard
        t={boardCard({
          ownerQuestion: `BOS-3455 "Where the 253 GB goes" is done. The report: "Where the 253 GB goes" (page ${SLUG}).`,
        })}
        mine
        merging={false}
        who={undefined}
        name="Boss Man"
        prefix="BOS"
        companyId={COMPANY}
        tickets={[{ id: "t3455", number: 3455, prefix: "BOS" }]}
        tiers={[]}
        numberOf={() => null}
        onRunNow={() => {}}
      />,
    );
    const page = screen.getByRole("link", { name: `(page ${SLUG})` });
    expect(page.getAttribute("href")).toBe(`#/wiki/${COMPANY}/${SLUG}`);
    expect(page.closest("a")).toBe(page);
    expect(screen.getAllByRole("link", { name: "BOS-3455" }).map((a) => a.getAttribute("href"))).toEqual(["#/tickets/t3455"]);
    expect(container.querySelectorAll("a a")).toHaveLength(0);
  });
});

describe("the ticket page's open-card box keeps the card's links (BOS-4167)", () => {
  it("links [[slug]] and #/wiki/... on the card's first line, without turning the slug's number into a ticket", async () => {
    const waitsOn = [
      { dependencyId: "d1", kind: "decision", id: "c1", title: `The plan is on [[${SLUG}]]; see also #/wiki/${COMPANY}/${ARCH}.`, state: "open", open: true, link: "#/decisions/c1" },
      {
        dependencyId: "d2",
        kind: "decision",
        id: "c2",
        title: `BOS-3455 "Where the 253 GB goes" is done. The report: [Where the 253 GB goes](#/wiki/${COMPANY}/${SLUG}).`,
        state: "open",
        open: true,
        link: "#/decisions/c2",
        refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB goes" } },
      },
      { dependencyId: "d3", kind: "decision", id: "c3", title: `The report: [Where the 253 GB goes](#/wiki/${COMPANY}/${SLUG}).`, state: "open", open: true, link: "#/decisions/c3" },
      {
        dependencyId: "d4",
        kind: "decision",
        id: "c4",
        title: `BOS-3455 "Where the 253 GB goes" is done. The report: "Where the 253 GB goes" (page ${SLUG}).`,
        state: "open",
        open: true,
        link: "#/decisions/c4",
        refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB goes" } },
      },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ waitsOn, blocks: [] }), { status: 200 })));
    const { container } = render(<TicketOpenCards ticketId="t4167" companyId={COMPANY} prefix="BOS" />);
    const pages = await screen.findAllByRole("link", { name: SLUG });
    expect(pages.map((a) => a.getAttribute("href"))).toEqual([`#/wiki/${COMPANY}/${SLUG}`]);
    const titled = screen.getAllByRole("link", { name: "Where the 253 GB goes" });
    expect(titled.map((a) => a.getAttribute("href"))).toEqual([`#/wiki/${COMPANY}/${SLUG}`, `#/wiki/${COMPANY}/${SLUG}`]);
    expect(screen.getByRole("link", { name: `(page ${SLUG})` }).getAttribute("href")).toBe(`#/wiki/${COMPANY}/${SLUG}`);
    expect(screen.getByRole("link", { name: `wiki/${COMPANY}/${ARCH}` }).getAttribute("href")).toBe(`#/wiki/${COMPANY}/${ARCH}`);
    // Standalone BOS-3455 links its own ticket (once on each report card), and no ticket link comes from inside a slug.
    expect(screen.getAllByRole("link", { name: "BOS-3455" }).map((a) => a.getAttribute("href"))).toEqual(["#/tickets/t3455", "#/tickets/t3455"]);
    expect(container.querySelectorAll("a a")).toHaveLength(0);
  });
});

describe("a card's page link reads as its title in every plain-text form (BOS-4167)", () => {
  const linkedQuestion = `BOS-3455 "Where the 253 GB goes" is done. The report: [Where the 253 GB goes](#/wiki/${COMPANY}/${SLUG}).`;
  const now = Date.now();
  const summary = { id: "d-done", companyId: COMPANY, question: linkedQuestion, status: "answered" as const, answer: "Got it", by: "owner" as const, byName: null, companyName: "App Co", note: null, at: new Date(now - 30 * 60_000).toISOString(), askedAt: new Date(now - 60 * 60_000).toISOString(), ticket: null };
  const noMarkup = (text: string | null | undefined) => {
    expect(text ?? "").not.toContain("](#/wiki/");
    expect(text ?? "").not.toContain(COMPANY);
    expect(text ?? "").toContain("Where the 253 GB goes");
  };

  it("the Answered row and its CSV show the page title, not the Markdown address", () => {
    render(<AnsweredRow item={summary} />);
    noMarkup(document.body.textContent);
    const csv = answeredToCsv([summary]);
    noMarkup(csv);
  });

  it("the take-back confirm names the card by its page title", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("can-take-back")
          ? new Response(JSON.stringify({ ids: ["d-done"] }), { status: 200, headers: { "content-type": "application/json" } })
          : new Response(JSON.stringify({ items: [summary], next: null }), { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      const { container } = render(<AnsweredList companyId={COMPANY} />);
      const details = container.querySelector("details")!;
      details.open = true;
      fireEvent(details, new Event("toggle"));
      const button = await screen.findByRole("button", { name: "Take back this answer" });
      fireEvent.click(button);
      expect(confirm).toHaveBeenCalledTimes(1);
      noMarkup(confirm.mock.calls[0]![0]);
    } finally {
      confirm.mockRestore();
    }
  });

  it("a card on 'Left your list recently' shows the page title", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })));
    const now = Date.now();
    const notice: ClosedNoticeCard = {
      id: "a65d0309-1111-4111-8111-111111111111",
      companyId: COMPANY,
      question: linkedQuestion,
      context: {},
      notice: { why: "withdrawn", text: "Withdrawn by Boss Man.", at: new Date(now - 60_000).toISOString(), until: new Date(now + 3_600_000).toISOString() },
    };
    render(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} closedNotices={[notice]} />);
    noMarkup(screen.getByTestId("left-your-list").textContent);
  });

  it("the Dashboard title, tooltip and answer link's label show the page title", () => {
    const d = decision({ about: [], question: `The report: [Where the 253 GB goes](#/wiki/${COMPANY}/${SLUG}).` });
    render(<NeedsYou decisions={[d]} tally={{ open: 1, waiting: 0 }} />);
    const title = document.querySelector(".dash-needs-title")!;
    noMarkup(title.textContent);
    noMarkup(title.getAttribute("title"));
    const button = screen.getByRole("link", { name: /^Answer:/ });
    noMarkup(button.getAttribute("aria-label"));
  });
});
