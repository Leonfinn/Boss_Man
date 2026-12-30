// @vitest-environment jsdom
// Settings → Server and runner: one panel per safety feature that isn't working, showing one state at a time (DR-049 point 1, BOS-5076).
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GUARD_OFF_LINE } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Runner } from "../src/pages/Settings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const base = { registered: true, runnerId: "r1", connected: true, lastSeenAt: "2026-11-13T10:00:00.000Z", imageVersion: "1", diskUsedBytes: null, addons: null, report: null };
const works = { proven: true, runWithout: false, keptStopped: false };
const unchosen = { proven: false, runWithout: false, keptStopped: false };
const stopped = { proven: false, runWithout: false, keptStopped: true };
const without = { proven: false, runWithout: true, keptStopped: false };
const safety = (fence: object, guard: object, extra: object = {}) => ({ fingerprint: "6.1.0-test|docker 27.0.1|linux", fence, guard: { reason: null, ...guard }, chatgpt: false, ...extra });

function stub(value: unknown, launcher?: unknown) {
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST" && url.endsWith("/safety-choice")) {
      posts.push(JSON.parse(init.body!));
      return json({ ok: true });
    }
    if (url.endsWith("/api/companies/c1/runner")) return json({ ...base, safety: value, ...(launcher ? { launcher } : {}) });
    return json([]);
  }));
  return posts;
}

const panel = async (feature: "fence" | "guard") => within(await screen.findByTestId(`safety-card-${feature}`));
const text = (feature: "fence" | "guard") => screen.getByTestId(`safety-card-${feature}`).textContent!;
const buttons = (feature: "fence" | "guard") => Array.from(screen.getByTestId(`safety-card-${feature}`).querySelectorAll("button"), (b) => b.textContent);

describe("the safety panels", () => {
  it("offers both answers before a choice, says what each does, and sends the one pressed", async () => {
    const posts = stub(safety(works, unchosen, { guard: { ...unchosen, reason: "connected to the gateway." } }));
    render(<Runner company={company} />);
    const guard = await panel("guard");
    expect(guard.getByText("The network guard isn't working on this machine, so agents are stopped")).toBeTruthy();
    expect(text("guard")).toContain("Keep agents stopped: no tasks start. Boss Man keeps checking the guard by itself.");
    expect(text("guard")).toContain("router or storage box");
    expect(text("guard")).toContain(GUARD_OFF_LINE);
    expect(text("guard")).not.toContain("other agents' work and keys");
    expect(text("guard")).toContain("What the check said: connected to the gateway.");
    expect(text("guard")).not.toMatch(/proven|host|kernel|Landlock|6\.1\.0/);
    expect(buttons("guard")).toEqual(["Keep agents stopped", "Run agents without the network guard"]);
    expect(guard.getByText("Keep agents stopped", { selector: "button" }).className).toContain("primary");
    expect(screen.queryByTestId("safety-card-fence")).toBeNull();
    fireEvent.click(guard.getByText("Run agents without the network guard", { selector: "button" }));
    await waitFor(() => expect(posts).toEqual([{ feature: "guard", run: true }]));
    expect(await screen.findByText("Saved. Tasks can start.")).toBeTruthy();
  });

  it("still says agents are stopped after Keep agents stopped, with the one button that changes it", async () => {
    const posts = stub(safety(stopped, works));
    render(<Runner company={company} />);
    const fence = await panel("fence");
    expect(fence.getByText("Agents are stopped, as you chose")).toBeTruthy();
    expect(text("fence")).toContain("To start tasks now: you can run agents without the fence. An agent could then read the key this runner uses, App Co's git login");
    expect(text("fence")).toContain("other agents' work and keys");
    expect(text("fence")).not.toContain(GUARD_OFF_LINE);
    expect(text("fence")).toContain("restart the runner so it checks the fence again");
    expect(buttons("fence")).toEqual(["Run agents without the fence"]);
    fireEvent.click(fence.getByText("Run agents without the fence", { selector: "button" }));
    await waitFor(() => expect(posts).toEqual([{ feature: "fence", run: true }]));
  });

  it("after running without the fence offers only Stop agents", async () => {
    const posts = stub(safety(without, works, { chatgpt: true }));
    render(<Runner company={company} />);
    const fence = await panel("fence");
    expect(fence.getByText("Agents run without the fence, as you chose")).toBeTruthy();
    expect(text("fence")).toContain("If you stop agents: no new tasks start until the fence works or you change this. Tasks already running carry on until they finish.");
    expect(text("fence")).not.toContain("ChatGPT");
    expect(buttons("fence")).toEqual(["Stop agents"]);
    fireEvent.click(fence.getByText("Stop agents"));
    await waitFor(() => expect(posts).toEqual([{ feature: "fence", run: false }]));
    expect(await screen.findByText("Saved. No new tasks start.")).toBeTruthy();
  });

  // BOS-4885: working without the fence costs the owner the ChatGPT sign-in; only someone signed in that way is told.
  it("warns of the ChatGPT sign-out on the fence panel only, and only when signed in", async () => {
    stub(safety(unchosen, unchosen, { chatgpt: true }));
    render(<Runner company={company} />);
    await panel("fence");
    expect(text("fence")).toContain("Without the fence you are signed out of ChatGPT.");
    expect(text("guard")).not.toContain("ChatGPT");
    cleanup();
    stub(safety(stopped, works));
    render(<Runner company={company} />);
    await panel("fence");
    expect(text("fence")).not.toContain("ChatGPT");
  });

  it("says when neither works that one answer isn't enough", async () => {
    stub(safety(unchosen, stopped));
    render(<Runner company={company} />);
    await panel("fence");
    expect(text("fence")).toContain("The network guard isn't working either. Tasks start only if you choose to run without both.");
    expect(text("guard")).toContain("The fence isn't working either. Tasks start only if you choose to run without both.");
  });

  it("doesn't ask again for a choice already made on the other protection", async () => {
    stub(safety(unchosen, without));
    render(<Runner company={company} />);
    await panel("fence");
    expect(text("fence")).toContain("You already chose to run without the network guard. If you run without the fence too, agents have neither protection.");
    expect(text("fence")).not.toContain("run without both");
    cleanup();
    stub(safety(without, stopped));
    render(<Runner company={company} />);
    await panel("guard");
    expect(text("guard")).toContain("You already chose to run without the fence. If you run without the network guard too, agents have neither protection.");
    expect(text("guard")).not.toContain("run without both");
  });

  it("doesn't say agents run while the other protection still stops them", async () => {
    stub(safety(unchosen, without));
    render(<Runner company={company} />);
    const guard = await panel("guard");
    expect(guard.getByText("You chose to run without the network guard")).toBeTruthy();
    expect(text("guard")).toContain("Agents are still stopped, because the fence isn't working.");
    expect(text("guard")).toContain("Once agents start, an agent could reach other devices on your network");
    expect(buttons("guard")).toEqual(["Keep agents stopped"]);
    fireEvent.click(screen.getByText("Run agents without the fence", { selector: "button" }));
    expect(await screen.findByText("Saved. Tasks can start.")).toBeTruthy();
  });

  it("shows Soo's ask-again reason as plain text and shows alreadyWorking when the protection recovered (BOS-5083)", async () => {
    stub(safety({ ...unchosen, askReason: "stopped_working" }, { ...unchosen, askReason: "different_machine" }));
    render(<Runner company={company} />);
    await panel("fence");
    expect(text("fence")).toContain("The fence was working before and has stopped. This can happen after a system or Docker update, or when Boss Man moves to another machine.");
    expect(text("guard")).toContain("Boss Man is asking again because it can't tell whether this is the machine you made your last choice on.");
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
      if (init?.method === "POST" && url.endsWith("/safety-choice")) return json({ ok: true, alreadyWorking: true });
      if (url.endsWith("/api/companies/c1/runner")) return json({ ...base, safety: safety(unchosen, works) });
      return json([]);
    }));
    render(<Runner company={company} />);
    const fence = await panel("fence");
    fireEvent.click(fence.getByText("Run agents without the fence", { selector: "button" }));
    expect(await screen.findByText("Your choice wasn't saved, because the agent fence is now working on this machine. Boss Man uses it for new tasks.")).toBeTruthy();
  });

  it("says after a choice that the other one still stops agents", async () => {
    stub(safety(unchosen, unchosen));
    render(<Runner company={company} />);
    const fence = await panel("fence");
    fireEvent.click(fence.getByText("Run agents without the fence", { selector: "button" }));
    expect(await screen.findByText("Saved. Agents are still stopped, because the network guard isn't working.")).toBeTruthy();
  });

  it("shows no panel once both work", async () => {
    stub(safety(works, works));
    render(<Runner company={company} />);
    await screen.findByTestId("runner-now");
    expect(screen.queryByTestId("safety-cards")).toBeNull();
  });

  it("shows no panel and no choice before the runner's first safety report", async () => {
    stub(null);
    render(<Runner company={company} />);
    await screen.findByTestId("runner-now");
    expect(screen.queryByTestId("safety-cards")).toBeNull();
    expect(screen.queryByText("Run agents without the fence")).toBeNull();
  });

  it("leaves out the old guard warning while the guard panel shows", async () => {
    const launcher = { slug: "app-co", container: { state: "running", status: "Up 2 hours", image: "i", guard: "unavailable" } };
    stub(safety(works, unchosen), launcher);
    render(<Runner company={company} />);
    await panel("guard");
    expect(screen.queryByTestId("guard-warning")).toBeNull();
    cleanup();
    stub(safety(works, works), launcher);
    render(<Runner company={company} />);
    expect(await screen.findByTestId("guard-warning")).toBeTruthy();
  });
});
