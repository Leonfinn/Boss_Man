// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfDeploy, TrialLines } from "../src/pages/Settings";
import { RUNNER_APPROVED_REPLY } from "../src/pages/settings/updates";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

const view = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  pending: false,
  status: null,
  available: { tip: "bbbbbbb2", deployed: "aaaaaaa1", checkedAt: "2026-11-09T06:00:00.000Z", commits: [] },
  deployer: { reportedAt: "2026-11-09T06:00:00.000Z", late: false },
  trial: null,
  deployWait: null,
  ...over,
});

describe("Settings → Updates shows the runner trial and rate-limit wait from the real time (BOS-953)", () => {
  it("says the runner update is needed during the trial, without naming the trial's end again (BOS-3079, BOS-3240)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T15:27:00Z"));
    const runnerUpdate = { state: "needed", words: "Runner update needed: BOS-7 changes what the runners are built from.", tickets: ["BOS-7"] };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/api/self-deploy") ? json(view({ trial: { endsAt: "2026-11-09T15:33:00Z", seconds: 900 }, runnerUpdate })) : json([]))));
    render(<SelfDeploy go={() => {}} />);
    const line = await screen.findByTestId("runner-trial");
    expect(line.textContent).toBe("Runner update needed: BOS-7. Press Build and update runners now to queue it for when the trial ends, or Boss Man raises a card for it then.");
    expect(line.textContent).not.toMatch(/\bif\b|optional|\bmay\b|might/i);
    // The trial's end is named once, by the status box's own sentence; this line doesn't repeat the clock time.
    expect(line.textContent).not.toContain("in about 6 minutes");
    expect(line.textContent).not.toMatch(/\d{1,2}[:.]\d{2}/);
    expect(line.className).toContain("muted");
    // And the box itself says "you don't need to do anything" once.
    expect(screen.getByTestId("update-status").textContent).toContain("You don't need to do anything.");
  });

  it("drops the trial line once the end time has passed, by itself, without a new poll", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-11-09T15:32:00Z"));
    const runnerUpdate = { state: "not_needed", words: "Runners are up to date.", tickets: ["BOS-8"] };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/api/self-deploy") ? json(view({ trial: { endsAt: "2026-11-09T15:33:00Z", seconds: 900 }, runnerUpdate })) : json([]))));
    render(<SelfDeploy go={() => {}} />);
    expect(await screen.findByTestId("runner-trial")).toBeTruthy();
    // The clock ticks past the end with no further request: the line goes.
    vi.setSystemTime(new Date("2026-11-09T15:33:05Z"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.queryByTestId("runner-trial")).toBeNull();
  });

  // BOS-3240: the banner gives the server's one answer (BOS-1648), never "if its build changed how the runners work".
  it("says exactly one of needed, not needed or can't tell, from the server's runner answer", () => {
    const now = Date.parse("2026-11-09T15:27:00Z");
    const trial = { endsAt: "2026-11-09T15:33:00Z" };
    const line = () => screen.getByTestId("runner-trial").textContent ?? "";
    const { rerender } = render(<TrialLines trial={trial} now={now} runnerUpdate={{ state: "needed", words: "x", tickets: ["BOS-7", "BOS-9"] }} />);
    expect(line()).toBe("Runner update needed: BOS-7, BOS-9. Press Build and update runners now to queue it for when the trial ends, or Boss Man raises a card for it then.");
    rerender(<TrialLines trial={trial} now={now} runnerUpdate={{ state: "not_needed", words: "x", tickets: ["BOS-8", "BOS-10"] }} />);
    expect(line()).toBe("No runner update needed: the changes in this update (BOS-8, BOS-10) are server-only.");
    rerender(<TrialLines trial={trial} now={now} runnerUpdate={{ state: "not_needed", words: "x", tickets: [] }} />);
    expect(line()).toBe("No runner update needed: the runners were already built from a version that has everything this one runs.");
    const cantTell = "Boss Man can't tell whether a runner update is needed, because the runners haven't said which version their image was built from. Press Build and update runners once.";
    rerender(<TrialLines trial={trial} now={now} runnerUpdate={{ state: "unknown", words: cantTell, tickets: [] }} />);
    expect(line()).toBe(cantTell);
    // More than 10 tickets: the first 10 and a count, as the server's own words do.
    const many = Array.from({ length: 12 }, (_, i) => `BOS-${i + 1}`);
    rerender(<TrialLines trial={trial} now={now} runnerUpdate={{ state: "needed", words: "x", tickets: many }} />);
    expect(line()).toContain("BOS-10 and 2 more.");
    // No runner on this install: nothing to say about a runner update, so no line at all.
    rerender(<TrialLines trial={trial} now={now} runnerUpdate={null} />);
    expect(screen.queryByTestId("runner-trial")).toBeNull();
  });

  it("counts the rate-limit wait down and says you can deploy now once it is over", () => {
    const now = Date.parse("2026-11-09T15:27:00Z");
    const { rerender } = render(<TrialLines trial={null} wait={{ until: "2026-11-09T15:31:00Z" }} now={now} />);
    const line = screen.getByTestId("deploy-wait");
    expect(line.textContent).toContain("You can deploy again from");
    expect(line.textContent).toContain("in about 4 minutes");
    expect(line.className).toContain("error");
    // Twelve minutes later, still the same wait info from the server: the line now says the owner can deploy.
    rerender(<TrialLines trial={null} wait={{ until: "2026-11-09T15:31:00Z" }} now={Date.parse("2026-11-09T15:39:00Z")} />);
    expect(screen.getByTestId("deploy-wait").textContent).toBe("You can deploy now.");
    expect(screen.getByTestId("deploy-wait").className).toContain("muted");
  });

  // BOS-2672: the time is said once, by the status box; the press's reply only points at it (26 Nov 11:45 showed it twice).
  it("says the runner update is queued when Build and update runners is pressed during the trial, and gives its time once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T15:27:00Z"));
    let queued = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/api/self-deploy")) return json(view({ trial: { endsAt: "2026-11-09T15:33:00Z", seconds: 900 }, ...(queued ? { runnerQueue: { pressedAt: "2026-11-09T15:27:00Z", startsAt: "2026-11-09T15:33:00Z", why: "the server update's 15-minute trial" } } : {}) }));
        if (url.includes("/update-runners") && init?.method === "POST") {
          queued = true;
          return json({ queued: true, startsAt: "2026-11-09T15:33:00Z", message: "Runners will update at 15:33, when this server update's 15-minute trial ends. You don't need to press again.", note: null });
        }
        return json([]);
      }),
    );
    const go = vi.fn();
    render(<SelfDeploy go={go} />);
    (await screen.findByRole("button", { name: "Build and update runners" })).click();
    expect(await screen.findByText("Runner update queued; the status above says when it starts.")).toBeTruthy();
    // BOS-3079: the queued line says it starts by itself when the trial ends; the trial's end is named once, in the box.
    await screen.findByText(/starts by itself when the trial ends/);
    expect(screen.getAllByText(/starts by itself when the trial ends/)).toHaveLength(1);
    // A queued press stays on the Settings page: there is no card to go to.
    expect(go).not.toHaveBeenCalled();
  });
});

// BOS-2859: "I have already approved it by pressing the button". A press that goes ahead now is the approval: the page
// stays on Updates, says it started, and the status box (reloaded) shows its progress. No jump to Decisions.
describe("Build and update runners is the approval: no jump to Decisions (BOS-2859)", () => {
  const routes = (reply: unknown) => {
    const polls = { selfDeploy: 0 };
    const fetch = stubFetchByUrl({
      "/api/self-deploy": () => {
        polls.selfDeploy += 1;
        return view({ available: { tip: "aaaaaaa1", deployed: "aaaaaaa1", checkedAt: "2026-11-27T15:00:00.000Z", commits: [] } });
      },
      "/api/self-deploy/update-runners": reply,
      "/api/self-deploy/history*": [],
      "/api/self-deploy/wait": null,
      "/api/maintenance": { on: false },
      "/api/maintenance/history*": [],
      "/api/runner-report": { live: [], update: null },
      "/api/release-watch": { active: false },
    });
    return { fetch, polls };
  };

  it("stays on Updates and says the runner update started, reloading the status box", async () => {
    const { fetch, polls } = routes({ approved: true, decisionId: "11111111-1111-4111-8111-111111111111", note: null });
    const go = vi.fn();
    render(<SelfDeploy go={go} />);
    const button = await screen.findByRole("button", { name: "Build and update runners" });
    const before = polls.selfDeploy;
    button.click();
    expect(await screen.findByText(RUNNER_APPROVED_REPLY)).toBeTruthy();
    expect(go).not.toHaveBeenCalled();
    expect(fetch.stub.calls).toContain("POST /api/self-deploy/update-runners");
    // Read again after the press, so the box moves on to "waiting for the host" / "Building" without waiting for the poll.
    await vi.waitFor(() => expect(polls.selfDeploy).toBeGreaterThan(before));
  });

  it("when the approval is refused, says why and that the card is in Decisions, still without leaving the page", async () => {
    routes({ approved: false, decisionId: "11111111-1111-4111-8111-111111111111", message: "The server deploy has not succeeded, so the runners are not updated.", note: null });
    const go = vi.fn();
    render(<SelfDeploy go={go} />);
    (await screen.findByRole("button", { name: "Build and update runners" })).click();
    expect(await screen.findByText("The server deploy has not succeeded, so the runners are not updated. Its card is in Decisions.")).toBeTruthy();
    expect(go).not.toHaveBeenCalled();
  });
});

describe("Settings → Updates says what holds the runner update (BOS-1086)", () => {
  const now = Date.parse("2026-11-10T17:00:00Z");
  // BOS-2672: a wrap-up tied to the runner update already names it and its time in the box, so the box's own line is left out.
  it("leaves the runner line out when the wrap-up line already names the runner update", () => {
    const { container } = render(<TrialLines trial={{ endsAt: "2026-11-10T17:04:00Z" }} wait={null} now={now} queue={{ startsAt: "2026-11-10T17:04:00Z", why: "the trial" }} cancelled={{ why: "An older queued update was cancelled." }} wrapNamesRunner />);
    expect(container.textContent).not.toMatch(/Runners will update at|runner update is queued|starts by itself when the trial ends/);
    expect(container.textContent).toContain("An older queued update was cancelled.");
  });
  it("says a queued runner update starts by itself when the trial ends, without repeating its time", () => {
    render(<TrialLines trial={{ endsAt: "2026-11-10T17:04:00Z" }} wait={null} now={now} queue={{ startsAt: "2026-11-10T17:04:00Z", why: "the trial" }} />);
    const line = screen.getByTestId("runner-trial");
    expect(line.textContent).toContain("starts by itself when the trial ends");
    expect(line.textContent).not.toContain("Runners will update at");
    expect(line.className).toContain("muted");
  });

  it("names the other hold when the queued update waits for something besides the trial", () => {
    render(<TrialLines trial={null} wait={null} now={now} queue={{ startsAt: null, why: "a server update is running now, so the runners can't be updated until it finishes." }} />);
    expect(screen.getByTestId("runner-queue").textContent).toContain("waiting for a server update is running now");
  });

  // BOS-4751: a queued runner update that something lasting blocks cannot start when the trial ends. The panel names the
  // blocker (with the ticket that must go live first) and says nothing needs pressing, even while the trial is running.
  it("shows a lasting blocker during the trial instead of the trial countdown, with no action needed", () => {
    const blocked = "waiting for BOS-1717 to go live: it fixes the runner update itself, so the runners can't be updated yet.";
    render(<TrialLines trial={{ endsAt: "2026-11-10T17:04:00Z" }} wait={null} now={now} queue={{ startsAt: "2026-11-10T17:04:00Z", why: blocked, blocked }} />);
    const line = screen.getByTestId("runner-queue-blocked");
    expect(line.textContent).toContain("Waiting for BOS-1717 to go live");
    expect(line.textContent).toContain("You don't need to do anything for the runner update");
    expect(line.textContent).toContain("you may be asked to approve it");
    expect(screen.queryByTestId("runner-trial")).toBeNull();
    expect(screen.queryByTestId("runner-queue")).toBeNull();
  });

  it("shows a deploy held behind the runner update and a cancelled queue with its reason", () => {
    render(<TrialLines trial={null} wait={null} now={now} held={{ commit: "cccccccc1234" }} cancelled={{ why: "The server update was switched back, so the runner update you queued was cancelled." }} />);
    expect(screen.getByTestId("deploy-held").textContent).toContain("waits for the runner update to finish");
    expect(screen.getByTestId("queue-cancelled").textContent).toContain("switched back");
  });

  it("offers Cancel queued runner update only while one is queued, and posts the cancel", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") calls.push(url);
        if (url.endsWith("/api/self-deploy")) return json(view({ runnerQueue: { pressedAt: "2026-11-10T17:00:00Z", startsAt: null, why: "the host's wait" } }));
        return json([]);
      }),
    );
    render(<SelfDeploy go={() => {}} />);
    (await screen.findByRole("button", { name: "Cancel queued runner update" })).click();
    expect(await screen.findByText("The queued runner update is cancelled.")).toBeTruthy();
    expect(calls.some((u) => u.endsWith("/api/self-deploy/cancel-runner-queue"))).toBe(true);
  });
});
