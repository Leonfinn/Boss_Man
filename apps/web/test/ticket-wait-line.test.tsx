// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Ticket } from "../src/pages/Ticket";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { waitLine, watchingWords, type WaitLineBlocker } from "../src/ticket-wait-line";
import { blockGroupKey } from "@boss-man/shared";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3077: the ticket page says at the top what the ticket waits for, as the Board card does.

Element.prototype.scrollIntoView = () => {};
// Pin Date so fixed 2026 dates stay in the current year and same-year wording ("1 Dec", "2 Dec, …") does not drift on 1 Jan (BOS-4942).
const NOW = new Date(2026, 11, 1, 8, 0);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

// Built from local parts so "1 Dec" holds in any zone (a fixed Z instant is a different day east of UTC).
const dec1 = new Date(2026, 11, 1, 9, 0).toISOString();

function show(over: Record<string, unknown>, waitsOn: unknown[] = []) {
  const at = new Date().toISOString();
  const ticket = { id: "t1", title: "Fix typo", systemState: "in_progress", risk: "low", repoUrl: null, defaultBranch: "main", branch: null, landing: "merge", ownerSignoff: false, projectId: "p1", project: "App", companyId: "c1", assignee: "Ada", assigneeAgentId: "a1", createdAt: at, lastActivityAt: at, monitorAttempts: 0, monitorMax: 5, ...over, watchEndsAt: (over.watchEndsAt as string | null | undefined) ?? (over.watchUntil as string | null | undefined) ?? null };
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
    expect(line.textContent).toMatch(/· until 1 Dec\./);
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
    show({ systemState: "review", checkHoldAt: new Date(Date.now() - 60_000).toISOString() });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/Being checked.*Reviewers are woken when it passes/);
  });

  it("BOS-4423: while the push before review waits for GitHub budget, the top line and the Review box say so with the next slot", async () => {
    show({ systemState: "review", checkHoldAt: new Date().toISOString(), githubBudgetWait: "waiting for GitHub budget, next slot at 14:05 UTC" });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toContain("Being checked: GitHub's CI before review is waiting for GitHub budget, next slot at 14:05 UTC.");
    expect(line.textContent).toContain("Boss Man pushes the branch by itself then, and reviewers are woken when GitHub's CI passes.");
    expect(line.textContent).not.toContain("running the first quick check");
    expect(document.body.textContent).toContain("This is Boss Man's own hourly limit on what it sends to GitHub, not money. The branch goes by itself then, so nothing is needed from you now.");
    expect(document.body.textContent).not.toContain("Its quick check is queued or running");
  });

  it("BOS-4423: the wait line says it for a run asked for while the task is in progress too", () => {
    const line = waitLine({ systemState: "in_progress", githubBudgetWait: "waiting for GitHub budget, next slot at 14:05 UTC" }, false)!;
    expect(line.text).toBe("GitHub's CI before review is waiting for GitHub budget, next slot at 14:05 UTC.");
    expect(waitLine({ systemState: "in_progress", githubBudgetWait: null }, false)).toBeNull();
  });

  it("a held ticket whose quick check passed says it is held for GitHub CI and what it waits on (BOS-4231)", async () => {
    show({ systemState: "review", checkHoldAt: new Date(Date.now() - 60_000).toISOString(), checkDeferred: { why: "push", fixes: [], hostWords: "Failed to connect to github.com port 443 after 75001 ms: Couldn't connect to server" } });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/Quick check passed, held for GitHub CI.*GitHub refused Boss Man's push or could not be reached \(Failed to connect to github\.com port 443 after 75001 ms: Couldn't connect to server\)/);
    expect(line.textContent).toMatch(/tries it again by itself/);
    expect(line.textContent).not.toContain("queued or running");
    expect(line.textContent).toMatch(/Nothing for you to do/);
  });

  it("waitLine names the merge-check fix a held ticket waits on, and says it starts by itself", () => {
    const w = waitLine({ systemState: "review", checkHoldAt: "x", checkDeferred: { why: "fix", fixes: ["BOS-4230"] } }, false)!;
    expect(w.text).toContain("Quick check passed, held for GitHub CI");
    expect(w.text).toContain("waits on BOS-4230");
    expect(w.text).toContain("starts by itself");
    expect(w.text).not.toContain("queued or running");
  });

  // BOS-3681: a later wait means later commits still need merging; no server update or update card is involved.
  it("waitLine gives a 'later' go-live wait its own words, with no update card", () => {
    const w = waitLine({ systemState: "watching", goLiveWait: "later" }, false)!;
    expect(w.kind).toBe("go-live");
    expect(w.text).toContain("later commits on its branch still need merging");
    expect(w.text).toContain("recorded merge is already live");
    expect(w.ownerAction).toContain("Its agent still has to merge the later commits");
    expect(w.ownerAction).toContain("no server update or update card");
    expect(w.ownerAction).not.toContain("The update card, if one is open, is the only step");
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

  it("a page link in the open card's question shows as words, never raw Markdown or the page address (BOS-4167)", async () => {
    const slug = "engineering/bos-3455-where-the-253-gb-goes";
    show(
      { systemState: "watching", mergeCommit: "abc1234", watchingFor: "No spam message reaches the inbox for three days", watchUntil: dec1 },
      [
        {
          dependencyId: "d1",
          kind: "decision",
          id: "card-1",
          title: `BOS-3455 "Where the 253 GB goes" is done. The report: [Where the 253 GB goes](#/wiki/c1/${slug}).`,
          state: "open",
          open: true,
          link: "#/decisions/card-1",
        },
      ],
    );
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toContain('One question needs your answer: BOS-3455 "Where the 253 GB goes" is done. The report: Where the 253 GB goes.');
    expect(line.textContent).not.toContain("#/wiki");
    expect(line.textContent).not.toContain("[Where");
    expect(line.textContent).not.toContain("](http");
  });

  it("a [[]] page name in the open card's question shows as its slug words, never the brackets (BOS-4167)", async () => {
    show(
      { systemState: "watching", mergeCommit: "abc1234", watchingFor: "No spam message reaches the inbox for three days", watchUntil: dec1 },
      [
        {
          dependencyId: "d1",
          kind: "decision",
          id: "card-1",
          title: "Plan written up on [[engineering/architecture/plans]]. Shall I go ahead?",
          state: "open",
          open: true,
          link: "#/decisions/card-1",
        },
      ],
    );
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toContain("One question needs your answer: Plan written up on engineering/architecture/plans. Shall I go ahead?.");
    expect(line.textContent).not.toContain("[[");
    expect(line.textContent).not.toContain("]]");
  });
});

describe("page and Board card use the same words (BOS-3077)", () => {
  it("the ticket page's watching line contains exactly the words the Board card builds from the same facts", () => {
    const facts = { watchingFor: "No spam reaches the inbox", watchEndsAt: dec1, watchEndDefault: false };
    const page = waitLine({ systemState: "watching", ...facts }, false)!;
    expect(page.text).toContain(watchingWords(facts));
    const base = Date.now() - 20 * 86_400_000;
    const defaultEnd = new Date(base + 14 * 86_400_000).toISOString();
    const noDate = waitLine({ systemState: "watching", watchingFor: "x", watchEndsAt: defaultEnd, watchEndDefault: true }, false)!;
    expect(noDate.text).toMatch(/\(14-day default\)/);
    // BOS-4626: an event watch's 7-day date is a real rule date, not the 14-day default.
    const eventEnd = new Date(base + 7 * 86_400_000).toISOString();
    const event = waitLine({ systemState: "watching", watchingFor: "x", watchEndsAt: eventEnd, watchEndDefault: false }, false)!;
    expect(event.text).not.toMatch(/14-day default/);
    expect(event.text).toContain(watchingWords({ watchingFor: "x", watchEndsAt: eventEnd, watchEndDefault: false }));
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

// BOS-3163: a Blocked ticket that waits on a task or an event says so at the top, in the Board group line's words.
const blocker = (over: Partial<WaitLineBlocker>): WaitLineBlocker => ({ kind: "ticket", id: "b1", number: 10, ref: "FERN-10", state: "review", open: true, until: "merged", link: "#/tickets/b1", ...over });
const boardWhat = (t: Parameters<typeof blockGroupKey>[0]) => blockGroupKey(t, Date.now(), (n) => (n ? `FERN-${n}` : null)).what;

describe("waitLine for a Blocked ticket's task or event (BOS-3163)", () => {
  it("names and links the task, with the same words the Board group builds", () => {
    const w = waitLine({ systemState: "blocked" }, false, [blocker({})])!;
    expect(w.kind).toBe("blocked-on-ticket");
    expect(`${w.text}${w.link!.label}${w.link!.after}`).toBe("Blocked: waits on FERN-10 (in review).");
    expect(w.link!.label).toBe(boardWhat({ systemState: "blocked", blockedBy: [{ ticketId: "b1", ticketNumber: 10, ticketState: "review", engagementId: null, decisionId: null }] }));
    expect(w.link!.href).toBe("#/tickets/b1");
    expect(w.ownerAction).toMatch(/carries on by itself when that task is merged/);
  });
  it("a merged blocker still being watched reads 'merged, watching', and 'done' waits say done", () => {
    const w = waitLine({ systemState: "blocked" }, false, [blocker({ state: "watching", until: "done" })])!;
    expect(w.link!.label).toBe("FERN-10 (merged, watching)");
    expect(w.ownerAction).toMatch(/when that task is done/);
  });
  it("picks the lowest-numbered open task, as the Board does, and skips finished ones", () => {
    const w = waitLine({ systemState: "blocked" }, false, [blocker({ id: "b3", number: 30, ref: "FERN-30", link: "#/tickets/b3" }), blocker({ id: "b2", number: 20, ref: "FERN-20", link: "#/tickets/b2" }), blocker({ open: false })])!;
    expect(w.link).toMatchObject({ label: "FERN-20 (in review)", href: "#/tickets/b2" });
  });
  it("a task blocker wins over a date, as on the Board", () => {
    expect(waitLine({ systemState: "blocked", blockedUntil: "2099-01-01T00:00:00Z" }, false, [blocker({})])?.kind).toBe("blocked-on-ticket");
  });
  it("names the event", () => {
    const w = waitLine({ systemState: "blocked", watchTrigger: "server_update" }, false)!;
    expect(w.kind).toBe("blocked-on-event");
    expect(w.text).toBe(`Blocked: waits for ${boardWhat({ systemState: "blocked", watchTrigger: "server_update" })}.`);
    expect(w.text).toBe("Blocked: waits for the next server update.");
  });
  it("an open card is left to the cards box at the top, so no task or event line", () => {
    expect(waitLine({ systemState: "blocked", watchTrigger: "server_update" }, false, [blocker({ kind: "decision", id: "d1", number: null, ref: null })])).toBeNull();
  });
  it("a ticket not in Blocked gets no blocked line even with links", () => {
    expect(waitLine({ systemState: "in_progress" }, false, [blocker({})])).toBeNull();
  });
});

describe("ticket page: Blocked on a task or an event (BOS-3163)", () => {
  it("shows the task at the top, linked", async () => {
    show({ systemState: "blocked", ref: "FERN-19" }, [{ dependencyId: "x", kind: "ticket", id: "b1", number: 10, title: "Other", state: "watching", open: true, until: "done", link: "#/tickets/b1" }]);
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/^Blocked: waits on FERN-10 \(merged, watching\)\./);
    expect(line.querySelector("a")?.getAttribute("href")).toBe("#/tickets/b1");
  });
  it("shows the event at the top", async () => {
    show({ systemState: "blocked", ref: "FERN-24", watchTrigger: "server_update" });
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toMatch(/^Blocked: waits for the next server update\. Nothing for you to do/);
  });
});

describe("watching line and an open owner card (BOS-3157)", () => {
  const watching = { systemState: "watching", mergeCommit: "a", watchingFor: "No spam reaches the inbox", watchUntil: dec1, watchEndsAt: dec1, watchEndDefault: false };
  const card = { id: "card-1", question: "Shall I keep watching another week?" };

  it("still says nothing is asked of the owner when no card is open", () => {
    const line = waitLine(watching, false)!;
    expect(line.ownerAction).toContain("asks anything of you");
    expect(line.text).not.toMatch(/needs your answer/);
    expect(line.cardLink).toBeUndefined();
  });

  it("names the open question and links to its card, instead of saying nothing is needed", () => {
    const line = waitLine(watching, false, [], card)!;
    expect(line.kind).toBe("watching");
    expect(line.text).toContain("Watching for: No spam reaches the inbox");
    expect(line.text).toContain(`One question needs your answer: ${card.question}.`);
    expect(line.ownerAction).not.toContain("asks anything of you");
    expect(line.cardLink).toBe("#/decisions/card-1");
  });
});
