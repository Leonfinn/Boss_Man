// @vitest-environment jsdom
// BOS-4167: a wiki page named on a decision card opens in one click, and a ticket number inside a page
// name or address is never turned into a ticket. The cause was the Decisions screen's own linker; it now
// uses the one shared builder (links.ts), so every card kind gets it, and the server works out refs with
// the same whole-word rule.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { linkPieces } from "../src/links";
import { Decisions } from "../src/pages/Decisions";

afterEach(cleanup);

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
