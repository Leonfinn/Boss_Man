// @vitest-environment jsdom
// BOS-4167: a wiki page named on a decision card opens in one click, and a ticket number inside a page
// name or address is never turned into a ticket. The cause was the Decisions screen's own linker; it now
// uses the one shared builder (links.ts), so every card kind gets it, and the server works out refs with
// the same whole-word rule.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardTicket, Company, Decision } from "../src/api";
import { TicketOpenCards } from "../src/components/TicketOpenCards";
import { linkPieces } from "../src/links";
import { TicketCard } from "../src/pages/Board";
import { Decisions } from "../src/pages/Decisions";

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
  it("links [[slug]] written by the report card to the page, not to a ticket inside the slug", () => {
    const text = `The report: "Where the 253 GB goes" (page [[engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes]]).`;
    const links = linkPieces(text, ctx).filter((p) => p.kind === "link");
    expect(links).toHaveLength(1);
    expect(links[0]).toEqual({ kind: "link", text: "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes", href: `#/wiki/${COMPANY}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes` });
  });

  it("leaves an old card's plain '(page <slug>)' slug alone: no ticket link inside it", () => {
    const text = `The report: "Where the 253 GB goes" (page engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes).`;
    expect(linkPieces(text, ctx).filter((p) => p.kind === "link")).toHaveLength(0);
  });

  it("links a bare #/wiki/... address written on a card to that page", () => {
    const text = `Read #/wiki/${COMPANY}/engineering/architecture/cock-ups-answer-3-dec-2026.`;
    expect(linkPieces(text, ctx)).toContainEqual({ kind: "link", text: "wiki/" + COMPANY + "/engineering/architecture/cock-ups-answer-3-dec-2026", href: `#/wiki/${COMPANY}/engineering/architecture/cock-ups-answer-3-dec-2026` });
  });

  it("still links a real, standalone ticket number", () => {
    expect(linkPieces("Done in BOS-4167.", ctx)).toContainEqual({ kind: "link", text: "BOS-4167", href: "#/tickets/t4167" });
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
  it("the 'is done' report card shows the page as a link to it, and no ticket link inside the slug", () => {
    show(
      decision({
        about: [],
        question: `BOS-3455 "Where the 253 GB goes" is done.\n\nThe report: "Where the 253 GB goes" (page [[engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes]]).`,
        refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB goes" } },
      }),
    );
    const page = screen.getByRole("link", { name: "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes" });
    expect(page.getAttribute("href")).toBe(`#/wiki/${COMPANY}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes`);
    // The one ticket link is the real reference in the first line; none comes from inside the slug.
    expect(screen.getAllByRole("link", { name: "BOS-3455" }).map((a) => a.getAttribute("href"))).toEqual(["#/tickets/t3455"]);
  });

  it("an agent's own [[slug]] on a card is a page link too", () => {
    show(decision({ question: "Plan written up on [[engineering/architecture/plans]].", context: { type: "question" } }));
    expect(screen.getByRole("link", { name: "engineering/architecture/plans" }).getAttribute("href")).toBe(`#/wiki/${COMPANY}/engineering/architecture/plans`);
  });

  it("an old card's plain '(page <slug>)' is still left plain: links are made at render, never guessed into a slug", () => {
    show(decision({ about: [], question: "The report: (page engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes)." }));
    // No link is made from inside the old plain slug, and no ticket is linked to it either.
    expect(screen.queryAllByRole("link", { name: /bos-3455/i })).toEqual([]);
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
          ownerQuestion: `BOS-3455 "Where the 253 GB goes" is done.\n\nThe report: "Where the 253 GB goes" (page [[${SLUG}]]), and #/wiki/${COMPANY}/${ARCH}.`,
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
    const page = screen.getByRole("link", { name: SLUG });
    expect(page.getAttribute("href")).toBe(`#/wiki/${COMPANY}/${SLUG}`);
    expect(screen.getByRole("link", { name: `wiki/${COMPANY}/${ARCH}` }).getAttribute("href")).toBe(`#/wiki/${COMPANY}/${ARCH}`);
    expect(screen.getAllByRole("link", { name: "BOS-3455" }).map((a) => a.getAttribute("href"))).toEqual(["#/tickets/t3455"]);
    // The page link is its own anchor, not nested inside the card's title or answer link (invalid HTML, and a click
    // could not open the page). The note line is no longer wrapped in an anchor at all.
    expect(page.closest("a")).toBe(page);
    expect(screen.getByText(/Waiting on your decision:/).closest("a")).toBeNull();
    expect(container.querySelectorAll("a a")).toHaveLength(0);
  });
});

describe("the ticket page's open-card box keeps the card's links (BOS-4167)", () => {
  it("links [[slug]] and #/wiki/... on the card's first line, without turning the slug's number into a ticket", async () => {
    const waitsOn = [
      { dependencyId: "d1", kind: "decision", id: "c1", title: `The plan is on [[${SLUG}]]; see also #/wiki/${COMPANY}/${ARCH}.`, state: "open", open: true, link: "#/decisions/c1" },
      { dependencyId: "d2", kind: "decision", id: "c2", title: `The report: (page [[${SLUG}]]).`, state: "open", open: true, link: "#/decisions/c2" },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ waitsOn, blocks: [] }), { status: 200 })));
    const { container } = render(<TicketOpenCards ticketId="t4167" companyId={COMPANY} prefix="BOS" />);
    const pages = await screen.findAllByRole("link", { name: SLUG });
    expect(pages.map((a) => a.getAttribute("href"))).toEqual([`#/wiki/${COMPANY}/${SLUG}`, `#/wiki/${COMPANY}/${SLUG}`]);
    expect(screen.getByRole("link", { name: `wiki/${COMPANY}/${ARCH}` }).getAttribute("href")).toBe(`#/wiki/${COMPANY}/${ARCH}`);
    expect(screen.queryAllByRole("link", { name: /^BOS-\d+$/ })).toEqual([]);
    expect(container.querySelectorAll("a a")).toHaveLength(0);
  });
});
