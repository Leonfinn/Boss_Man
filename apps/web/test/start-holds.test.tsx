// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTryWords, resumeFailWords, startHoldAction, startHoldBar, startHoldButton, startHoldFull, startHoldHref, startHoldShort, startHoldTone, startPromise, type StartHold } from "@boss-man/shared";
import type { BoardTicket, Company } from "../src/api";
import { StartBlockBar, type StartBlock } from "../src/components/StartBlock";
import { StartHoldAction } from "../src/components/StartHoldAction";
import { TicketActivity } from "../src/components/TicketActivity";
import { healthLines } from "../src/components/DashboardPanels";
import { TicketCard } from "../src/pages/Board";
import { Dashboard } from "../src/pages/Dashboard";
import { Setup } from "../src/pages/Setup";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const fence = (extra: Partial<StartHold> = {}): StartHold => ({ code: "fence", companyName: "App Co", ...extra });

describe("Soo's wording fixes for the shared holds", () => {
  const base = { agentName: "CEO", companyName: "App Co" };
  it("capitalises {who} only at the start of the sentence", () => {
    expect(startHoldFull({ ...base, code: "share", variant: "firm" })).toBe("App Co has no share of the account that pays for the CEO, so this can't start.");
    expect(startHoldFull({ ...base, code: "share", until: ", at 07:00 UTC" })).toBe("App Co has used its share of the account that pays for the CEO. This starts when there is room again, at 07:00 UTC.");
    expect(startHoldFull({ ...base, code: "account" })).toBe("The CEO can't start this yet: there is no working account to pay for the work.");
  });

  it("words a budget limit with and without a reset time", () => {
    expect(startHoldFull({ ...base, code: "budget" })).toBe("A spending limit has been reached. This starts when you raise it.");
    expect(startHoldFull({ ...base, code: "budget", variant: "reset", until: " at 07:00 UTC" })).toBe("A spending limit has been reached. This starts when you raise it, or when it resets at 07:00 UTC.");
  });

  it("does not call the next try a reset when no reset time is known for a used-up account", () => {
    expect(startHoldFull({ ...base, code: "used_up", variant: "noReset", until: " at 14:00 UTC" })).toBe("The account that pays for the CEO has little or no usage left for now. Boss Man tries again at 14:00 UTC.");
    expect(startHoldFull({ ...base, code: "used_up", until: ", at 14:00 UTC" })).toBe("The account that pays for the CEO has little or no usage left for now. This starts when it resets, at 14:00 UTC.");
  });

  it("words the queue wait by which limits are over", () => {
    expect(startHoldShort({ ...base, code: "queue" })).toBe("Waiting: queue is long");
    expect(startHoldFull({ ...base, code: "queue" })).toBe("Finished work is still waiting to be checked or merged. This starts when that queue is shorter.");
    expect(startHoldShort({ ...base, code: "queue", variant: "ownerQueue" })).toBe("Waiting: items need you");
    expect(startHoldFull({ ...base, code: "queue", variant: "ownerQueue" })).toBe("You set new tasks to wait while this many items need your answer. This starts when fewer are waiting.");
    expect(startHoldShort({ ...base, code: "queue", variant: "ownerQueueBoth" })).toBe("Waiting: items need you");
    expect(startHoldFull({ ...base, code: "queue", variant: "ownerQueueBoth" })).toBe("New tasks wait because items need your answer and finished work is still waiting to be checked or merged. This starts when both queues are shorter.");
  });
});

describe("Claude Code isn't installed (BOS-5077, Soo's section H)", () => {
  const base = { agentName: "CEO", companyName: "App Co" };
  const at = Date.parse("2026-12-29T10:00:00Z"); // test-clock-ok: fixed "now" argument passed into the wording helper, never compared with the clock
  const next = new Date(at + 5 * 60_000).toISOString();
  const claude = (extra: Partial<StartHold> = {}): StartHold => ({ code: "claude_code", ...base, ...extra });

  it("words another try due, trying now, and gave up, with the specific reason, timing and count", () => {
    const wait = claude({ kind: "network", attempt: 1, nextTryAt: next });
    expect(startHoldShort(wait)).toBe("Waiting for Claude Code");
    expect(startHoldFull(wait, undefined, at)).toBe(
      "The CEO can't start this yet: Claude Code, the program the CEO runs on, isn't installed. The download failed. Check that this machine can reach the internet. Boss Man tries again in 5 minutes. This starts by itself once it is installed.",
    );
    expect(startHoldFull(claude({ nextTryAt: new Date(at + 60_000).toISOString() }), undefined, at)).toContain("Boss Man tries again in 1 minute.");
    expect(startHoldFull(claude({ nextTryAt: new Date(at + 20_000).toISOString() }), undefined, at)).toContain("Boss Man tries again in less than a minute.");
    // The cause is left out when it isn't known.
    expect(startHoldFull(claude({ nextTryAt: next }), undefined, at)).not.toContain(". .");
    expect(startHoldFull(claude({ nextTryAt: next }), undefined, at)).toContain("isn't installed. Boss Man tries again in 5 minutes.");
    expect(startHoldButton(wait)).toBe("Try again now");
    expect(startHoldTone(wait)).toBe("wait");
    expect(startHoldBar(wait, "c1")).toBeNull();

    const installing = claude({ variant: "installing", kind: "error", attempt: 2, nextTryAt: next });
    expect(startHoldShort(installing)).toBe("Installing Claude Code");
    expect(startHoldFull(installing, undefined, at)).toBe(
      "Boss Man is installing Claude Code, the program the CEO runs on. This can take up to 15 minutes. This starts by itself afterwards.",
    );
    expect(startHoldButton(installing)).toBeNull();

    const gaveUp = claude({ variant: "gaveUp", kind: "memory", attempt: 5, nextTryAt: next });
    expect(startHoldShort(gaveUp)).toBe("Not started: Claude Code missing");
    expect(startHoldFull(gaveUp, undefined, at)).toBe(
      "The CEO can't start this yet: Claude Code, the program the CEO runs on, isn't installed. The install ran out of memory. Boss Man tried 5 times and has stopped. Press Try again. This starts by itself once it is installed.",
    );
    expect(startHoldButton(gaveUp)).toBe("Try again");
    expect(startHoldTone(gaveUp)).toBe("act");
    expect(startHoldBar(gaveUp, "c1")?.heading).toBe("Your agents can't start yet.");
    expect(startHoldBar(gaveUp, "c1")?.text).toBe(" Claude Code, the program they run on, isn't installed.");
    expect(startHoldBar({ ...gaveUp, otherPrograms: true }, "c1")?.heading).toBe("Some of your agents can't start yet.");
    expect(startHoldBar({ ...gaveUp, otherPrograms: true }, "c1")?.text).toBe(" Claude Code, the program they run on, isn't installed. Agents on other programs carry on.");
    expect(startHoldBar(gaveUp, "c1")?.button).toBe("Try again");

    // Attempt 1 leaves the count out; the missing-image installer hint follows "Press Try again."
    const installer = claude({ variant: "gaveUp", kind: "installer", attempt: 1 });
    const text = startHoldFull(installer, undefined, at);
    expect(text).toContain("The installer couldn't start. Press Try again. If that fails too, look for a Boss Man update in Settings → Server and runner → Updates. This starts by itself once it is installed.");
    expect(text).not.toContain("Boss Man tried");

    // A running install wins over an old gave-up record (Soo's fix 1).
    const retrying = claude({ variant: "gaveUp", installing: true, kind: "error", attempt: 2, nextTryAt: next });
    expect(startHoldShort(retrying)).toBe("Installing Claude Code");
    expect(startHoldFull(retrying, undefined, at)).toContain("Boss Man is installing Claude Code");
    expect(startHoldButton(retrying)).toBeNull();
    // No next try is recorded: no promise of another try, reason left out when unknown (Soo's fix 2).
    expect(nextTryWords(undefined)).toBeNull();
    const waiting = claude({ variant: "waiting" });
    expect(startHoldShort(waiting)).toBe("Waiting for Claude Code");
    expect(startHoldFull(waiting, undefined, at)).toBe(
      "The CEO can't start this yet: Claude Code, the program the CEO runs on, isn't ready. This starts by itself once it is ready. If nothing changes in a few minutes, press Try again.",
    );
    expect(startHoldFull(claude({ variant: "waiting", kind: "network" }), undefined, at)).toBe(
      "The CEO can't start this yet: Claude Code, the program the CEO runs on, isn't ready. The download failed. Check that this machine can reach the internet. This starts by itself once it is ready. If nothing changes in a few minutes, press Try again.",
    );
    expect(startHoldButton(waiting)).toBe("Try again");
    expect(startHoldTone(waiting)).toBe("wait");
    expect(startHoldBar(waiting, "c1")).toBeNull();
    // A null variant with no next try (an older server) also gets the waiting words, never "in less than a minute".
    expect(startHoldFull(claude({}), undefined, at)).toContain("isn't ready. This starts by itself once it is ready.");
    expect(startHoldFull(claude({}), undefined, at)).not.toContain("less than a minute");

    // Plain Docker Compose (launcher off): no retry button, and the words give the exact command.
    const manual = claude({ variant: "manual" });
    expect(startHoldShort(manual)).toBe("Not started: Claude Code missing");
    expect(startHoldFull(manual, undefined, at)).toBe(
      "The CEO can't start this yet: Claude Code, the program the CEO runs on, isn't installed, and Boss Man can't install it by itself on this setup. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. When it says \"is ready\", this starts by itself. If it says \"install did not finish\", check that the machine can reach the internet, then run it again.",
    );
    expect(startHoldButton(manual)).toBeNull();
    expect(startHoldTone(manual)).toBe("act");
    expect(startHoldAction(manual)).toBeUndefined();
    expect(startHoldBar(manual, "c1")?.text).toContain("`docker compose up --no-deps claude-pack`");
    expect(startHoldBar(manual, "c1")?.button).toBeUndefined();
    const manualOld = claude({ variant: "manualRestart" });
    expect(startHoldFull(manualOld, undefined, at)).toContain("When it says \"is ready\", restart the runner's container. This then starts by itself.");
    expect(startHoldBar(manualOld, "c1")?.text).toContain("Then restart the runner's container.");

    // An older runner image: after install, the runner must be restarted to use the pack.
    const restart = claude({ variant: "restartRunner" });
    expect(startHoldShort(restart)).toBe("Not started: runner needs a restart");
    expect(startHoldFull(restart, undefined, at)).toBe(
      "The CEO can't start this yet: Claude Code, the program the CEO runs on, is installed, but the runner, where agents work, has to restart before it can use it. Press Restart on the runner page. This then starts by itself.",
    );
    expect(startHoldButton(restart)).toBe("Open the runner page");
    expect(startHoldHref(restart, "c1")).toBe("#/settings/c1/runner");
    expect(startHoldAction(restart)).toBeUndefined();
    expect(startHoldTone(restart)).toBe("act");
    expect(startHoldBar(restart, "c1")).toMatchObject({
      heading: "Your agents can't start yet.",
      text: " Claude Code is installed, but the runner has to restart before they can use it. Press Restart on the runner page.",
      button: "Open the runner page",
    });
    expect(startHoldBar({ ...restart, otherPrograms: true }, "c1")?.text).toContain("Agents on other programs carry on.");
  });

  it("has the exact section H words for the wizard tick and the Board's new-task form", () => {
    const p = { assigneeId: "ceo1", assigneeName: "CEO", companyName: "App Co", companyId: "c1" };
    const wait = claude({ agentId: "ceo1", nextTryAt: next });
    const gaveUp = claude({ agentId: "ceo1", variant: "gaveUp", kind: "network" });
    const waitBlock = { items: [], holds: [wait] };
    const gaveUpBlock = { items: [], holds: [gaveUp] };
    expect(startPromise({ ...p, block: waitBlock, mode: "wizard" })).toMatchObject({ text: "Give it to the CEO. They start once Claude Code is installed. Boss Man is still trying." });
    expect(startPromise({ ...p, block: waitBlock, mode: "wizard" })?.hold).toBeUndefined();
    expect(startPromise({ ...p, block: waitBlock, mode: "board" })?.text).toBe("The CEO starts once Claude Code is installed. Boss Man is still trying.");
    const goneWizard = startPromise({ ...p, block: gaveUpBlock, mode: "wizard" });
    expect(goneWizard?.text).toBe("Give it to the CEO. They can't start until Claude Code is installed. The download failed. Check that this machine can reach the internet.");
    expect(goneWizard?.hold?.code).toBe("claude_code");
    expect(startHoldButton(goneWizard!.hold!)).toBe("Try again");
    expect(startPromise({ ...p, block: gaveUpBlock, mode: "board" })?.text).toBe("The CEO can't start until Claude Code is installed. The download failed. Check that this machine can reach the internet.");
    // No next try recorded (Soo's fix 2): no promise of a retry, but a Try again button.
    const waitingBlock = { items: [], holds: [claude({ agentId: "ceo1", variant: "waiting", kind: "network" })] };
    const waitingWizard = startPromise({ ...p, block: waitingBlock, mode: "wizard" });
    expect(waitingWizard?.text).toBe("Give it to the CEO. They start once Claude Code is ready. If nothing changes in a few minutes, press Try again.");
    expect(startHoldButton(waitingWizard!.hold!)).toBe("Try again");
    expect(startPromise({ ...p, block: waitingBlock, mode: "board" })?.text).toBe("The CEO starts once Claude Code is ready. If nothing changes in a few minutes, press Try again.");
    // A running install says Boss Man is still trying, never gave up.
    const installingBlock = { items: [], holds: [claude({ agentId: "ceo1", variant: "gaveUp", installing: true })] };
    expect(startPromise({ ...p, block: installingBlock, mode: "wizard" })?.text).toBe("Give it to the CEO. They start once Claude Code is installed. Boss Man is still trying.");
    // Plain Docker Compose: say what to do, with no button.
    const manualBlock = { items: [], holds: [claude({ agentId: "ceo1", variant: "manual" })] };
    const manualWizard = startPromise({ ...p, block: manualBlock, mode: "wizard" });
    expect(manualWizard?.text).toBe("Give it to the CEO. They can't start until Claude Code is installed. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. The task then starts by itself.");
    expect(manualWizard?.hold).toBeUndefined();
    expect(startPromise({ ...p, block: manualBlock, mode: "board" })?.text).toBe("The CEO can't start until Claude Code is installed. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. The task then starts by itself.");
    const manualRestartBlock = { items: [], holds: [claude({ agentId: "ceo1", variant: "manualRestart" })] };
    expect(startPromise({ ...p, block: manualRestartBlock, mode: "board" })?.text).toBe("The CEO can't start until Claude Code is installed. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. Then restart the runner's container, and the task starts by itself.");
    // Older runner image: restart the runner, with a link to the runner page.
    const restartBlock = { items: [], holds: [claude({ agentId: "ceo1", variant: "restartRunner" })] };
    const restartWizard = startPromise({ ...p, block: restartBlock, mode: "wizard" });
    expect(restartWizard?.text).toBe("Give it to the CEO. They can't start until the runner restarts, because it can't use Claude Code before then. Press Restart on the runner page. The task then starts by itself.");
    expect(restartWizard?.link).toEqual({ href: "#/settings/c1/runner", label: "Open the runner page" });
    expect(startPromise({ ...p, block: restartBlock, mode: "board" })?.text).toBe("The CEO can't start until the runner restarts, because it can't use Claude Code before then. Press Restart on the runner page. The task then starts by itself.");
  });

  it("Try again calls the retry route and shows Soo's after-button words", async () => {
    stubFetchByUrl({
      "/api/companies/c1/runner/pack/retry": { ok: false, reason: "the installer ran out of memory", kind: "memory", attempt: 2, nextTryAt: new Date(Date.now() + 5 * 60_000).toISOString() },
    });
    render(<StartHoldAction hold={claude({ agentName: "CEO", variant: "gaveUp", kind: "memory", attempt: 1 })} companyId="c1" />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("button", { name: "Trying…" }).hasAttribute("disabled")).toBe(true);
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("That didn't work. The install ran out of memory. Boss Man tries again in ");
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl({ "/api/companies/c1/runner/pack/retry": { ok: false, reason: "the installer couldn't start", kind: "installer", gaveUp: true } });
    const onDone = vi.fn();
    render(<StartHoldAction hold={claude({ variant: "gaveUp", kind: "installer", attempt: 1 })} companyId="c1" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("status")).textContent).toBe("That didn't work. The installer couldn't start.");
    expect(onDone).toHaveBeenCalled();
    // An older runner image installs the pack but needs a restart before it uses it.
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl({ "/api/companies/c1/runner/pack/retry": { ok: true, restartNeeded: true } });
    const restartDone = vi.fn();
    render(<StartHoldAction hold={claude({ variant: "gaveUp", kind: "memory", attempt: 1 })} companyId="c1" onDone={restartDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("status")).textContent).toBe("Claude Code is installed. Now press Restart on the runner page. Waiting tasks then start by themselves.");
    expect(restartDone).toHaveBeenCalled();
  });

  it("uses only 'That didn't work.' beside the task page button, and plain words when the request itself fails (Soo's fixes 3 and 4)", async () => {
    stubFetchByUrl({
      "/api/companies/c1/runner/pack/retry": { ok: false, reason: "the installer ran out of memory", kind: "memory", attempt: 2, nextTryAt: new Date(Date.now() + 5 * 60_000).toISOString() },
    });
    render(<StartHoldAction hold={claude({ variant: "gaveUp", kind: "memory", attempt: 1 })} companyId="c1" briefNote />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("status")).textContent).toBe("That didn't work.");
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl({
      "/api/companies/c1/runner/pack/retry": () => new Response(JSON.stringify({ error: "The launcher's key isn't there yet" }), { status: 503, headers: { "content-type": "application/json" } }),
    });
    render(<StartHoldAction hold={claude({ variant: "gaveUp", kind: "memory", attempt: 1 })} companyId="c1" />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Boss Man couldn't start the install. Wait a minute, then try again.");
  });
});

describe("the task page keeps the server's start answer after another run (BOS-5074 review)", () => {
  it("shows only 'That didn't work.' beside the retry button after a failed try (Soo's fix 4)", async () => {
    stubFetchByUrl({
      "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
      "/api/tickets/t1/runs": [],
      "/api/companies/c1/start-block": { items: [], noFunding: [], holds: [], companyId: "c1", companyName: "App Co", someCanStart: true },
      "/api/companies/c1/runner/pack/retry": { ok: false, reason: "the installer ran out of memory", kind: "memory", attempt: 2, nextTryAt: new Date(Date.now() + 5 * 60_000).toISOString() },
    });
    render(<TicketActivity ticketId="t1" assignee="CEO" assigneeId="ceo1" companyId="c1" startHold={{ code: "claude_code", agentName: "CEO", companyName: "App Co", variant: "gaveUp", kind: "memory", attempt: 1 }} />);
    await screen.findByTestId("not-started");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByText("That didn't work.")).textContent).toBe("That didn't work.");
  });

  it("shows the fence reason even when a colleague's run is already on the task", async () => {
    stubFetchByUrl({
      "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
      "/api/tickets/t1/runs": [{ id: "r1", agent: "Colleague", startedAt: "2026-12-28T09:00:00Z", endedAt: "2026-12-28T09:30:00Z", outcome: "end_turn" }],
    });
    render(<TicketActivity ticketId="t1" assignee="CEO" assigneeId="ceo1" startHold={fence({ agentName: "CEO", cardId: "d1" })} />);
    const banner = await screen.findByTestId("not-started");
    expect(banner.textContent).toContain("The CEO can't start this yet: the agent fence");
    expect(banner.querySelector("a")?.getAttribute("href")).toBe("#/decisions/d1");
  });
});

describe("the red bar reads the shared holds (BOS-5074)", () => {
  const block = (holds: StartHold[], extra: Partial<StartBlock> = {}): StartBlock => ({ items: [], noFunding: [], holds, companyId: "c1", companyName: "App Co", ...extra });

  it("shows the plain compose command as code in the red bar, with no retry button", () => {
    render(<StartBlockBar block={block([{ code: "claude_code", agentName: "CEO", companyName: "App Co", variant: "manual" }])} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Your agents can't start yet.");
    expect(bar.textContent).toContain("On the machine the runner is on, run ");
    expect(bar.querySelector("code")?.textContent).toBe("docker compose up --no-deps claude-pack");
    expect(bar.textContent).not.toContain("`");
    expect(screen.queryByRole("button", { name: /Try again/i })).toBeNull();
  });

  it("says why a fence hold stops agents, with a Choose button to the card (or the runner page when no card exists yet)", () => {
    const { rerender } = render(<StartBlockBar block={block([fence({ cardId: "d1" })])} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Your agents can't start yet.");
    expect(bar.textContent).toContain("The agent fence, the lock that keeps each agent to its own files, isn't working on this machine. Nothing starts until you choose what to do.");
    expect(screen.getByRole("link", { name: "Choose" }).getAttribute("href")).toBe("#/decisions/d1");
    rerender(<StartBlockBar block={block([fence()])} />);
    expect(screen.getByRole("link", { name: "Choose" }).getAttribute("href")).toBe("#/settings/c1/runner");
  });

  it("uses BOS-5076's words for the guard and for 'kept stopped', with one row and one button", () => {
    const { container, rerender } = render(<StartBlockBar block={block([{ code: "guard", companyName: "App Co", cardId: "d2" }])} />);
    const guardBar = screen.getByTestId("start-block-bar");
    expect(guardBar.textContent).toContain("The network guard, which keeps agents off your home network, isn't working on this machine. Nothing starts until you choose what to do.");
    expect(screen.getByRole("link", { name: "Choose" }).getAttribute("href")).toBe("#/decisions/d2");
    rerender(<StartBlockBar block={block([fence({ variant: "stopped" })])} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Your agents are stopped, as you chose.");
    expect(bar.textContent).toContain("The agent fence isn't working on this machine.");
    expect(screen.getByRole("link", { name: "Change this" }).getAttribute("href")).toBe("#/settings/c1/runner");
    rerender(<StartBlockBar block={block([{ code: "guard", variant: "stopped", companyName: "App Co" }])} />);
    expect(screen.getByTestId("start-block-bar").textContent).toContain("The network guard isn't working on this machine.");
    // Two holds at once: still one row (the first reason in server order) and one button.
    rerender(<StartBlockBar block={block([fence({ cardId: "d1" }), { code: "unproven", variant: "stale", companyName: "App Co" }])} />);
    expect(container.querySelectorAll(".banner.start-block")).toHaveLength(1);
    expect(container.querySelectorAll("a.btn, button.btn")).toHaveLength(1);
    expect(container.textContent).not.toContain("safety check");
  });

  it("shows the legacy setup row first, with its own button, when a setup item and a new hold both apply", () => {
    render(<StartBlockBar block={block([fence({ cardId: "d1" })], { items: [{ id: "claude", label: "an account to run on" }], noFunding: ["ceo1"], ceoBlocked: true, someCanStart: false })} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Missing: an account to run on.");
    expect(screen.getByRole("link", { name: "Finish setting up" }).getAttribute("href")).toBe("#/setup");
    expect(screen.queryByRole("link", { name: "Choose" })).toBeNull();
  });

  it("names the safety check failure after 15 minutes, with the runner page button", () => {
    render(<StartBlockBar block={block([{ code: "unproven", variant: "stale", companyName: "App Co" }])} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Boss Man can't confirm that agents can work safely on this machine.");
    expect(screen.getByRole("link", { name: "Open the runner page" }).getAttribute("href")).toBe("#/settings/c1/runner");
  });

  it("leaves the company-paused line off the Dashboard but shows it with Resume in Decisions", () => {
    const holds: StartHold[] = [{ code: "company_paused", companyName: "App Co" }];
    const { container, rerender } = render(<StartBlockBar block={block(holds)} page="dashboard" />);
    expect(container.textContent).toBe("");
    rerender(<StartBlockBar block={block(holds)} />);
    expect(screen.getByTestId("start-block-bar").textContent).toContain("App Co is paused, so nothing new starts.");
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("says nothing for all work stopped, which has its own banner on every page", () => {
    const { container } = render(<StartBlockBar block={block([{ code: "all_paused", companyName: "App Co" }])} />);
    expect(container.textContent).toBe("");
  });

  it("shows Resume's failure under the button and turns the button back on; a success reads again at once", async () => {
    stubFetchByUrl({ "/api/companies/c1/pause": () => new Response(JSON.stringify({ error: "The server is busy." }), { status: 500, headers: { "content-type": "application/json" } }) });
    const onDone = vi.fn();
    render(<StartHoldAction hold={{ code: "company_paused", companyName: "App Co" }} companyId="c1" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(screen.getByRole("button", { name: "Resuming…" }).hasAttribute("disabled")).toBe(true);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Something went wrong, so App Co may still be paused. Wait a few seconds, then press Resume again.");
    expect(screen.getByRole("button", { name: "Resume" }).hasAttribute("disabled")).toBe(false);
    expect(onDone).not.toHaveBeenCalled();
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl({ "/api/companies/c1/pause": { paused: false } });
    render(<StartHoldAction hold={{ code: "company_paused", companyName: "App Co" }} companyId="c1" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("has Soo's section J words for every way Resume can fail", () => {
    expect(resumeFailWords("App Co", 0)).toBe("Boss Man didn't answer, so App Co may still be paused. Wait a few seconds, then press Resume again.");
    expect(resumeFailWords("App Co", 503)).toContain("Boss Man didn't answer");
    expect(resumeFailWords("App Co", 401)).toBe("You have been signed out. Sign in, then press Resume again.");
    expect(resumeFailWords("App Co", 409, "in_progress")).toBe("App Co is being deleted right now, so it can't be resumed.");
    expect(resumeFailWords("App Co", 404)).toBe("App Co no longer exists. Reload the page.");
    expect(resumeFailWords(null, 500)).toBe("Something went wrong, so this company may still be paused. Wait a few seconds, then press Resume again.");
    expect(resumeFailWords(null, 404)).toBe("This company no longer exists. Reload the page.");
  });

  it("never says every agent can start while a waiting hold applies (Soo's section I)", () => {
    const usage = healthLines({ health: { usage: { agents: 0, accounts: [], firstResetAt: null } }, merges: null, stuck: null, running: 0, companyId: "c1", anyHolds: true }).find((l) => l.key === "usage")!;
    expect(usage.text).toBe("No usage limit holds.");
    expect(usage.tone).toBe("ok");
  });

  it("with an update or a fresh safety check waiting, the Dashboard usage line does not say every agent can start", async () => {
    for (const hold of [{ code: "update", companyName: "App Co" }, { code: "unproven", companyName: "App Co" }, { code: "wrapup", companyName: "App Co" }] as StartHold[]) {
      stubFetchByUrl({
        "/api/companies/c1/dashboard": {
          agents: [],
          health: { usage: { agents: 0, accounts: [], firstResetAt: null } },
          stats: { agents: 1, running: 0, paused: 0, inProgress: 0, inReview: 0, open: 0, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
          runsByDay: [],
          ticketsByDay: [],
          recentTickets: [],
        },
        "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
        "/api/companies/c1/start-block": { items: [], noFunding: [], holds: [hold], companyId: "c1", companyName: "App Co", someCanStart: false },
        "/api/companies/c1/import-checklist": { steps: [] },
      });
      const company = { id: "c1", name: "App Co", mission: null, paused: false, ticketPrefix: "APP", agents: [] } as unknown as Company;
      render(<Dashboard company={company} decisions={[]} tally={{ open: 0, waiting: 0 }} />);
      expect(await screen.findByText("No usage limit holds.")).toBeTruthy();
      expect(screen.queryByText("Every agent can start when it has work.")).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });
});

describe("the Dashboard agrees with a new hold (Sooty's layout note)", () => {
  it("with the fence held: no 'Nothing needs you', and the usage line carries the bar's words and Choose link", async () => {
    stubFetchByUrl({
      "/api/companies/c1/dashboard": {
        agents: [],
        health: { usage: { agents: 0, accounts: [], firstResetAt: null } },
        stats: { agents: 1, running: 0, paused: 0, inProgress: 0, inReview: 0, open: 0, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
        runsByDay: [],
        ticketsByDay: [],
        recentTickets: [],
      },
      "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
      "/api/companies/c1/start-block": { items: [], noFunding: [], holds: [fence({ cardId: "d1" })], companyId: "c1", companyName: "App Co", someCanStart: false },
      "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
    });
    const company = { id: "c1", name: "App Co", mission: null, paused: false, ticketPrefix: "APP", agents: [] } as unknown as Company;
    render(<Dashboard company={company} decisions={[]} tally={{ open: 0, waiting: 0 }} />);
    expect((await screen.findByTestId("start-block-bar")).textContent).toContain("Choose");
    expect(await screen.findByText("No agent can start yet")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
    expect(screen.getByText("No agent has a decision for you right now. When one needs an answer, an approval or more budget, it appears here.")).toBeTruthy();
    expect(screen.queryByText("Every agent can start when it has work.")).toBeNull();
    const usageLink = screen.getByText("No agent can start yet").closest("a");
    expect(usageLink?.getAttribute("href")).toBe("#/decisions/d1");
    expect(usageLink?.textContent).toContain("First, choose how agents may work on this machine.");
    expect(usageLink?.textContent).toContain("Open Decisions.");
  });
});

describe("the Board card leaves the start line out when the card already says it (Sooty's layout note)", () => {
  const base = (extra: Partial<BoardTicket>): BoardTicket =>
    ({
      id: "t1", number: 7, title: "Draft a proposal", systemState: "backlog", outcome: null, assigneeAgentId: "ceo1", assignedToOwner: false,
      dueDate: null, blockedBy: [], branch: null, risk: null, planFirst: false, planApprovedAt: null, hasPlan: false,
      featureId: null, featureTitle: null, working: [],
      ...extra,
    }) as BoardTicket;
  const html = (t: BoardTicket) => renderToStaticMarkup(<TicketCard t={t} mine={false} merging={false} who={undefined} name="CEO" prefix="APP" companyId="c1" tiers={[]} numberOf={() => null} onRunNow={() => {}} />);
  const line = (hold: StartHold, extra: Partial<BoardTicket> = {}) => html(base({ startHold: hold, ...extra }));

  it("keeps the line for a plain wait, and shows the question form for an open owner question", () => {
    expect(line({ code: "starting", agentName: "CEO" })).toContain("Starting soon");
    expect(line({ code: "blocked", agentName: "CEO" })).toContain("Waiting on something else");
    const question = line({ code: "blocked", variant: "question", agentName: "CEO" });
    expect(question).toContain("Not started: your answer needed");
    expect(question).toContain("Open Decisions");
  });

  it("leaves out the blocked wait when 'Waits on' shows, and keeps it when there is no ticket blocker", () => {
    const blocker = { ticketId: "b1", ticketNumber: 4, ticketTitle: "Done", ticketState: "done", engagementId: null, decisionId: null };
    expect(line({ code: "blocked", agentName: "CEO" }, { blockedBy: [blocker] })).not.toContain("board-start-hold");
    expect(line({ code: "blocked", agentName: "CEO" }, { blockedBy: [] })).toContain("Waiting on something else");
  });

  it("leaves out a quota wait when the quota line shows, but not the firm 'no share' hold", () => {
    const now = Date.now();
    expect(line({ code: "quota", agentName: "CEO" }, { quotaHeldUntil: new Date(now + 60000).toISOString() })).not.toContain("board-start-hold");
    expect(line({ code: "share", variant: "firm", agentName: "CEO" }, { quotaHeldUntil: new Date(now + 60000).toISOString() })).toContain("Not started: no share of the account");
  });

  it("leaves out working hours and next up when the card's own lines show them, and shows no_start when nothing is queued", () => {
    expect(line({ code: "working_hours", agentName: "CEO" }, { workingHoursNote: "Waiting for the CEO's working hours, from 08:00" })).not.toContain("board-start-hold");
    expect(line({ code: "next_up", agentName: "CEO" }, { systemState: "ready", nextUp: true })).not.toContain("board-start-hold");
    expect(line({ code: "no_start", agentName: "CEO" })).toContain("Not started");
  });
});

describe("the wizard tick uses the shared holds (Soo's section C)", () => {
  const company = {
    id: "c1",
    name: "App Co",
    mission: "Ship it",
    paused: false,
    agents: [{ id: "ceo1", name: "CEO", role: "ceo", agentKind: "claude", paused: false }],
  } as unknown as Company;
  const project = { id: "p1", companyId: "c1", name: "Site", repoUrl: null };

  function mock(holds: StartHold[]) {
    stubFetchByUrl({
      "/api/setup-progress": { dismissed: false, step: 7, companyId: "c1" },
      "/api/companies/c1/projects": [project],
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/start-block": { items: [], noFunding: [], holds, companyId: "c1", companyName: "App Co", someCanStart: true },
    });
  }

  it("does not promise 'starts straight away' with a fence hold; it names the choice and links to it", async () => {
    mock([fence({ cardId: "d1" })]);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to the CEO. They can't start until you choose how agents may work on this machine.")).toBeTruthy();
    expect(screen.queryByText(/starts straight away/)).toBeNull();
    expect(screen.getByRole("link", { name: "Choose now" }).getAttribute("href")).toBe("#/decisions/d1");
  });

  it("says what happens when the owner kept agents stopped, and when nothing is in the way", async () => {
    mock([fence({ variant: "stopped" })]);
    const { unmount } = render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to the CEO. They can't start while agents are stopped on this machine.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change this" }).getAttribute("href")).toBe("#/settings/c1/runner");
    unmount();
    cleanup();
    mock([]);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to the CEO now. They start within a minute or so, if they are free.")).toBeTruthy();
  });

  it("says Claude Code is missing in the wizard tick, never 'starts straight away', with Try again after giving up", async () => {
    mock([{ code: "claude_code", agentId: "ceo1", agentName: "CEO", companyName: "App Co", variant: "gaveUp", kind: "network" }]);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to the CEO. They can't start until Claude Code is installed. The download failed. Check that this machine can reach the internet.")).toBeTruthy();
    expect(screen.queryByText(/starts straight away/)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    mock([{ code: "claude_code", agentId: "ceo1", agentName: "CEO", companyName: "App Co", kind: "error", nextTryAt: new Date(Date.now() + 5 * 60_000).toISOString() }]);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to the CEO. They start once Claude Code is installed. Boss Man is still trying.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again now" })).toBeNull();
  });

  it("has the exact table C words for each case, on the wizard and the Board's new-task form", () => {
    const base = { assigneeId: "ceo1", assigneeName: "CEO", companyName: "App Co", companyId: "c1" };
    const w = (block: Parameters<typeof startPromise>[0]["block"]) => startPromise({ ...base, block, mode: "wizard" })?.text;
    const b = (block: Parameters<typeof startPromise>[0]["block"]) => startPromise({ ...base, block, mode: "board" })?.text;
    expect(w(null)).toBe("Give it to the CEO.");
    expect(w({ items: [], holds: [] })).toBe("Give it to the CEO now. They start within a minute or so, if they are free.");
    expect(b({ items: [], holds: [] })).toBe("The CEO starts within a minute or so, if they are free.");
    expect(w({ items: [], noFunding: ["ceo1"], holds: [] })).toBe("Give it to the CEO. They start once an account is connected.");
    expect(w({ items: [], noFunding: [], holds: [{ code: "runner" }] })).toBe("Give it to the CEO. They start once the runner is connected.");
    expect(w({ items: [], noFunding: ["ceo1"], holds: [{ code: "runner" }] })).toBe("Give it to the CEO. They start once an account and the runner are connected.");
    expect(w({ items: [], holds: [fence({ variant: "stopped" })] })).toBe("Give it to the CEO. They can't start while agents are stopped on this machine.");
    expect(w({ items: [], holds: [{ code: "all_paused" }] })).toBe("Give it to the CEO. They start once you resume all work.");
    expect(w({ items: [], holds: [{ code: "company_paused", companyName: "App Co" }] })).toBe("Give it to the CEO. They start once App Co is resumed.");
    expect(w({ items: [], holds: [{ code: "agent_paused", agentName: "CEO" }] })).toBe("Give it to the CEO. They start once you press Start next to their name on the Agents page.");
    expect(w({ items: [], holds: [{ code: "update" }] })).toBe("Give it to the CEO. They start when they can; the task says what it is waiting for.");
  });
});
