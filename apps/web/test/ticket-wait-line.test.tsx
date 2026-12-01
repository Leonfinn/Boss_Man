// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { Ticket } from "../src/pages/Ticket";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { waitLine, watchingWords } from "../src/ticket-wait-line";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3077: the ticket page says at the top what the ticket waits for, as the Board card does.

Element.prototype.scrollIntoView = () => {};
afterEach(cleanup);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

// Built from local parts so "1 Dec" holds in any zone (a fixed Z instant is a different day east of UTC).
const dec1 = new Date(2026, 11, 1, 9, 0).toISOString();

function show(over: Record<string, unknown>, waitsOn: unknown[] = []) {
  const at = new Date().toISOString();
  const ticket = { id: "t1", title: "Fix typo", systemState: "in_progress", risk: "low", repoUrl: null, defaultBranch: "main", branch: null, landing: "merge", ownerSignoff: false, projectId: "p1", project: "App", companyId: "c1", assignee: "Ada", assigneeAgentId: "a1", createdAt: at, lastActivityAt: at, monitorAttempts: 0, monitorMax: 5, ...over };
  stubFetchByUrl({
    "/api/tickets/t1": ticket,
    "/api/tickets/t1/reviews": [],
    "/api/tickets/t1/links": { waitsOn, blocks: [], blockedBy: [] },
    "/api/tickets/t1/messages": { live: null, items: [] },
    "/api/tickets/t1/*": [],
    "/api/companies/c1/merge-queue/t1/status": { statusLine: null },
    "/api/companies/c1/*": [],
    "/api/risk-tiers": [],
  });
  render(<Ticket id="t1" companies={[company]} />);
}

describe("ticket page wait line (BOS-3077)", () => {
  it("a merged ticket that is only watched says Merged and Watching for, with the end date, and that nothing is stuck", async () => {
    show({ systemState: "watching", mergeCommit: "abc1234", watchingFor: "No spam message reaches the inbox for three days", watchUntil: dec1 });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/Merged and live\. Watching for: No spam message reaches the inbox for three days · until /);
    expect(line.textContent).toMatch(/not blocked/);
    // BOS-3138: the day is in words, so "1 Dec" can't be read as 12 January.
    expect(line.textContent).toMatch(/· until 1 Dec\b/);
    expect(line.textContent).not.toMatch(/\d{1,2}[./]\d{1,2}[./]\d{2,4}/);
  });

  it("a split-out check ticket in the Watching state with no merge of its own says Watching for too", async () => {
    show({ systemState: "watching", mergeCommit: null, watchingFor: "No spam message reaches the inbox for three days", watchUntil: dec1 });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/Watching for: No spam message reaches the inbox/);
  });

  it("a ticket blocked until a date says the date and the reason at the top", async () => {
    // Built from local parts so "2 Dec" holds in any zone (a fixed Z instant is a different day east of UTC).
    const blockedUntil = new Date(2026, 11, 2, 17, 37, 53).toISOString();
    show({ systemState: "blocked", blockedUntil, blockedUntilReason: "vendor fix lands" });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/^Blocked until .*: vendor fix lands\./);
    expect(line.textContent).toMatch(/carries on by itself/);
    // BOS-3138: a day in words, a time to the minute, no seconds. The time follows the machine's clock form.
    expect(line.textContent).toMatch(/^Blocked until 2 Dec, .*37.*: vendor fix lands\./);
    expect(line.textContent).not.toMatch(/\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{2}:\d{2}:\d{2}/);
  });

  it("a ticket being checked says so and that reviewers are woken when it passes", async () => {
    show({ systemState: "review", checkHoldAt: "2026-11-29T10:00:00Z" });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/Being checked.*Reviewers are woken when it passes/);
  });

  it("an ordinary in-progress ticket has no wait line", async () => {
    show({});
    await screen.findByText("Fix typo");
    expect(screen.queryByTestId("ticket-wait-line")).toBeNull();
  });

  it("a Watching task with an open card names the question and links to the card (BOS-3157)", async () => {
    show(
      { systemState: "watching", mergeCommit: "abc1234", watchingFor: "No spam message reaches the inbox for three days", watchUntil: dec1 },
      [{ dependencyId: "d1", kind: "decision", id: "card-1", title: "Shall I keep watching another week?\nSecond line", state: "open", open: true, link: "#/decisions/card-1" }],
    );
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toContain("One question needs your answer: Shall I keep watching another week?.");
    expect(line.textContent).not.toContain("asks anything of you");
    const link = within(line).getByTestId("ticket-wait-line-card-link");
    expect(link.getAttribute("href")).toBe("#/decisions/card-1");
  });

  it("a Watching task with no open card still says nothing is asked of the owner (BOS-3157)", async () => {
    show({ systemState: "watching", mergeCommit: "abc1234", watchingFor: "No spam message reaches the inbox for three days", watchUntil: dec1 });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toContain("asks anything of you");
    expect(within(line).queryByTestId("ticket-wait-line-card-link")).toBeNull();
  });
});

describe("page and Board card use the same words (BOS-3077)", () => {
  it("the ticket page's watching line contains exactly the words the Board card builds from the same facts", () => {
    const facts = { watchingFor: "No spam reaches the inbox", watchUntil: dec1 };
    const page = waitLine({ systemState: "watching", ...facts }, false)!;
    expect(page.text).toContain(watchingWords({ ...facts, watchEndsAt: facts.watchUntil }));
    const noDate = waitLine({ systemState: "watching", watchingFor: "x", mergedAt: "2026-11-20T00:00:00Z" }, false)!;
    expect(noDate.text).toMatch(/\(14-day default\)/);
  });
  it("the Board card builds its words with the same function, so they cannot drift", () => {
    expect(readFileSync(resolve(process.cwd(), "src/pages/Board.tsx"), "utf8")).toContain("`${watchingWords(t)}.");
  });
});

describe("waitLine", () => {
  it("merged and waiting for the update says go-live, not watching", () => {
    expect(waitLine({ systemState: "watching", goLiveWait: "server" }, false)?.kind).toBe("go-live");
    // DR-080 step B: a merged ticket left in Blocked is not read as a watch any more.
    expect(waitLine({ systemState: "blocked", goLiveWait: "server" }, false)).toBeNull();
  });
  it("leaves the go-live card note to its own box", () => {
    expect(waitLine({ systemState: "watching", goLiveWait: "server", goLiveNote: { text: "x" } }, false)).toBeNull();
  });
  it("a check with a reviewer already open is not 'being checked'", () => {
    expect(waitLine({ systemState: "review", checkHoldAt: "x" }, true)).toBeNull();
  });
  it("a blocked ticket with no date has no line (its blockers are shown elsewhere)", () => {
    expect(waitLine({ systemState: "blocked" }, false)).toBeNull();
  });
});

describe("watching line and an open owner card (BOS-3157)", () => {
  const watching = { systemState: "watching", mergeCommit: "a", watchingFor: "No spam reaches the inbox", watchUntil: dec1 };
  const card = { id: "card-1", question: "Shall I keep watching another week?" };

  it("still says nothing is asked of the owner when no card is open", () => {
    const line = waitLine(watching, false)!;
    expect(line.ownerAction).toContain("asks anything of you");
    expect(line.text).not.toMatch(/needs your answer/);
    expect(line.cardLink).toBeUndefined();
  });

  it("names the open question and links to its card, instead of saying nothing is needed", () => {
    const line = waitLine(watching, false, card)!;
    expect(line.kind).toBe("watching");
    expect(line.text).toContain("Watching for: No spam reaches the inbox");
    expect(line.text).toContain(`One question needs your answer: ${card.question}.`);
    expect(line.ownerAction).not.toContain("asks anything of you");
    expect(line.cardLink).toBe("#/decisions/card-1");
  });
});
