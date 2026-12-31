// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { MergeQueue } from "../src/pages/MergeQueue";
import { Sidebar } from "../src/components/Sidebar";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

const data = {
  companyId: "c1",
  mode: "legacy",
  slots: 2,
  waitingCount: 2,
  running: [{ ticketId: "t0", ref: "APP-9", title: "Merging now", phase: "checking", startedAt: new Date(Date.now() - 12 * 60_000).toISOString(), startedBy: "Yaffle", minutes: 12, what: "merge_check", slot: 1, overLimit: false }],
  waiting: [
    { ticketId: "t1", ref: "APP-12", title: "Waiting a while", minutes: 72, state: "waiting_for_slot", label: "waiting for a check slot", stuck: true, next: "Boss Man checks and merges it by itself.", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false },
    { ticketId: "t2", ref: "APP-13", title: "Needs an answer", minutes: 5, state: "needs_you", label: "stopped: needs you", stuck: true, next: "Open the card to run the check again, send it back, or skip it.", actor: "owner", decisionId: "d1", risk: "low", urgent: false, failedCheck: true },
  ],
  recent: [{ ticketId: "t3", ref: "APP-8", title: "Just merged", result: "merged", detail: "merged as abcdef1", at: new Date().toISOString() }],
};

describe("merge queue screen (BOS-587)", () => {
  it("names the carried ticket on a carried-work row, using the typed carried field (BOS-819)", async () => {
    const carried = { ticketId: "t9", ref: "APP-9", title: `Fix the "login" bug and don't break the owner's links` };
    const held = { ticketId: "t8", ref: "APP-8", title: "Build the page", minutes: 72, state: "waiting_for_other_ticket", label: "waiting for APP-9 to merge first", stuck: true, next: "APP-9 has to be reviewed and merged first.", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false, carried: [carried] };
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...data, waiting: [held], waitingCount: 1 })));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Build the page")).toBeTruthy();
    const row = screen.getAllByRole("article")[1]!;
    expect(row.getAttribute("data-stuck")).toBe("true");
    // The carried row names the ticket it waits for, described from the typed list, and links to it.
    const carriedLine = row.querySelector('[data-carried="true"]');
    expect(carriedLine?.textContent).toContain("It needs APP-9 to merge first.");
    expect(within(carriedLine as HTMLElement).getByRole("link", { name: "APP-9" }).getAttribute("href")).toBe("#/tickets/t9");
    // The full title is kept on the link's hover text, quotes and all.
    expect(within(carriedLine as HTMLElement).getByRole("link", { name: "APP-9" }).getAttribute("title")).toBe(carried.title);
  });

  it("shows running, waiting in order (stuck highlighted) and recent, linking each ticket", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(data)));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Merging now")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Merging now/ }).getAttribute("href")).toBe("#/tickets/t0");
    expect(screen.getByText(/Slot 1: running the check/)).toBeTruthy();

    const rows = screen.getAllByRole("article");
    expect(rows.length).toBe(4);
    const first = within(rows[1]!);
    expect(first.getByText("Waiting a while")).toBeTruthy();
    expect(rows[1]!.getAttribute("data-stuck")).toBe("true");
    // A stuck one says what happens next and who acts, as one plain sentence after its short state word.
    expect(first.getByText(/Waiting for a check slot\. Boss Man checks and merges it by itself\./)).toBeTruthy();
    expect(first.getByText("Stuck")).toBeTruthy();

    // A card that needs the owner links straight to that card (BOS-1078) from the Needs you card, in plain grammar.
    expect(screen.getByRole("link", { name: "Open the stopped check" }).getAttribute("href")).toBe("#/decisions/d1");
    expect(screen.getByText(/\(you're acting\)/)).toBeTruthy();
    expect(screen.queryByText(/you is acting/)).toBeNull();

    expect(screen.getByText("Recently finished")).toBeTruthy();
    expect(screen.getByText(/merged as abcdef1/)).toBeTruthy();
  });

  it("shows work held for another ticket's unapproved work as waiting for it, stuck, with what happens next (BOS-766, QA BOS-821)", async () => {
    const held = { ticketId: "t9", ref: "APP-20", title: "Build the page", minutes: 65, state: "waiting_for_other_ticket", label: "waiting for APP-19 to merge first", stuck: true, next: "APP-19 has to be reviewed and merged first.", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false, carried: [{ ticketId: "t8", ref: "APP-19", title: "Ship the API" }] };
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...data, waiting: [held], waitingCount: 1 })));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Build the page")).toBeTruthy();
    const row = screen.getAllByRole("article").find((r) => within(r).queryByText("Build the page"))!;
    expect(row.getAttribute("data-stuck")).toBe("true");
    expect(within(row).getByText(/Waiting for APP-19 to merge first\. APP-19 has to be reviewed and merged first\./)).toBeTruthy();
    expect(within(row).getByText("Stuck")).toBeTruthy();
  });

  it("names the card holding a signed-off merge, who raised it, and links straight to it (BOS-1078)", async () => {
    const signedOffAt = new Date();
    signedOffAt.setHours(12, 55, 0, 0);
    const card = { id: "11111111-2222-4333-8444-555555555555", kind: "hold", question: "Rotate the deploy key before this goes in?", raisedBy: "Jane", raisedAt: new Date().toISOString(), staleHint: "It names APP-66, which is done now, so it may no longer be needed." };
    const held = { ticketId: "t5", ref: "APP-5", title: "Key rotation", minutes: 30, state: "waiting_for_decision", label: `held by Jane's card: "Rotate the deploy key before this goes in?"`, stuck: false, next: "Your sign-off is done; it merges once that card is answered.", actor: "owner", decisionId: card.id, risk: "high", urgent: false, failedCheck: false, card, signedOffAt: signedOffAt.toISOString() };
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...data, waiting: [held], waitingCount: 1 })));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    // The owner's row shows in the Needs you card and, in merge order, in the list.
    expect((await screen.findAllByText("Key rotation")).length).toBe(2);
    const line = document.querySelector('[data-held-by="card"]') as HTMLElement;
    expect(line.textContent).toMatch(/^You signed this off at 12.?55(\s?[AP]M)?\. It's held by a different card: /);
    expect(line.textContent).toContain("Rotate the deploy key before this goes in?");
    expect(line.textContent).toContain("raised by Jane");
    expect(within(line).getByRole("link", { name: "Open that card" }).getAttribute("href")).toBe(`#/decisions/${card.id}`);
    expect(line.querySelector('[data-stale="true"]')?.textContent).toBe("probably stale");
    // One link to the card, not a second generic "open the card" beside it.
    expect(screen.queryByRole("link", { name: "Needs you: open the card" })).toBeNull();
  });

  it("BOS-4167: a card holding a merge keeps its wiki page link whole, with no ticket link from inside the slug", async () => {
    const link = `[Where the 253 GB on the data disk goes](#/wiki/c1/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes)`;
    const card = { id: "22222222-3333-4444-8555-666666666666", kind: "hold", question: `Please read ${link} before this merges. See also BOS-3455.`, raisedBy: "Kit", raisedAt: new Date().toISOString(), staleHint: null };
    const held = { ticketId: "t5", ref: "APP-5", title: "Held by a page-linked card", minutes: 30, state: "waiting_for_decision", label: `held by Kit's card: "Please read Where the 253 GB on the data disk goes before this merges. See also BOS-3455."`, stuck: false, next: "it merges once that card is answered.", actor: "owner", decisionId: card.id, risk: "high", urgent: false, failedCheck: false, card, signedOffAt: null, refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB goes" } } };
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...data, waiting: [held], waitingCount: 1 })));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const line = (await screen.findByText(/Held by a card:/)).closest('[data-held-by="card"]') as HTMLElement;
    const page = within(line).getByRole("link", { name: "Where the 253 GB on the data disk goes" });
    expect(page.getAttribute("href")).toBe(`#/wiki/c1/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes`);
    expect(line.textContent).not.toContain("](#/wiki/");
    expect(within(line).queryByRole("link", { name: /bos-3455/i })).toBeNull();
  });

  it("says a running merge is also waiting for GitHub CI, with the jobs left and the minutes so far (BOS-1070)", async () => {
    const running = [{ ...data.running[0], ci: { minutes: 12, waiting: ["images (arm64)", "check"] } }];
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...data, running })));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Merging now")).toBeTruthy();
    const row = screen.getAllByRole("article")[0]!;
    expect(row.querySelector("[data-ci-wait]")?.textContent).toBe("Waiting for GitHub CI: images (arm64), check, 12 min so far. It merges only once CI passes.");
    // The check line beside it still says the check is running: both go on at once.
    expect(row.textContent).toContain("running the check");
  });

  it("says plainly when nothing is waiting or running", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...data, waitingCount: 0, running: [], waiting: [], recent: [] })));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Nothing is checking or merging right now.")).toBeTruthy();
    expect(screen.getByText("No approved work is waiting to merge.")).toBeTruthy();
    expect(screen.getByText("Nothing needs you. Everything here is moving by itself.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("shows the merge-line count as the side menu's badge", () => {
    const noop = () => {};
    render(<Sidebar active="merge-queue" companies={[company]} current={company} decisions={[]} unread={0} feedback={0} mergeWaiting={4} mergeStuck={0} notifications="unsupported" collapsed={false} narrow={false} onToggleCollapsed={noop} onPickCompany={noop} onCreateCompany={async () => {}} onEnableNotifications={noop} onLogout={noop} />);
    const link = screen.getByRole("link", { name: /Merge queue/ });
    expect(link.getAttribute("href")).toBe("#/merge-queue");
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(within(link).getByLabelText("4 in the merge queue").textContent).toBe("4");
    expect(within(link).getByLabelText("4 in the merge queue").className).not.toContain("warn");
  });

  it("turns the badge into the stuck count in the warning colour when items are stuck (BOS-767)", () => {
    const noop = () => {};
    render(<Sidebar active="merge-queue" companies={[company]} current={company} decisions={[]} unread={0} feedback={0} mergeWaiting={5} mergeStuck={2} notifications="unsupported" collapsed={false} narrow={false} onToggleCollapsed={noop} onPickCompany={noop} onCreateCompany={async () => {}} onEnableNotifications={noop} onLogout={noop} />);
    const link = screen.getByRole("link", { name: /Merge queue/ });
    const badge = within(link).getByLabelText("merge queue stuck");
    expect(badge.textContent).toBe("2");
    expect(badge.className).toContain("warn");
    expect(link.querySelector(".count-dot")?.className).toContain("warn");
  });

  it("colors the collapsed strip dot amber when items are stuck (BOS-767)", () => {
    const noop = () => {};
    render(<Sidebar active="merge-queue" companies={[company]} current={company} decisions={[]} unread={0} feedback={0} mergeWaiting={5} mergeStuck={2} notifications="unsupported" collapsed narrow={false} onToggleCollapsed={noop} onPickCompany={noop} onCreateCompany={async () => {}} onEnableNotifications={noop} onLogout={noop} />);
    const dot = screen.getByRole("link", { name: /Merge queue/ }).querySelector(".count-dot");
    expect(dot?.className).toContain("warn");
  });
});

describe("merge queue screen in server mode (BOS-597)", () => {
  it("shows a ticket held back by the server queue as waiting for a check slot, with how many are ahead", async () => {
    const server = {
      ...data,
      mode: "server",
      slots: 1,
      waitingCount: 1,
      running: [],
      waiting: [{ ticketId: "t1", ref: "APP-12", title: "Behind the queue", minutes: 8, state: "waiting_for_check_capacity", label: "waiting for a check slot (2 ahead)", stuck: false, next: "Boss Man starts it as soon as a slot frees.", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false }],
      recent: [],
    };
    vi.stubGlobal("fetch", vi.fn(async () => json(server)));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Behind the queue")).toBeTruthy();
    expect(screen.getByText(/Waiting for a check slot \(2 ahead\)\. Boss Man starts it as soon as a slot frees/)).toBeTruthy();
    expect(screen.getByText("0 merge checks running · 1 check slot in all, shared with quick checks · flagged when one looks stuck")).toBeTruthy();
  });

  // BOS-3116: with every merge waiting on GitHub CI the running figure is 0, so the waits are named beside it.
  it("names merges waiting on GitHub CI beside the running checks, so the line does not look idle (BOS-3116)", async () => {
    const ciRow = (i: number) => ({ ticketId: `c${i}`, ref: `APP-${40 + i}`, title: `Waiting on GitHub ${i}`, minutes: 6, state: "waiting_for_ci", label: "waiting for GitHub CI since 14:05 UTC", stuck: false, next: "It merges by itself once GitHub CI passes.", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false });
    const server = {
      ...data,
      mode: "server",
      slots: 1,
      running: [],
      waitingCount: 2,
      waiting: [ciRow(1), ciRow(2)],
      recent: [],
    };
    vi.stubGlobal("fetch", vi.fn(async () => json(server)));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Waiting on GitHub 1")).toBeTruthy();
    expect(screen.getByText("0 merge checks running · 2 waiting for GitHub CI · 1 check slot in all, shared with quick checks · flagged when one looks stuck")).toBeTruthy();
  });
});

// BOS-1517: one status line per ticket: step, since when, next, and what is in the way.
describe("status line (BOS-1517)", () => {
  it("shows a train-seat wait and a running check each as one line, with the check's own start", async () => {
    const since = new Date(Date.now() - 12 * 60_000).toISOString();
    const server = {
      ...data,
      mode: "server",
      waitingCount: 1,
      running: [{ ...data.running[0]!, statusLine: { step: "slot 1: running the check", since, next: "It merges by itself if the check passes.", blocker: null } }],
      waiting: [{ ticketId: "t1", ref: "APP-12", title: "Behind the queue", minutes: 8, state: "waiting_for_seat", label: "waiting for a place in the merge queue", stuck: false, next: "x", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false, statusLine: { step: "waiting for a place in the merge queue", since, next: "It gets a place as soon as one frees; its check then starts by itself.", blocker: null, message: "every place in the merge queue is taken" } }],
      recent: [],
    };
    vi.stubGlobal("fetch", vi.fn(async () => json(server)));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Waiting for a place in the merge queue")).toBeTruthy();
    const lines = document.querySelectorAll("[data-status-line]");
    expect(lines).toHaveLength(2);
    expect(lines[0]!.textContent).toMatch(/^Slot 1: running the check · since .*\(12m\)\. Next: It merges by itself if the check passes\.$/);
    expect(lines[1]!.textContent).toMatch(/Why: every place in the merge queue is taken\. Next: It gets a place as soon as one frees; its check then starts by itself\.$/);
    // The page header's slot figures (BOS-1942) are not a "waiting for a check slot" line.
    expect(screen.queryByText(/waiting for a check slot/i)).toBeNull();
  });

  it("shows Move to front on a row waiting for a place in the merge queue (BOS-1516, BOS-1510), a button with a real label for touch", async () => {
    const server = {
      ...data,
      mode: "server",
      waitingCount: 1,
      running: [],
      waiting: [{ ticketId: "t1", ref: "APP-12", title: "Behind the queue", minutes: 8, state: "waiting_for_seat", label: "waiting for a place in the merge queue", stuck: false, next: "x", actor: "system", decisionId: null, risk: "low", urgent: true, failedCheck: false, place: 1 }],
      recent: [],
    };
    vi.stubGlobal("fetch", vi.fn(async () => json(server)));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Behind the queue")).toBeTruthy();
    const button = screen.getByRole("button", { name: /Move to front/ });
    expect(button.tagName).toBe("BUTTON");
  });

  // BOS-4217: a seat wait shows why it is happening beside the waiting ticket, in plain words, and only once: the blocker is
  // shown only when it adds something the cause does not already say.
  it("shows why a merge waits for a place once, from the status line's message", async () => {
    const since = new Date(Date.now() - 12 * 60_000).toISOString();
    const baseRow = { minutes: 8, state: "waiting_for_seat", label: "waiting for a place in the merge queue", stuck: false, next: "x", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false };
    const server = {
      ...data,
      mode: "server",
      waitingCount: 2,
      running: [],
      waiting: [
        { ...baseRow, ticketId: "t1", ref: "APP-12", title: "Behind the queue", statusLine: { step: "waiting for a place in the merge queue", since, next: "It gets a place as soon as one frees; its check then starts by itself.", blocker: null, message: "every place in the merge queue is taken" } },
        { ...baseRow, ticketId: "t2", ref: "APP-13", title: "Restarted merge", statusLine: { step: "waiting for a place in the merge queue", since, next: "It gets a place as soon as one frees; its check then starts by itself.", blocker: "Only a few restarted merges go at once after a server update.", message: "the server restarted during its merge, so it is waiting to start again" } },
      ],
      recent: [],
    };
    stubFetchByUrl({
      "/api/companies/c1/merge-queue": server,
      "/api/companies/c1/check-queue": { mode: "server", slots: 1, running: 0, rows: [] },
    });
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("Behind the queue");
    const rows = [...document.querySelectorAll("article.mq-item")];
    const full = rows.find((r) => r.textContent?.includes("Behind the queue"))!;
    expect(full.querySelector("[data-seat-why]")!.textContent).toBe(" Why: every place in the merge queue is taken.");
    expect(full.querySelector("[data-in-the-way]")).toBeNull();
    expect(full.textContent!.match(/every place in the merge queue is taken/gi)).toHaveLength(1);
    const restarted = rows.find((r) => r.textContent?.includes("Restarted merge"))!;
    expect(restarted.querySelector("[data-seat-why]")!.textContent).toBe(" Why: the server restarted during its merge, so it is waiting to start again.");
    // The restart cap's own blocker adds something the cause doesn't say, so it still shows.
    expect(restarted.querySelector("[data-in-the-way]")!.textContent).toMatch(/Only a few restarted merges go at once after a server update\./);
  });

  // BOS-3542: a merge that waits on GitHub CI (or a seat) for too long can be stopped by the owner from this page.
  describe("'Stop this merge' (BOS-3542)", () => {
    const row = (state: string, over: Record<string, unknown> = {}) => ({ ticketId: "t1", ref: "APP-12", title: "Slow GitHub run", minutes: 95, state, label: "waiting for GitHub CI", stuck: false, next: "x", actor: "system", decisionId: null, risk: "low", urgent: false, failedCheck: false, ...over });
    const serveWith = (waiting: unknown[], onStop?: () => Response) => {
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (String(url) === "/api/tickets/t1/merge/cancel" && init?.method === "POST") {
            calls.push(String(url));
            return onStop ? onStop() : json({ stopped: true, message: "The merge attempt is being stopped." });
          }
          // Every other path is the merge queue's own read (stubbed by URL: an unexpected write fails the test below).
          if (init?.method && init.method !== "GET") throw new Error(`no stub for ${init.method} ${url}`);
          return json({ ...data, mode: "server", waitingCount: waiting.length, running: [], waiting, recent: [] });
        }),
      );
      return calls;
    };

    it("a row waiting on GitHub CI has the button; pressing it asks the server to stop that ticket's merge and shows the server's words", async () => {
      const calls = serveWith([row("waiting_for_ci")]);
      render(<MergeQueue companies={[company]} companyId="c1" />);
      expect((await screen.findAllByText("Slow GitHub run")).length).toBeGreaterThan(0);
      fireEvent.click(screen.getByRole("button", { name: "Stop this merge" }));
      expect(await screen.findByText(/The merge attempt is being stopped\./)).toBeTruthy();
      expect(calls).toEqual(["/api/tickets/t1/merge/cancel"]);
    });

    it("says why when the server refuses (nothing to stop), and never claims it stopped", async () => {
      serveWith([row("waiting_for_ci")], () => new Response(JSON.stringify({ message: "This ticket has no merge attempt running, so there is nothing to stop." }), { status: 409 }));
      render(<MergeQueue companies={[company]} companyId="c1" />);
      expect((await screen.findAllByText("Slow GitHub run")).length).toBeGreaterThan(0);
      fireEvent.click(screen.getByRole("button", { name: "Stop this merge" }));
      expect(await screen.findByText(/nothing to stop/)).toBeTruthy();
    });

    it("a row that has no merge attempt running (waiting for sign-off) has no such button", async () => {
      serveWith([row("waiting_for_sign_off", { label: "waiting for your sign-off", actor: "owner" })]);
      render(<MergeQueue companies={[company]} companyId="c1" />);
      expect((await screen.findAllByText("Slow GitHub run")).length).toBeGreaterThan(0);
      expect(screen.queryByRole("button", { name: "Stop this merge" })).toBeNull();
    });
  });
});

// The Merge queue's attention layout (BOS-1239, design BOS-1207).
const base = { risk: "low", urgent: false, failedCheck: false, decisionId: null, actor: "system" as const, stuck: false, minutes: 10, next: "Boss Man merges it.", signedOffAt: null };
const checkRow = (over: Record<string, unknown>) => ({ id: "j1", ticketId: "t1", ref: "APP-1", title: "A check", kind: "quick", requestedBy: "Bungle", state: "waiting", position: 1, minutes: 22, fixesMain: false, heldBy: null, ...over, heldByMain: String(over.heldBy ?? "").startsWith("main is red") });
function serve(merge: unknown, checks: unknown) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).includes("/check-queue") ? json(checks) : json(merge))));
}
const noChecks = { mode: "server", slots: 2, running: 0, rows: [] };
const calm = { ...data, waitingCount: 0, running: [], waiting: [], recent: [] };
const goTo = (hash: string) => {
  window.location.hash = hash;
};

describe("merge queue attention layout (BOS-1239)", () => {
  afterEach(() => goTo(""));

  it("pills show only problems, most urgent first, and the calm line when there are none", async () => {
    serve(
      { ...data, waitingCount: 4, waiting: [
        { ...base, ticketId: "a", ref: "APP-1", title: "Sign me", state: "waiting_for_sign_off", label: "waiting for your sign-off", actor: "owner", decisionId: "d1", card: { id: "d1", kind: "sign_off", question: "Merge?", raisedBy: null, raisedAt: "", staleHint: null } },
        { ...base, ticketId: "b", ref: "APP-2", title: "Failed", state: "check_failed_retrying", label: "check failed", stuck: true },
        { ...base, ticketId: "c", ref: "APP-3", title: "Slow", state: "waiting_for_slot", label: "waiting for a check slot", stuck: true, minutes: 90 },
        { ...base, ticketId: "d", ref: "APP-4", title: "Fine", state: "waiting_for_slot", label: "waiting for a check slot" },
      ] },
      { mode: "server", slots: 2, running: 0, rows: [checkRow({ id: "j1", heldBy: "main is red", position: null }), checkRow({ id: "j2", heldBy: "main is red", position: null })] },
    );
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const list = await screen.findByRole("list", { name: "What needs attention" });
    const pills = within(list).getAllByRole("link").map((a) => a.textContent);
    expect(pills).toEqual(["1 for you to answer", "Main is red: 2 checks on hold", "1 with a failed check", "1 not moved for over an hour"]);
    expect(within(list).getByRole("link", { name: /Main is red/ }).getAttribute("href")).toBe("#/merge-queue/c1/checks");
    expect(screen.queryByText(/Nothing needs you/)).toBeNull();
    // The right-hand "waiting to merge" sentence is gone; the Merges tab carries the count.
    expect(screen.queryByText("4 waiting to merge")).toBeNull();
  });

  it("14 checks queued for a busy slot are not 'held': no red banner, no pill (BOS-1262)", async () => {
    const queued = Array.from({ length: 14 }, (_, i) => checkRow({ id: `q${i}`, ticketId: `t${i}`, ref: `APP-${i}`, position: i + 1, heldBy: "all 3 check slots are busy" }));
    const running = [1, 2, 3].map((n) => checkRow({ id: `r${n}`, state: "running", position: null }));
    serve(calm, { mode: "server", slots: 3, running: 3, rows: [...running, ...queued] });
    goTo("#/merge-queue/c1/checks");
    const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("APP-13");
    expect(container.querySelector("[data-main-red]")).toBeNull();
    expect(container.textContent).not.toMatch(/held|Main is red|failing its check/i);
  });

  it("a merge check held for a place in the merge queue says its place as 'next in line' or 'N ahead in line' (BOS-3642)", async () => {
    const held = "waiting for a place in the merge queue";
    const rows = [
      checkRow({ id: "s1", ticketId: "s1", ref: "APP-31", position: null, heldBy: held, seatPlace: 1 }),
      checkRow({ id: "s2", ticketId: "s2", ref: "APP-32", position: null, heldBy: held, seatPlace: 3 }),
    ];
    serve(calm, { mode: "server", slots: 2, running: 0, rows });
    goTo("#/merge-queue/c1/checks");
    const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("APP-32");
    const why = [...container.querySelectorAll("[data-check-wait-why]")].map((n) => n.textContent?.trim());
    expect(why).toEqual(["Waiting for a place in the merge queue (next in line).", "Waiting for a place in the merge queue (2 ahead in line)."]);
    expect(container.textContent).not.toMatch(/seat|train|lane/i);
  });

  it("2 running + 3 waiting (one Background lane) are numbered 3, 4, 5, and the header says the real order (BOS-2507)", async () => {
    // The server's position also counts a waiting merge check (1), which this tab leaves out: the quick ones arrive as 2, 3, 4.
    const rows = [
      checkRow({ id: "r1", ticketId: "r1", ref: "APP-11", state: "running", position: null }),
      checkRow({ id: "r2", ticketId: "r2", ref: "APP-12", state: "running", position: null }),
      checkRow({ id: "m1", ticketId: "m1", ref: "APP-90", kind: "merge", position: 1 }),
      checkRow({ id: "w1", ticketId: "w1", ref: "APP-21", position: 2 }),
      checkRow({ id: "w2", ticketId: "w2", ref: "APP-22", position: 3 }),
      checkRow({ id: "w3", ticketId: "w3", ref: "APP-23", position: 4, lane: "background work: newer ordinary work goes first" }),
    ];
    serve(calm, { mode: "server", slots: 2, running: 2, rows });
    goTo("#/merge-queue/c1/checks");
    const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("APP-23");
    const items = [...container.querySelectorAll("[data-checks-list] article")];
    expect(items.map((a) => a.querySelector(".mq-pos")?.textContent ?? null)).toEqual([null, null, "3", "4", "5"]);
    expect(container.textContent).toContain("running first, then in line order (background work goes after ordinary work)");
  });

  it("main red: only the checks main holds are counted as held (BOS-1262)", async () => {
    const rows = [checkRow({ id: "a", position: 1, heldBy: "all 2 check slots are busy" }), checkRow({ id: "h1", ticketId: "t2", ref: "APP-2", position: null, heldBy: "main is red" }), checkRow({ id: "h2", ticketId: "t3", ref: "APP-3", position: null, heldBy: "main is red" })];
    serve(calm, { mode: "server", slots: 2, running: 0, rows });
    goTo("#/merge-queue/c1/checks");
    const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("APP-3");
    expect(container.querySelector("[data-main-red]")!.textContent).toMatch(/2 checks are held/);
  });

  // R28: only a GitHub-CI hold (no queued check is held by main) still shows the one "main is red" banner, naming the fix.
  it("main red from a hold behind a fix: the banner shows with no held check, naming the fix and linking the update card", async () => {
    const line = { state: "held_behind_fix", held: 3, since: null, fixes: [{ ticketId: "fx", ref: "APP-9", title: "Fix main", stateText: "merged, waiting for the server update", ownerUpdate: true, updateCardId: "card-1" }] };
    serve({ ...calm, line }, noChecks);
    goTo("#/merge-queue/c1/checks");
    const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText(/Merges are held\./);
    expect(container.querySelector("[data-main-red]")!.textContent).toMatch(/3 approved tickets are held until the fix \(APP-9, merged, waiting for the server update\)/);
    goTo("#/merge-queue/c1");
    cleanup();
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const link = await screen.findByRole("link", { name: "Open the update card" });
    expect(link.getAttribute("href")).toBe("#/decisions/card-1");
  });

  it("a pill on the Merges tab moves focus to its target", async () => {
    serve({ ...data, waitingCount: 1, waiting: [{ ...base, ticketId: "a", ref: "APP-1", title: "Sign me", state: "needs_you", label: "stopped: needs you", actor: "owner", decisionId: "d1" }] }, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("link", { name: "1 for you to answer" }));
    expect(document.activeElement?.id).toBe("mq-needs");
    expect(document.getElementById("mq-needs")?.getAttribute("tabindex")).toBe("-1");
  });

  it("Needs you lists only owner rows, with a button for each kind of card", async () => {
    const hold = { id: "d3", kind: "hold", question: "Rotate?", raisedBy: "Jane", raisedAt: "", staleHint: null };
    serve(
      { ...data, waitingCount: 4, waiting: [
        { ...base, ticketId: "a", ref: "APP-1", title: "Sign-off one", state: "waiting_for_sign_off", label: "waiting for your sign-off", actor: "owner", decisionId: "d1", minutes: 100, card: { id: "d1", kind: "sign_off", question: "Merge?", raisedBy: null, raisedAt: "", staleHint: null } },
        { ...base, ticketId: "b", ref: "APP-2", title: "Stopped one", state: "needs_you", label: "stopped: needs you", actor: "owner", decisionId: "d2" },
        { ...base, ticketId: "c", ref: "APP-3", title: "Held one", state: "waiting_for_decision", label: "held by Jane's card", actor: "owner", decisionId: "d3", card: hold },
        { ...base, ticketId: "e", ref: "APP-5", title: "CEO one", state: "needs_you", label: "stopped: the CEO decides", actor: "ceo", decisionId: "d4" },
      ] },
      noChecks,
    );
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const card = await screen.findByRole("region", { name: "Needs you" });
    const items = within(card).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(card).queryByText("CEO one")).toBeNull();
    expect(within(items[0]!).getByRole("link", { name: "Open the sign-off" }).getAttribute("href")).toBe("#/decisions/d1");
    expect(within(items[0]!).getByText("waiting 1h 40m")).toBeTruthy();
    expect(within(items[1]!).getByRole("link", { name: "Open the stopped check" }).getAttribute("href")).toBe("#/decisions/d2");
    expect(within(items[2]!).getByRole("link", { name: "Open Jane's card" }).getAttribute("href")).toBe("#/decisions/d3");
    // The CEO's row keeps its place in the merge order, with its own state word.
    expect(screen.getByText("CEO one", { selector: "a" })).toBeTruthy();
  });

  it("waiting rows carry a place number and one state word", async () => {
    serve({ ...data, waitingCount: 2, waiting: [{ ...base, ticketId: "a", ref: "APP-1", title: "First", state: "waiting_for_slot", label: "waiting for a check slot" }, { ...base, ticketId: "b", ref: "APP-2", title: "Second", state: "waiting_host", label: "waiting for the host" }] }, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("First");
    const rows = document.querySelectorAll("article[data-state-word]");
    expect([...rows].map((r) => [r.querySelector(".mq-pos")?.textContent, r.getAttribute("data-state-word")])).toEqual([["2", "Waiting"], ["3", "Held"]]); // BOS-2508: the shared fixture has one merge running, so the line starts at 2
    expect(rows[0]!.textContent).toContain("waiting 10m");
  });

  // BOS-2508: Running now is unnumbered, so with 3 running the 3 waiting merges are 4, 5, 6 and the last equals the tab count.
  it("numbers waiting merges from the running count + 1", async () => {
    const run = (n: number) => ({ ticketId: `r${n}`, ref: `APP-${n}`, title: `Running ${n}`, minutes: 2, slot: n, state: "running", label: "checking", stuck: false, ranOn: "company runner" });
    const lined = (n: number) => ({ ...base, ticketId: `w${n}`, ref: `APP-${10 + n}`, title: `Waiting ${n}`, state: "waiting_for_check_capacity", label: "waiting for a check slot" });
    serve({ ...data, running: [run(1), run(2), run(3)], waitingCount: 3, lineCount: 6, waiting: [lined(1), lined(2), lined(3)] } as never, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("Waiting 1");
    const rows = document.querySelectorAll("article[data-state-word]");
    expect([...rows].map((r) => r.querySelector(".mq-pos")?.textContent)).toEqual(["4", "5", "6"]);
    // The running rows carry no number.
    expect(document.querySelectorAll(".mq-pos")).toHaveLength(3);
  });

  it("tabs show counts, amber when something needs you or main is red", async () => {
    serve(
      { ...data, waitingCount: 3, lineCount: 4, waiting: [{ ...base, ticketId: "a", ref: "APP-1", title: "Sign me", state: "needs_you", label: "stopped: needs you", actor: "owner", decisionId: "d1" }] },
      { mode: "server", slots: 2, running: 1, rows: [checkRow({ state: "running", position: null }), checkRow({ id: "j2", heldBy: "main is red", position: null })] },
    );
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const merges = await screen.findByRole("tab", { name: /Merges/ });
    await waitFor(() => expect(within(screen.getByRole("tab", { name: /Quick checks/ })).getByText("2")).toBeTruthy());
    // The badge counts every merge on the tab: 3 waiting + 1 running (BOS-1287), the server's lineCount (R43).
    expect(within(merges).getByText("4").className).toContain("warn");
    expect(within(merges).getByLabelText("4 in the merge queue")).toBeTruthy();
    expect(within(screen.getByRole("tab", { name: /Quick checks/ })).getByText("2").className).toContain("warn");
  });

  it("the Quick checks tab lists and counts only quick checks; merge checks stay on the Merges tab (BOS-1800)", async () => {
    goTo("#/merge-queue/c1/checks");
    serve(calm, { mode: "server", slots: 3, running: 2, rows: [checkRow({ id: "m1", ticketId: "tm", ref: "APP-70", kind: "merge", state: "running", position: null }), checkRow({ id: "q1", ticketId: "tq", ref: "APP-71", state: "running", position: null })] });
    const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("APP-71");
    expect(screen.queryByText("APP-70")).toBeNull();
    expect(container.querySelectorAll("[data-check-state]").length).toBe(1);
    expect(within(screen.getByRole("tab", { name: /Quick checks/ })).getByText("1")).toBeTruthy();
    expect(container.textContent).toContain("2 of 3 check slots busy, shared with merge checks");
  });

  // BOS-1800 item 4: each cause of a stop is told apart, on both tabs, from the server's own line state.
  it("a server update waiting for running checks says so, with the count, on both tabs, and never says main is red", async () => {
    const line = { state: "paused", reason: "a server update", since: "2026-11-17T08:52:00Z", until: "2026-11-17T11:52:00Z", inUse: 3, slots: 5 };
    // BOS-4330: only an update that starts by itself "waits for the checks"; each other kind says what it waits for.
    const cases: [endsBy: string | undefined, words: string][] = [
      ["go-ahead", "A server update is waiting for these 3 running checks to finish; no new merges start until it's done."],
      ["if-memory", "A server update is waiting for the machine to report enough free memory."],
      ["by-hand", "A server update is applied by hand, from its to-do in Decisions."],
      [undefined, "A server update is under way. No new merge starts until it is done."],
    ];
    for (const hash of ["#/merge-queue/c1", "#/merge-queue/c1/checks"]) {
      for (const [endsBy, words] of cases) {
        goTo(hash);
        serve({ ...calm, line: { ...line, ...(endsBy ? { endsBy } : {}) } }, noChecks);
        const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
        await waitFor(() => expect(container.querySelector("[data-merge-paused]")).not.toBeNull());
        const text = container.textContent ?? "";
        expect(text).toContain(words);
        expect(text).not.toMatch(/Main is red|Main is failing/);
        cleanup();
      }
    }
  });

  it("a hold behind a fix never says main is red, and real red is the only 'Main is failing' wording", async () => {
    const line = { state: "held_behind_fix", held: 2, since: null, fixes: [{ ticketId: "fx", ref: "APP-9", title: "Fix", stateText: "merged, waiting for the server update", ownerUpdate: false }] };
    goTo("#/merge-queue/c1/checks");
    serve({ ...calm, line }, noChecks);
    const { container } = render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText(/Merges are held\./);
    expect(container.textContent).not.toMatch(/Main is red|Main is failing/);
  });

  it("tab counts are not amber when all is calm", async () => {
    serve({ ...calm, waitingCount: 2 }, { mode: "server", slots: 2, running: 0, rows: [checkRow({})] });
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const checks = await screen.findByRole("tab", { name: /Quick checks/ });
    await waitFor(() => expect(within(checks).getByText("1")).toBeTruthy());
    expect(within(checks).getByText("1").className).not.toContain("warn");
    expect(within(screen.getByRole("tab", { name: /Merges/ })).getByText("2").className).not.toContain("warn");
  });

  it("the Queued checks tab says main is red once, naming the fixing ticket, and rows don't repeat it", async () => {
    goTo("#/merge-queue/c1/checks");
    serve(calm, { mode: "server", slots: 2, running: 1, rows: [checkRow({ id: "j0", ticketId: "fx", ref: "FRN-232", title: "Fix main", state: "running", fixesMain: true, position: null }), checkRow({ id: "j1", heldBy: "main is red", position: null }), checkRow({ id: "j2", ticketId: "t2", ref: "APP-2", heldBy: "main is red", position: null })] });
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const banner = await screen.findByText(/Main is failing its check, so new checks wait\./, { selector: "strong" });
    const box = banner.parentElement!;
    expect(box.textContent).toContain("2 checks are held until the fix (FRN-232) merges. Checks that fix main still run.");
    expect(within(box).getByRole("link", { name: "FRN-232" }).getAttribute("href")).toBe("#/tickets/fx");
    expect(screen.queryByText(/Held: main is red/)).toBeNull();
    expect(screen.getAllByText("fixes main")).toHaveLength(1);
    expect(screen.getAllByText("for 22m")).toHaveLength(3);
    expect(screen.getByRole("tabpanel").id).toBe("mq-panel-checks");
  });

  it("the banner ends 'until main is fixed' when no fixing check is queued", async () => {
    goTo("#/merge-queue/c1/checks");
    serve(calm, { mode: "server", slots: 2, running: 0, rows: [checkRow({ heldBy: "main is red", position: null })] });
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const banner = await screen.findByText(/Main is failing its check/, { selector: "strong" });
    expect(banner.parentElement!.textContent).toContain("1 check is held until main is fixed. Checks that fix main still run.");
  });

  it("an empty Queued checks tab explains itself and counts free slots", async () => {
    goTo("#/merge-queue/c1/checks");
    serve(calm, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const empty = await screen.findByText("No quick checks queued.");
    expect(empty.parentElement!.textContent).toBe("No quick checks queued. When an agent asks for a quick check, it shows here until it finishes. Merge checks are on the Merges tab. Both slots are free.");
    expect(screen.queryByText(/Main is failing/)).toBeNull();
  });

  it("free-slot wording names the count when there are three slots", async () => {
    goTo("#/merge-queue/c1/checks");
    const wording = async (slots: number, running: number) => {
      serve(calm, { mode: "server", slots, running, rows: [] });
      render(<MergeQueue companies={[company]} companyId="c1" />);
      const empty = await screen.findByText("No quick checks queued.");
      const text = empty.parentElement!.textContent!;
      cleanup();
      return text.replace(/^.*Merges tab\. /, "");
    };
    expect(await wording(3, 0)).toBe("All 3 slots are free.");
    expect(await wording(3, 2)).toBe("1 of 3 slots are free.");
    expect(await wording(3, 1)).toBe("2 of 3 slots are free.");
    expect(await wording(3, 3)).toBe("Merge checks are using all 3 slots.");
    expect(await wording(1, 1)).toBe("A merge check is using the slot.");
    expect(await wording(1, 0)).toBe("The slot is free.");
  });

  it("a Needs you row with no card gets an Open ticket button to the ticket", async () => {
    serve({ ...data, waitingCount: 1, waiting: [{ ...base, ticketId: "z", ref: "APP-7", title: "No card", state: "needs_you", label: "stopped: needs you", actor: "owner", decisionId: null }] }, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const card = await screen.findByRole("region", { name: "Needs you" });
    expect(within(card).getByRole("link", { name: "Open ticket" }).getAttribute("href")).toBe("#/tickets/z");
  });

  it("arrow keys move between the tabs and keep the tab in the address", async () => {
    serve(calm, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const merges = await screen.findByRole("tab", { name: /Merges/ });
    expect(merges.getAttribute("aria-selected")).toBe("true");
    expect(merges.getAttribute("aria-controls")).toBe("mq-panel-merges");
    expect(screen.getByRole("tab", { name: /Quick checks/ }).getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(merges, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByRole("tab", { name: /Quick checks/ }).getAttribute("aria-selected")).toBe("true"));
    expect(window.location.hash).toBe("#/merge-queue/c1/checks");
    expect(document.activeElement?.id).toBe("mq-tab-checks");
    fireEvent.keyDown(screen.getByRole("tab", { name: /Quick checks/ }), { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByRole("tab", { name: /Merges/ }).getAttribute("aria-selected")).toBe("true"));
    expect(window.location.hash).toBe("#/merge-queue/c1");
  });

  it("recently finished folds after three, with a Show more button", async () => {
    const recent = [1, 2, 3, 4, 5].map((n) => ({ ticketId: `r${n}`, ref: `APP-${n}`, title: `Done ${n}`, result: "merged", detail: "merged", at: new Date().toISOString() }));
    serve({ ...calm, recent }, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("Done 1");
    expect(screen.queryByText("Done 4")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getByText("Done 5")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
  });

  it("draws the title and tabs before the data arrives", () => {
    // An answer that never comes is what makes the loader visible, but it must not outlive the test: `api` shares one
    // read per path while it is in flight (shared-get.ts), so a promise left hanging wedged every later read of the
    // same path and the next tests sat on "Loading the merge queue" (BOS-2532 found this). Settle it when the test ends.
    let release!: () => void;
    const held = new Promise<Response>((r) => (release = () => r(json(calm))));
    vi.stubGlobal("fetch", vi.fn(() => held));
    const { unmount } = render(<MergeQueue companies={[company]} companyId="c1" />);
    expect(screen.getByRole("heading", { name: "Merge queue" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Merges" })).toBeTruthy();
    // The shared loader stays mounted (silent for the first second).
    expect(screen.getByRole("status")).toBeTruthy();
    unmount();
    release();
  });
});

// BOS-2532 (G2, from BOS-2524): the four figures the owner saw wrong on 24 Nov, each counted over a different set from
// the rows under it, now pinned against the real shape so they cannot drift again. The fixes are BOS-2505 (the line's
// estimate), BOS-2507 (Quick checks numbers), BOS-2508 (Merges numbers, "N ahead") and BOS-2525 (the swap's "N of M").
describe("owner figures over the rows shown (BOS-2532, G2)", () => {
  afterEach(() => goTo(""));

  it("Merges tab: the 3 waiting rows are numbered by their place in line (4, 5, 6) after the 3 running (BOS-2508)", async () => {
    const running = [1, 2, 3].map((n) => ({ ticketId: `r${n}`, ref: `APP-9${n}`, title: `Running ${n}`, phase: "checking", startedAt: new Date(Date.now() - 5 * 60_000).toISOString(), startedBy: "Boss Man", minutes: 5, what: "merge_check", slot: n, overLimit: false }));
    const waiting = [1, 2, 3].map((n) => ({ ...base, ticketId: `w${n}`, ref: `APP-2${n}`, title: `Waiting ${n}`, state: "waiting_for_slot", label: "waiting for a check slot" }));
    const view = { ...calm, running, waiting, waitingCount: waiting.length, lineCount: running.length + waiting.length };
    serve(view, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("Waiting 1");
    const tab = screen.getByRole("tab", { name: /Merges/ });
    const count = tab.querySelector(".tab-count")!;
    expect({ value: count.textContent, label: count.getAttribute("aria-label") }).toEqual({ value: "6", label: "6 in the merge queue" });
    // BOS-2508 numbers each waiting row by its place in the whole line, so with 3 running the 3 waiting rows read 4, 5, 6
    // (not 1, 2, 3 over a 6-row line). The running rows carry no number.
    const rows = [...document.querySelectorAll('#mq-panel-merges article')];
    const numbers = rows.map((a) => a.querySelector(".mq-pos")?.textContent ?? null).filter((v) => v !== null);
    expect(numbers).toEqual(["4", "5", "6"]);
  });

  it("Quick checks tab: with 2 running, the waiting quick checks are numbered 3, 4, 5 and the badge matches the list", async () => {
    const rows = [
      checkRow({ id: "r1", ticketId: "r1", ref: "APP-11", state: "running", position: null }),
      checkRow({ id: "r2", ticketId: "r2", ref: "APP-12", state: "running", position: null }),
      checkRow({ id: "m1", ticketId: "m1", ref: "APP-90", kind: "merge", position: 1 }),
      checkRow({ id: "w1", ticketId: "w1", ref: "APP-21", position: 2 }),
      checkRow({ id: "w2", ticketId: "w2", ref: "APP-22", position: 3 }),
      checkRow({ id: "w3", ticketId: "w3", ref: "APP-23", position: 4 }),
    ];
    serve(calm, { mode: "server", slots: 2, running: 2, rows });
    goTo("#/merge-queue/c1/checks");
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("APP-23");
    const items = [...document.querySelectorAll("[data-checks-list] article")];
    const numbers = items.map((a) => a.querySelector(".mq-pos")?.textContent ?? null);
    expect(numbers).toEqual([null, null, "3", "4", "5"]);
    const badge = screen.getByRole("tab", { name: /Quick checks/ }).querySelector(".tab-count")!;
    expect(badge.textContent).toBe(String(items.length));
    expect(badge.textContent).toBe(numbers.filter((v) => v !== null).at(-1));
  });

  it("the merge queue's estimate is the one figure on the Merges tab, and comes with a time only when the server gives one", async () => {
    const at = new Date(Date.now() + 25 * 60_000).toISOString();
    const line = { state: "over_capacity", waiting: 3, inQueue: 3, etaMinutes: 25, etaAt: at, lastLandedAt: null, advice: null };
    serve({ ...calm, waitingCount: 3, waiting: [1, 2, 3].map((n) => ({ ...base, ticketId: `w${n}`, ref: `APP-2${n}`, title: `Waiting ${n}`, state: "waiting_for_slot", label: "waiting for a check slot" })), line, clearAt: at }, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const estimate = await screen.findByText(/Everything in the line is expected to have landed by about/);
    // The tab's estimate is the server's one clearAt, said as a clock time; the banner and the page share it (BOS-2505).
    expect(estimate.getAttribute("data-clear-at")).toBe(at);
    expect(estimate.textContent).toContain(new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));
  });

  it("BOS-3477: the time says which tickets it covers and that the rest of the line has none yet", async () => {
    const at = new Date(Date.now() + 25 * 60_000).toISOString();
    const line = { state: "over_capacity", waiting: 3, inQueue: 10, covered: 3, etaMinutes: 25, etaAt: at, lastLandedAt: null, advice: null };
    serve({ ...calm, waitingCount: 3, lineCount: 10, waiting: [1, 2, 3].map((n) => ({ ...base, ticketId: `w${n}`, ref: `APP-2${n}`, title: `Waiting ${n}`, state: "waiting_for_slot", label: "waiting for a check slot" })), line, clearAt: at, clearTickets: [1, 2, 3].map((n) => ({ ticketId: `w${n}`, ref: `APP-2${n}` })) }, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const estimate = await screen.findByText(/are expected to have landed by about/);
    expect(estimate.textContent).toContain("The 3 Boss Man is checking or merging are expected");
    expect(estimate.textContent).toContain("The other 7 are still in review or with an agent or you, so no time for those yet.");
  });

  it("BOS-3477: after estimates that were far off the page gives no time, only the plain verdict", async () => {
    const at = new Date(Date.now() + 25 * 60_000).toISOString();
    const line = { state: "over_capacity", waiting: 3, inQueue: 3, covered: 3, unreliable: { count: 10, avgGapMin: 23 }, etaMinutes: null, etaAt: null, lastLandedAt: null, advice: null };
    serve({ ...calm, waitingCount: 3, waiting: [1, 2, 3].map((n) => ({ ...base, ticketId: `w${n}`, ref: `APP-2${n}`, title: `Waiting ${n}`, state: "waiting_for_slot", label: "waiting for a check slot" })), line, clearAt: at, estimateUnreliable: { count: 10, avgGapMin: 23 } }, noChecks);
    render(<MergeQueue companies={[company]} companyId="c1" />);
    const verdict = await screen.findByText("No reliable estimate yet: the last 10 were off by 23 min on average.");
    expect(verdict.getAttribute("data-clear-at")).toBeNull();
    expect(screen.queryByText(/expected to have landed/)).toBeNull();
  });
});
