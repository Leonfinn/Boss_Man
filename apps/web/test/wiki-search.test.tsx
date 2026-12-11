// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Wiki } from "../src/pages/Wiki";
import { stubFetchByUrl } from "./stub-fetch";

const company: Company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [] };
const now = new Date("2026-12-08T09:00:00.000Z").toISOString();
// What the server sends while searching (BOS-3998): a flat, already-ranked list, each row with a snippet.
const exact = { id: "e", slug: "engineering/guide-list-boss-man-in-3-places", folder: "engineering/Guides", title: "Guide: list boss man in 3 places", ticketId: null, updatedAt: now, updatedBy: "Ada", snippet: "…the three places to list boss man…" };
const other = { id: "o", slug: "ceo/notes", folder: "ceo", title: "CEO notes", ticketId: null, updatedAt: now, updatedBy: "Ada", snippet: "The boss man runs the company." };
const tree = [
  { id: "o", slug: "ceo/notes", folder: "ceo", title: "CEO notes", ticketId: null, updatedAt: now, updatedBy: "Ada" },
  { id: "e", slug: "engineering/guide-list-boss-man-in-3-places", folder: "engineering/Guides", title: "Guide: list boss man in 3 places", ticketId: null, updatedAt: now, updatedBy: "Ada" },
];

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, media: "", addEventListener: () => {}, removeEventListener: () => {} }));
  // Routed by URL, so a request the page makes that this test did not plan for fails it by name
  // ("no stub for GET …") rather than getting a wrong-shaped answer that only breaks on GitHub (BOS-2451, BOS-3998 review).
  stubFetchByUrl({
    "/api/companies/c1/wiki-semantic": { enabled: false, baseUrl: "", model: "", dims: 768, secretId: null },
    "/api/secrets": [],
    "/api/companies/c1/wiki?q=guide": [exact],
    "/api/companies/c1/wiki?q=*": [exact, other],
    "/api/companies/c1/wiki": tree,
    "/api/companies/c1/wiki/*": () => ({ ...tree[0], body: "The boss man runs the company.", revisions: [], tickets: [] }),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const results = () => [...document.querySelectorAll(".wiki-results li a")] as HTMLElement[];

describe("wiki ranked search (BOS-3998)", () => {
  it("shows a flat ranked list, best first, with the count, folder and snippet, not the folder tree", async () => {
    render(<Wiki companies={[company]} companyId="c1" slug="ceo/notes" go={() => {}} />);
    // The folder tree is shown at rest.
    await waitFor(() => expect(document.querySelector(".wiki-list details")).not.toBeNull());
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "Guide: list boss man in 3 places" } });
    await waitFor(() => expect(results()).toHaveLength(2));
    const rows = results();
    expect(rows[0]!.getAttribute("href")).toBe("#/wiki/c1/engineering/guide-list-boss-man-in-3-places");
    expect(rows[0]!.textContent).toContain("Guide: list boss man in 3 places");
    expect(rows[0]!.textContent).toContain("engineering/Guides");
    expect(rows[0]!.textContent).toContain("the three places to list boss man");
    expect(screen.getByText("2 pages match")).toBeTruthy();
    // No folder tree while searching: the folders ("ceo", "engineering") are not listed as summaries.
    const summaries = [...document.querySelectorAll(".wiki-list summary")].map((s) => s.textContent ?? "");
    expect(summaries.some((t) => /^ceo\b/.test(t) || /^engineering\b/.test(t))).toBe(false);
    expect(screen.queryByText("Recently changed")).toBeNull();
  });

  it("uses the singular for one match, and clearing the box brings the folder tree back", async () => {
    render(<Wiki companies={[company]} companyId="c1" slug="ceo/notes" go={() => {}} />);
    await waitFor(() => expect(document.querySelector(".wiki-list details")).not.toBeNull());
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "guide" } });
    await waitFor(() => expect(screen.getByText("1 page matches")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "" } });
    await waitFor(() => expect(document.querySelector(".wiki-list details")).not.toBeNull());
    expect(results()).toHaveLength(0);
  });
});
