// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions, kindKeyOf } from "../src/pages/Decisions";
import { when } from "../src/pages/Runs";
import { clearAllDrafts } from "../src/drafts";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  clearAllDrafts();
  cleanup();
  vi.unstubAllGlobals();
});

const defineExec = (impl: typeof document.execCommand) => {
  const spy = vi.fn(impl);
  Object.defineProperty(document, "execCommand", { configurable: true, writable: true, value: spy });
  return spy;
};

const setSecure = (secure: boolean) => Object.defineProperty(window, "isSecureContext", { configurable: true, value: secure });

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const decision = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "budget",
  question: "App Co has used 92% of its $60 budget. Raise it?",
  options: ["Raise to $80", "Keep $60"],
  recommendedOption: "Raise to $80",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "CEO",
  blocks: [{ ticketId: "t1", ref: "APP-3", title: "Checkout error states" }],
  score: 52.4,
  parts: { blocking: 30, urgency: 12, age: 10.4, liveRun: 0 },
  reasons: ["Waiting 40 min"],
  ageReason: "Waiting 40 min",
  dueDate: null,
  ...over,
});

describe("decision queue", () => {
  it("an instruction change shows the full new text from the decision, first lines until opened", async () => {
    const full = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of Radagast's instructions.`).join("\n");
    const d = decision({
      kind: "approval",
      question: `The CEO wants to change Radagast's instructions.\n\nWhy: migration.\n\nNew instructions:\n${full.slice(0, 200)}`,
      options: ["Apply the change", "Keep them as they are"],
      recommendedOption: "Apply the change",
      context: { type: "instructions", instructions: full },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByRole("heading", { name: /The CEO wants to change Radagast's instructions\.\s+Why: migration\.$/ })).toBeTruthy();
    expect(screen.getByText(/Line 8 of/)).toBeTruthy();
    expect(screen.queryByText(/Line 30 of/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "▸ Show all (22 more lines)" }));
    expect(screen.getByText(/Line 30 of Radagast's instructions\./)).toBeTruthy();
  });

  it("a team plan: the owner unticks a hire and only the ticked ones are sent (docs/13)", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const plan = decision({
      kind: "approval",
      question: "Hire 2 agents for Site?\n\nAlready covered: Engineer builds the site.\n\nOn your Claude Max: no extra cost\n\nQuinn: QA · qa\nChecks releases.",
      options: ["Hire the ticked ones", "Not now"],
      recommendedOption: "Hire the ticked ones",
      context: { type: "team_plan", covered: "Engineer builds the site.", costLine: "On your Claude Max: no extra cost", hires: [{ name: "Quinn", template: "qa", title: "QA", harness: "claude", provider: "anthropic", model: "claude-sonnet-4-5", fundingSourceName: "Claude Max", fundingSourceKind: "subscription", reason: "Checks releases.", skills: ["dogfood"] }, { name: "Rae", reason: "Writes the copy." }] },
    });
    const { container } = render(<Decisions decisions={[plan]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("Gets from the start: dogfood", { exact: false })).toBeTruthy();
    // The hire button follows the ticks (BOS-2824): both to start, then one after unticking Rae.
    expect(screen.getByRole("button", { name: "Hire the 2 ticked Recommended" })).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /Rae/ }));
    expect(screen.getByRole("button", { name: "Hire the 1 ticked Recommended" })).toBeTruthy();
    // The answer sent is still the plan's own option, so the server ticks the rows it knows.
    fireEvent.click(screen.getByRole("button", { name: "Hire the 1 ticked Recommended" }));
    // (BOS-2824) The model setup is folded into "Technical details" and the plain cost line is on the card,
    // so the card says each hire once.
    expect(container.textContent).toContain("On your Claude Max: no extra cost");
    expect(container.querySelector("summary")?.textContent).toBe("Technical details");
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/decisions/d1/answer", expect.objectContaining({ body: JSON.stringify({ answer: "Hire the ticked ones", picks: [0] }) })));
  });

  it("a team plan warns about a model with no price, and not once its price was read (BOS-3485)", async () => {
    const sources = [{ id: "s1", name: "Ollama Cloud", kind: "api_payg", provider: "ollama", pricedModels: ["ollama/ergo"] }];
    stubFetchByUrl({
      "/api/funding-sources": sources,
      "/api/companies/c1/company-lessons": { lessons: [] },
      "/api/decisions/tally": { open: 1, waiting: 0 },
    });
    const hire = (name: string, model: string) => ({ name, model, harness: "opencode", provider: "ollama", fundingSourceName: "Ollama Cloud", fundingSourceKind: "api_payg", reason: "Writes." });
    const plan = decision({ kind: "approval", question: "Hire 2 agents?", options: ["Hire the ticked ones", "Not now"], context: { type: "team_plan", hires: [hire("Rae", "ergo"), hire("Sam", "qwen3:14b")] } });
    render(<Decisions decisions={[plan]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    await waitFor(() => expect(screen.getByText(/has no price for this model/)).toBeTruthy());
    expect(screen.getAllByText(/has no price for this model/)).toHaveLength(1);
    expect(screen.getByRole("checkbox", { name: /Sam/ }).closest("label")?.textContent).toContain("has no price for this model");
  });

  it("a hire card lists the skills the new agent gets from its first run (BOS-889)", () => {
    const hire = decision({
      kind: "approval",
      question: "The CEO wants to hire Ada as QA.",
      options: ["Hire", "Don't hire"],
      recommendedOption: "Hire",
      context: { type: "hire", proposal: { skills: ["triage", "copy"] } },
    });
    render(<Decisions decisions={[hire]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText(/triage, copy\. They have them from their first run\./)).toBeTruthy();
    // A hire with no skills shows no skills line.
    cleanup();
    render(<Decisions decisions={[decision({ kind: "approval", question: "The CEO wants to hire Rae.", options: ["Hire", "Don't hire"], recommendedOption: "Hire", context: { type: "hire", proposal: {} } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.queryByText("Skills:", { exact: false })).toBeNull();
  });

  it("says what numbered cards are without a hover, and that they come before newest first (BOS-3433)", () => {
    const cards = [
      // Two unrelated kinds: a Boss Man update and a newsletter to-do.
      decision({ id: "o1", step: 1, kind: "approval", question: "Update Boss Man.", options: ["Deploy", "Not now"], recommendedOption: "Deploy", context: { type: "self_deploy", target: "server" }, createdAt: new Date(Date.now() - 3_600_000).toISOString() }),
      decision({ id: "o2", step: 2, kind: "question", question: "Send the newsletter.", options: ["Done", "Not yet"], recommendedOption: "Done", context: { type: "question", steps: ["Open the mail tool and press Send."] }, createdAt: new Date(Date.now() - 7_200_000).toISOString() }),
      decision({ id: "n1", question: "A newer card." }),
    ];
    render(<Decisions decisions={cards} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getAllByTestId("step-tag").map((t) => t.textContent)).toEqual(["Do in order: 1", "Do in order: 2"]);
    // The meaning is on screen (touch screens show no title), and says they are separate jobs.
    expect(screen.getAllByTestId("step-tag").every((t) => !t.getAttribute("title"))).toBe(true);
    expect(screen.getByTestId("step-order-note").textContent).toContain("They are separate jobs");
    expect(screen.getByText(`3 need you in ${company.name}, the 2 cards to do in order first, then newest first.`, { exact: false })).toBeTruthy();
  });

  it("shows the score, what it blocks and the recommendation, and answers with one click", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const onAnswered = vi.fn();
    const { container } = render(<Decisions decisions={[decision()]} companies={[company]} loaded agentsWorking={0} onAnswered={onAnswered} />);

    expect(screen.getByRole("heading", { name: "App Co has used 92% of its $60 budget. Raise it?" })).toBeTruthy();
    // (BOS-1236) The score column, its bars and its fold are gone: plain pills say what the card holds up.
    expect(container.querySelector(".score")).toBeNull();
    expect(container.querySelector(".parts")).toBeNull();
    expect(screen.queryByText("What the score means")).toBeNull();
    expect(screen.getByText("Holds up APP-3")).toBeTruthy();
    // The list really is newest first, so the subtitle says so rather than "ranked by what they unblock".
    expect(screen.getByText(`1 needs you in ${company.name}, newest first.`, { exact: false })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Raise to $80 Recommended" }));
    await waitFor(() => expect(screen.getByText("Answered: Raise to $80.")).toBeTruthy());
    expect(fetch).toHaveBeenCalledWith("/api/decisions/d1/answer", expect.objectContaining({ method: "POST", body: JSON.stringify({ answer: "Raise to $80" }) }));
    expect(onAnswered).toHaveBeenCalled();
  });

  it("uses the visible cards when a tally figure is missing or not a number (BOS-5074)", async () => {
    stubFetchByUrl({ "/api/decisions/tally": { open: null, waiting: "x" }, "/api/companies/c1/company-lessons": { lessons: [] } });
    render(<Decisions decisions={[decision()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    await waitFor(() => expect(document.body.textContent).not.toContain("NaN"));
    expect(screen.getByText(`1 needs you in ${company.name}, newest first.`, { exact: false })).toBeTruthy();
  });

  it("the to-do an approved update leaves is tagged Waiting for you, not Question (BOS-3074)", () => {
    expect(kindKeyOf({ kind: "question", options: ["Done, it's applied"], context: { type: "owner_todo", target: "server" } })).toBe("owner_todo");
    expect(kindKeyOf({ kind: "question", options: ["Done, it's applied"], context: { type: "owner_todo" } })).toBe("question");
  });

  it("a deploy card says what it touches, the file count and what else is needed (BOS-218)", () => {
    const d = decision({
      kind: "approval",
      question: "Main has moved to bbbbbbbb. This update has to be applied by hand on the machine that runs Boss Man.",
      options: ["Approve", "Not now"],
      recommendedOption: "Approve",
      blocks: [],
      context: {
        type: "self_deploy",
        update: {
          from: "a".repeat(40),
          to: "b".repeat(40),
          total: 2,
          files: 5,
          changes: [{ ticketId: "t1", ref: "APP-1", title: "Change one" }],
          more: 0,
          otherCommits: [],
          handBecause: "Needs applying by hand because this update changes scripts/host-deployer.sh.",
          handFiles: ["scripts/host-deployer.sh", "docker-compose.yml"],
          handEffect: "both",
          needsDeployerCopy: true,
          needsRunnerUpdate: false,
          risks: [],
        },
        handSteps: ["First step"],
      },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("This update brings 2 changes across 5 files since the live version (aaaaaaaa → bbbbbbbb).")).toBeTruthy();
    expect(screen.getByText(/This changes both the script that runs deploys/)).toBeTruthy();
    // BOS-3074: why it is by hand is said once (the card's own line), not again in the update block.
    expect(screen.queryByText(/Needs applying by hand/)).toBeNull();
    expect(screen.getByText("You copy the deploy script into place by hand: yes.")).toBeTruthy();
    expect(screen.getByText("Runner update afterwards: not needed.")).toBeTruthy();
  });

  // BOS-3116: the quiet line beside "merge checks running" also names the merges waiting on GitHub CI.
  it("the update's quiet line names the merges waiting on GitHub CI beside the running checks (BOS-3116)", () => {
    const d = decision({
      kind: "question",
      question: "Apply the update now?",
      options: ["Done, it's applied", "Not yet"],
      recommendedOption: "Done, it's applied",
      blocks: [],
      context: { type: "owner_todo", target: "server", quiet: { ready: true, runs: 1, checks: 0, ciWaiting: 5, freeMb: 6144, needMb: 4096, why: [], at: new Date().toISOString() } as never },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText(/1 runs going, 0 merge checks running, 5 waiting for GitHub CI/)).toBeTruthy();
  });

  // BOS-1826: the card showed "+17 more" for the rest of the first 20 and "and 4 more" for those past 20: two counts for one list.
  it("a deploy card has one 'and N more' line counting every ticket not on screen (BOS-1826)", () => {
    const changes = Array.from({ length: 20 }, (_, i) => ({ ticketId: `t${i + 1}`, ref: `APP-${i + 1}`, title: `Change ${i + 1}` }));
    const d = decision({
      kind: "approval",
      question: "Deploy Boss Man?",
      options: ["Deploy", "Not now"],
      recommendedOption: "Deploy",
      blocks: [],
      context: { type: "self_deploy", update: { from: "a".repeat(40), to: "b".repeat(40), total: 120, files: 157, changes, more: 4, otherCommits: ["Bump one", "Bump two"], otherMore: 94, risks: [] } },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const list = screen.getByRole("list", { name: "Tickets in this update" });
    // 3 shown, 17 kept but folded, 4 only counted: one line, 21.
    expect(list.textContent).toContain("and 21 more — See all the tickets");
    expect(list.textContent).not.toMatch(/\+\d+ more|and 4 more/);
    fireEvent.click(screen.getByRole("button", { name: "and 21 more" }));
    expect(screen.getByText("APP-20", { exact: false })).toBeTruthy();
    expect(list.textContent).toContain("and 4 more — See all the tickets · Show fewer");
    // Other commits count those the card keeps by name and those it only counts.
    expect(screen.getByText("Other commits: 96")).toBeTruthy();
  });

  it("shows the hand-apply steps open on the card, with the why line, and says so when the host reported no steps (BOS-1834)", () => {
    setSecure(true);
    const base = { kind: "approval" as const, question: "Main has moved.", options: ["Approve", "Not now"], recommendedOption: "Approve", blocks: [] };
    const update = { from: "a".repeat(40), to: "b".repeat(40), total: 1, files: 1, changes: [], more: 0, otherCommits: [], handBecause: "x", handFiles: ["scripts/host-deployer.sh", "deploy/staging.yml"], handEffect: "both" as const, needsDeployerCopy: true, needsRunnerUpdate: false, risks: [] };
    const { unmount } = render(<Decisions decisions={[decision({ ...base, context: { type: "self_deploy", infra: true, update, handSteps: ["Step one."], check: "Check it.", rollback: "Roll back." } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const why = document.querySelector("[data-hand-why]")!;
    expect(why.textContent).toBe("This update changes how Boss Man deploys itself (scripts/host-deployer.sh, deploy/staging.yml), so it is applied on the machine that runs Boss Man, not by the button.");
    expect(document.querySelector("[data-hand-steps] details")).toBeNull();
    expect(screen.getByText("Step one.")).toBeTruthy();
    expect(screen.getByText("Check it.")).toBeTruthy();
    expect(screen.getByText("Roll back.")).toBeTruthy();
    unmount();
    render(<Decisions decisions={[decision({ ...base, context: { type: "self_deploy", infra: true, update, handSteps: [] } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(document.querySelector("[data-hand-nosteps]")?.textContent).toContain("hasn't reported where Boss Man is installed");
    expect(document.querySelector("[data-hand-steps] ol")).toBeNull();
  });

  it("shows each hand-apply command in its own block with a Copy button that copies only the command (BOS-269)", async () => {
    setSecure(true);
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const fence = (c: string) => "```sh\n" + c + "\n```";
    const d = decision({
      kind: "approval",
      question: "Main has moved.",
      options: ["Approve", "Not now"],
      recommendedOption: "Approve",
      blocks: [],
      context: {
        type: "self_deploy",
        handSteps: ["Pin the commit with this command:\n\n" + fence("cd /srv/bm/src && git merge --ff-only abc"), "Apply it:\n\n" + fence("cd /srv/bm/src && scripts/rebuild-live.sh"), "Plain step with no command."],
        rollback: "To go back:\n\n" + fence("cd /srv/bm/src && scripts/deploy.sh --rollback"),
      },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const blocks = document.querySelectorAll("[data-command] pre");
    expect([...blocks].map((b) => b.textContent)).toEqual(["cd /srv/bm/src && git merge --ff-only abc", "cd /srv/bm/src && scripts/rebuild-live.sh", "cd /srv/bm/src && scripts/deploy.sh --rollback"]);
    expect(screen.getByText("Plain step with no command.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("```");
    const buttons = screen.getAllByRole("button", { name: "Copy this command" });
    expect(buttons).toHaveLength(3);
    fireEvent.click(buttons[1]!);
    await waitFor(() => expect(screen.getByText("Copied")).toBeTruthy());
    expect(writeText).toHaveBeenCalledWith("cd /srv/bm/src && scripts/rebuild-live.sh");
  });

  it("copies the exact command on a plain-http LAN address using the fallback (BOS-336)", async () => {
    setSecure(false);
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    let copiedFromField = "";
    const exec = defineExec((cmd) => {
      if (cmd === "copy") copiedFromField = (document.querySelector("textarea") as HTMLTextAreaElement | null)?.value ?? "";
      return true;
    });
    const fence = (c: string) => "```sh\n" + c + "\n```";
    const d = decision({
      kind: "approval",
      question: "Main has moved.",
      options: ["Approve", "Not now"],
      recommendedOption: "Approve",
      blocks: [],
      context: {
        type: "self_deploy",
        handSteps: ["Pin the commit with this command:\n\n" + fence("cd /srv/bm/src && git merge --ff-only abc")],
        rollback: "",
      },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy this command" }));
    await waitFor(() => expect(screen.getByText("Copied")).toBeTruthy());
    expect(writeText).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledWith("copy");
    expect(copiedFromField).toBe("cd /srv/bm/src && git merge --ff-only abc");
  });

  it("says it couldn't copy and selects the command when both ways fail (BOS-336)", async () => {
    setSecure(false);
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    defineExec(() => {
      throw new Error("blocked");
    });
    const fence = (c: string) => "```sh\n" + c + "\n```";
    const d = decision({
      kind: "approval",
      question: "Main has moved.",
      options: ["Approve", "Not now"],
      recommendedOption: "Approve",
      blocks: [],
      context: {
        type: "self_deploy",
        handSteps: ["Apply it:\n\n" + fence("cd /srv/bm/src && scripts/rebuild-live.sh")],
        rollback: "",
      },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy this command" }));
    await waitFor(() => expect(screen.getByText("Couldn't copy, select the text instead")).toBeTruthy());
    expect(window.getSelection()?.toString()).toBe("cd /srv/bm/src && scripts/rebuild-live.sh");
  });

  it("links the ticket it is about, the tickets it blocks, and known references in the text", () => {
    const d = decision({
      kind: "question",
      question: "The restore proof (APP-70) needs one run. Also see ZZZ-9.",
      about: [{ ticketId: "t70", ref: "APP-70", title: "Restore proof" }],
      blocks: [{ ticketId: "t70", ref: "APP-70", title: "Restore proof" }, { ticketId: "t71", ref: "APP-71", title: "Release" }],
      refs: { "APP-70": { ticketId: "t70", ref: "APP-70", title: "Restore proof" } },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    // (BOS-1236) The ticket is a small chip in the head line (its title is the tooltip) and the text still links known references.
    const links = screen.getAllByRole("link", { name: "APP-70" });
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["#/tickets/t70", "#/tickets/t70"]);
    expect(links[0]!.getAttribute("title")).toBe("Restore proof");
    expect(screen.getByText("Holds up APP-70 +1 more")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "ZZZ-9" })).toBeNull();
    expect(screen.getByRole("heading", { name: /ZZZ-9/ })).toBeTruthy();
  });

  it("says in words that an agent is waiting on the owner, and when it is due (BOS-1236)", () => {
    render(<Decisions decisions={[decision({ blocks: [], dueDate: "2026-11-14T12:00:00Z", parts: { blocking: 0, urgency: 0, age: 0, liveRun: 5 } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("CEO is waiting on you")).toBeTruthy();
    expect(screen.getByText(/^Due .*\b1[3-5]\b/)).toBeTruthy();
    expect(screen.queryByText(/Holds up/)).toBeNull();
  });

  it("shows no score line or number for a card scoring 0 (BOS-804)", () => {
    const { container } = render(<Decisions decisions={[decision({ score: 0, parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 }, reasons: ["Raised just now"], ageReason: "Raised just now", blocks: [] })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.queryByText(/Score 0/)).toBeNull();
    expect(screen.queryByText(/for waiting/)).toBeNull();
    expect(screen.queryByLabelText(/^Score/)).toBeNull();
    expect(container.querySelector(".parts")).toBeNull();
  });

  it("says how long ago a card was raised, not 'just now', once it is minutes old (BOS-804)", () => {
    const eightMin = new Date(Date.now() - 8 * 60_000).toISOString();
    // The server sends the age as a rank reason too ("Raised just now" under an hour): the card must not
    // repeat it beside the "8 min ago" label, or it contradicts itself.
    render(<Decisions decisions={[decision({ createdAt: eightMin, reasons: ["Raised just now"], ageReason: "Raised just now" })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("8 min ago")).toBeTruthy();
    expect(screen.queryByText("just now")).toBeNull();
  });

  it("shows the age once, in the head line, and none of the rank's reason sentences (BOS-804, BOS-1236)", () => {
    const hours = new Date(Date.now() - 3 * 3_600_000).toISOString();
    render(<Decisions decisions={[decision({ createdAt: hours, reasons: ["Open a while (about 3 hours)", "Blocks 1 ticket"], ageReason: "Open a while (about 3 hours)" })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getAllByText("3h ago")).toHaveLength(1);
    expect(screen.queryByText("Open a while (about 3 hours)")).toBeNull();
    expect(screen.queryByText("Blocks 1 ticket")).toBeNull();
  });

  it("shows the age in hours and days as the card gets older (BOS-804)", () => {
    const hours = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const { unmount } = render(<Decisions decisions={[decision({ createdAt: hours })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("3h ago")).toBeTruthy();
    unmount();
    const days = new Date(Date.now() - 5 * 86_400_000).toISOString();
    render(<Decisions decisions={[decision({ createdAt: days })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("5d ago")).toBeTruthy();
  });

  it("still says 'just now' for a card raised in the last minute (BOS-804)", () => {
    render(<Decisions decisions={[decision()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("just now")).toBeTruthy();
  });

  it("says why an answer was refused", async () => {
    stubFetchByUrl({
      "/api/companies/c1/company-lessons": { lessons: [] },
      "/api/decisions/tally": { open: 1, waiting: 0 },
      "/api/decisions/d1/answer": () => new Response(JSON.stringify({ error: "invalid_answer", message: "That ticket is already done." }), { status: 422 }),
    });
    render(<Decisions decisions={[decision()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep $60" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't send your answer: That ticket is already done. Your note is kept; try again.");
  });

  it("is empty with the right illustration: done when idle, busy while agents work", () => {
    // Another company's decisions are named, one click from switching to it.
    const onPick = vi.fn();
    const other = render(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} elsewhere={[{ id: "c2", name: "HolidayHours", count: 9 }]} onPickCompany={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: "9 need you in HolidayHours" }));
    expect(onPick).toHaveBeenCalledWith("c2");
    other.unmount();
    const { rerender } = render(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByRole("img", { name: "Nothing needs you" })).toBeTruthy();
    rerender(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={2} onAnswered={() => {}} />);
    expect(screen.getByRole("img", { name: "Agents at work, nothing needs you" })).toBeTruthy();
    expect(screen.getByText(/2 agents are working/)).toBeTruthy();
  });

  it("shows the evidence on a stalled run and what each button does", async () => {
    const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const evidence = {
      runId: "r1",
      agent: "CEO",
      ticketId: "t1",
      ticket: "Checkout error states",
      startedAt: ago(40),
      lastEventAt: ago(14),
      lastStep: { seq: 3, type: "run.update", at: ago(14), event: { update: { kind: "tool_call", title: "Run npm test", status: "in_progress" } } },
      runner: { connected: false, lastSeenAt: ago(20) },
      waitingOnOwner: false,
    };
    const items = [1, 2, 3, 4, 5, 6].map((n) => ({ seq: n, type: "run.update", at: ago(30 - n), event: { update: { kind: "tool_call", title: `Step ${n}`, status: "done" } } }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ run: { id: "r1", endedAt: null }, items, next: 6, more: false }), { status: 200 })));
    render(
      <Decisions
        decisions={[decision({ kind: "stalled_run", question: "CEO has sent nothing for 14 minutes.", options: ["Keep waiting", "Cancel run"], recommendedOption: "Keep waiting", evidence })]}
        companies={[company]}
        loaded
        agentsWorking={0}
        onAnswered={() => {}}
      />,
    );
    expect(screen.getByRole("link", { name: "Checkout error states" }).getAttribute("href")).toBe("#/tickets/t1");
    expect(screen.getByText("Last activity 14 min ago: Run npm test in_progress")).toBeTruthy();
    expect(screen.getByText("Runner: offline since", { exact: false })).toBeTruthy();
    expect(screen.getByText("It is not waiting on you.")).toBeTruthy();
    // (BOS-1236) Each line sits under its own button, which it describes.
    expect(screen.getByText("Stops it; message the agent on the task to start again.")).toBeTruthy();
    expect(screen.getByText("You'll be asked again in 30 minutes if it stays quiet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel run" }).getAttribute("aria-describedby")).toBeTruthy();
    expect((await screen.findByRole("link", { name: "See the whole run" })).getAttribute("href")).toBe("#/runs/r1");
    expect(screen.queryByText("Step 1")).toBeNull();
    expect(screen.getByText("Step 6")).toBeTruthy();
  });

  it("gives a stalled run's age in one wording, the same as its Raised line (BOS-888)", () => {
    // 119 minutes: the card used to say "for 119 minutes" and "119 min ago" is "1h ago" (age.ts floors).
    const at = new Date(Date.now() - 119 * 60_000).toISOString();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ run: { id: "r1", endedAt: null }, items: [], next: 0, more: false }), { status: 200 })));
    const evidence = { runId: "r1", agent: "CEO", ticketId: null, ticket: null, startedAt: at, lastEventAt: at, lastStep: null, runner: { connected: true, lastSeenAt: null }, waitingOnOwner: false };
    render(<Decisions decisions={[decision({ kind: "stalled_run", createdAt: at, question: "CEO has sent nothing for 119 minutes.", options: ["Keep waiting", "Cancel run"], recommendedOption: "Keep waiting", evidence })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("Last activity 1h ago", { exact: false })).toBeTruthy();
    // The Raised line is the same age in its long words, and both floor 119 minutes to the same hour.
    expect(document.querySelector(".head-line time")?.textContent).toBe("1h ago");
    expect(screen.queryByText(/119 minutes ago/)).toBeNull();
    expect(screen.queryByText(/2 hours ago/)).toBeNull();
  });

  it("says when a stalled run never gave a sign of life", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ run: { id: "r1", endedAt: null }, items: [], next: 0, more: false }), { status: 200 })));
    const evidence = { runId: "r1", agent: "CEO", ticketId: null, ticket: null, startedAt: new Date().toISOString(), lastEventAt: null, lastStep: null, runner: { connected: true, lastSeenAt: null }, waitingOnOwner: true };
    render(<Decisions decisions={[decision({ kind: "stalled_run", options: ["Cancel run"], evidence })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("No sign of life since it was sent to the runner.")).toBeTruthy();
    expect(screen.getByText("Runner: connected.")).toBeTruthy();
    expect(screen.getByText("It is waiting on you for a permission answer.")).toBeTruthy();
  });
});

describe("permission cards", () => {
  it("say first when everything happens in a temporary folder", () => {
    const explain = { title: "Saruman wants to run a command", summary: "Deletes files (/tmp/mut).", effect: "deletes" as const, command: "rm -rf /tmp/mut", scratch: { note: "Works only in a temporary folder (/tmp): every file it changes or deletes is there.", unchecked: [] } };
    render(<Decisions decisions={[decision({ kind: "permission", question: "ignored", options: ["Allow once", "Deny"], recommendedOption: "Allow once", context: { type: "permission", explain } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("Temporary folder only")).toBeTruthy();
    expect(screen.getByText(/Works only in a temporary folder/)).toBeTruthy();
  });

  it("says where a push goes, links its ticket branch and shows danger in red", () => {
    const ticketId = "11111111-2222-4333-8444-555555555555";
    const explain = { title: "Dev wants to run a command", summary: "Pushes to its ticket branch. Pushes to main.", effect: "pushes" as const, command: "git push origin HEAD:main", push: { kind: "ticket" as const, headline: "Pushes to its ticket branch", ticketId, ref: "BOS-208", warnings: ["Pushes to main."], dangerous: true } };
    render(<Decisions decisions={[decision({ kind: "permission", question: "ignored", options: ["Allow once", "Deny"], recommendedOption: "Deny", context: { type: "permission", explain } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByRole("link", { name: "BOS-208" }).getAttribute("href")).toBe(`#/tickets/${ticketId}`);
    expect(screen.getByText("Pushes to main.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Pushes to main.");
    expect(screen.getByRole("button", { name: "Deny" }).className).toContain("primary");
  });

  it("lead with plain words and keep the command behind a fold", () => {
    const explain = { title: "Wiki Maintainer wants to run a command", summary: "Only reads information (the machine's memory); it doesn't change anything.", effect: "reads" as const, command: "grep MemTotal /proc/meminfo", reason: "Check how much memory is available" };
    render(<Decisions decisions={[decision({ kind: "permission", question: "ignored", options: ["Allow once", "Deny"], recommendedOption: "Allow once", context: { type: "permission", explain } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    // (BOS-1236) The question says what the command does; the card has Does / For / Command rows.
    expect(screen.getByRole("heading", { name: "Let CEO run a command that only reads files?" })).toBeTruthy();
    expect(screen.getByText("Reads only")).toBeTruthy();
    expect(screen.getByText(explain.summary, { exact: false })).toBeTruthy();
    const rows = [...document.querySelectorAll(".facts dt")].map((t) => t.textContent);
    expect(rows).toEqual(["Does", "For", "Command"]);
    expect(screen.getByText("Check how much memory is available", { exact: false })).toBeTruthy();
    // A short command shows in full; it appears once.
    expect(document.body.textContent!.split("grep MemTotal").length).toBe(2);
    expect(screen.queryByText("Show the exact command")).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    // Each button says what it sets off, and describes the button.
    expect(screen.getByText("The command runs this one time. CEO carries on.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow once" }).getAttribute("aria-describedby")).toBeTruthy();
  });

  it("folds a command longer than three lines behind 'Show the exact command' (BOS-1236)", () => {
    const command = "set -e\ncd /srv/app\nnpm ci\nnpm test";
    const explain = { title: "Dev wants to run a command", summary: "Runs the tests.", effect: "changes" as const, command };
    render(<Decisions decisions={[decision({ kind: "permission", question: "ignored", options: ["Allow once", "Deny"], recommendedOption: "Allow once", context: { type: "permission", explain } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const details = screen.getByText("Show the exact command").closest("details")!;
    expect(details.hasAttribute("open")).toBe(false);
    expect(details.textContent).toContain("npm ci");
  });
});

describe("Allow always", () => {
  const explain = { title: "Researcher wants to use a tool", summary: "Uses the tool.", effect: "unknown" as const };
  it("offers the scopes as buttons and says where the rule went", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));
    const always = [{ label: "Always allow crawl4ai's md tool" }, { label: "Always allow every crawl4ai tool" }];
    render(<Decisions decisions={[decision({ kind: "permission", options: ["Allow once", ...always.map((a) => a.label), "Deny"], context: { type: "permission", explain, always } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByRole("button", { name: "Always allow every crawl4ai tool" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Always allow crawl4ai's md tool" }));
    await waitFor(() => expect(screen.getByText(/Saved as a rule for every agent\./)).toBeTruthy());
  });
  it("shows the rule as a sentence before saving, defaults to this agent, and sends the scope picked", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const always = [{ label: "Always allow crawl4ai's md tool", what: "use crawl4ai's md tool" }];
    render(<Decisions decisions={[decision({ kind: "permission", options: ["Allow once", always[0]!.label, "Deny"], context: { type: "permission", explain, always, alwaysAgent: { id: "a1", name: "Researcher" } } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByText("Always allow Researcher to use crawl4ai's md tool.")).toBeTruthy();
    expect((screen.getByLabelText("Researcher only") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText("Every agent in this company"));
    expect(screen.getByText("Always allow any agent to use crawl4ai's md tool.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: always[0]!.label }));
    await waitFor(() => expect(screen.getByText(/Saved as a rule for every agent\. To undo it, remove it under Settings → Permissions\./)).toBeTruthy());
    const answerCall = fetchMock.mock.calls.find((c) => (c[0] as unknown as string) === "/api/decisions/d1/answer") as unknown as [string, { body: string }];
    expect(JSON.parse(answerCall[1].body)).toMatchObject({ answer: always[0]!.label, alwaysScope: "company" });
  });
  // BOS-2188: how long the rule lasts; "always" stays the default, so an owner who doesn't look gets what they got before.
  it("sends 'always' by default and the duration picked otherwise", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const always = [{ label: "Always allow crawl4ai's md tool", what: "use crawl4ai's md tool" }];
    const d = decision({ kind: "permission", options: ["Allow once", always[0]!.label, "Deny"], context: { type: "permission", explain, always, alwaysAgent: { id: "a1", name: "Researcher" } } });
    const sent = () => JSON.parse((fetchMock.mock.calls.find((c) => (c[0] as string) === "/api/decisions/d1/answer")![1] as { body: string }).body);
    const { unmount } = render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect((screen.getByLabelText("Always (until you remove it)") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: always[0]!.label }));
    await waitFor(() => expect(screen.getByText(/Saved as a rule for Researcher\./)).toBeTruthy());
    expect(sent()).toMatchObject({ alwaysScope: "agent", alwaysTtl: "always" });
    unmount();
    fetchMock.mockClear();
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByLabelText("For 1 hour"));
    fireEvent.click(screen.getByRole("button", { name: always[0]!.label }));
    await waitFor(() => expect(screen.getByText(/Saved as a rule for Researcher, for 1 hour\./)).toBeTruthy());
    expect(sent()).toMatchObject({ alwaysTtl: "hour" });
  });
  it("no longer explains a button that isn't there (BOS-1236)", () => {
    render(<Decisions decisions={[decision({ kind: "permission", options: ["Allow once", "Deny"], context: { type: "permission", explain: { ...explain, alwaysNote: "Boss Man doesn't offer 'always' for commands that change, delete, push or use the network." } } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.queryByText(/doesn't offer 'always'/)).toBeNull();
  });

  it("shows a proposed rule's explanation and folds the exact rule away", () => {
    const d = decision({
      kind: "question",
      question: "The CEO proposes a rule: Allow GitHub reads\n\nAgents can read from GitHub without asking you. It would not catch pushes.",
      options: ["Add this rule", "Don't add"],
      recommendedOption: "Add this rule",
      context: { type: "rule_proposal", rule: { name: "Allow GitHub reads", outcome: "allow", match: { titlePattern: "^mcp__github__(get|list)_", safeOnly: true } } },
    });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.getByRole("heading", { name: "The CEO proposes a rule: Allow GitHub reads" })).toBeTruthy();
    expect(screen.getByText(/Agents can read from GitHub without asking you/)).toBeTruthy();
    const fold = screen.getByText("The exact rule").closest("details")!;
    expect(fold.open).toBe(false);
    expect(fold.textContent).toContain("^mcp__github__(get|list)_");
    expect(fold.textContent).toContain("Then: Allow");
    expect(screen.getByRole("button", { name: "Add this rule Recommended" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Write my own answer" })).toBeTruthy();
  });
});

describe("owner asks with steps", () => {
  it("shows the steps as a numbered list and what the agent tried first, collapsed", () => {
    const d = decision({
      kind: "question",
      question: "Please update the runners.",
      options: ["Done"],
      recommendedOption: "Done",
      context: { type: "question", steps: ["Open Settings → Server and runner.", "Click Build and update runners."], triedFirst: "Tried from the run; no host access." },
    });
    const { container } = render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const items = container.querySelectorAll("ol[data-steps] > li");
    expect(Array.from(items).map((li) => li.textContent)).toEqual(["Open Settings → Server and runner.", "Click Build and update runners."]);
    const tried = screen.getByText(/tried first/).closest("details")!;
    expect(tried.open).toBe(false);
    expect(tried.textContent).toMatch(/no host access/);
  });

  it("shows how the host steps were proven as a banner above them (R11, DR-024)", () => {
    const card = (proof: NonNullable<NonNullable<Decision["context"]>["lint"]>["proof"]) =>
      decision({ id: proof!.rehearsed ? "d1" : "d2", kind: "question", question: "Restart Tailscale?", options: ["Done"], recommendedOption: "Done", context: { type: "question", steps: ["Run docker compose up -d."], lint: { warn: [], proof } } });
    const { container } = render(<Decisions decisions={[card({ rehearsed: true, script: "tailscale", commit: "0123abcd9" }), card({ rehearsed: false, part: "the login with your own Tailscale account" })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(container.querySelector("[data-proof=rehearsed]")?.textContent).toBe("Tried on a test machine at 0123abc (tailscale).");
    expect(container.querySelector("[data-proof=not-rehearsed]")?.textContent).toBe("First time on a real machine: the login with your own Tailscale account");
  });
});

describe("references in steps and folded text", () => {
  it("links a reference inside a step and inside the folded part of a long question", () => {
    const refs = { "BOS-70": { ticketId: "t70", title: "Restore proof", ref: "BOS-70" } };
    const long = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const d = decision({
      kind: "question",
      question: `Run it.\n\n${long}\nSee BOS-70.`,
      options: ["Done"],
      recommendedOption: "Done",
      context: { type: "question", steps: ["Follow the steps on BOS-70."] },
      refs,
    } as never);
    const { container } = render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(container.querySelector("ol[data-steps] a")?.getAttribute("href")).toBe("#/tickets/t70");
    fireEvent.click(screen.getByRole("button", { name: /Show all/ }));
    expect(Array.from(container.querySelectorAll("a")).filter((a) => a.getAttribute("href") === "#/tickets/t70").length).toBe(2);
  });
});

describe("raised time", () => {
  it("every card kind shows how long ago it was raised, with the exact time on hover (BOS-804)", () => {
    const earlier = "2026-10-20T09:30:00.000Z";
    const now = new Date().toISOString();
    const kinds = ["budget", "question", "permission", "approval"];
    const ds = kinds.map((kind, i) => decision({ id: `d${i}`, kind, createdAt: i === 0 ? earlier : now, question: `Card ${kind}` }));
    render(<Decisions decisions={ds} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const times = Array.from(document.querySelectorAll("time"));
    expect(times).toHaveLength(4);
    // Old cards say how many days, as the Plan page does; the flat Notifications wording is on hover.
    expect(times[0]!.textContent).toMatch(/^\d+d ago$/);
    expect(times[0]!.getAttribute("title")).toBe(when(earlier));
    expect(times[1]!.textContent).toBe("just now");
    expect(times[1]!.getAttribute("title")).toBe(when(now));
  });

  it("Reassign on a stale-blocker card opens a picker of that company's agents, and won't send without a pick", async () => {
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(url.startsWith("/api/tickets/") ? { assigneeAgentId: "a1" } : { ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const co: Company = { ...company, agents: [{ id: "a1", name: "Celebrimbor", title: "Dev" }, { id: "a2", name: "Galadriel", title: "QA" }] as Company["agents"] };
    const other: Company = { id: "c2", name: "Other Co", mission: null, paused: false, agents: [{ id: "x1", name: "Elsewhere" }] as Company["agents"] };
    const d = decision({ kind: "stale_blocker", question: "A is stuck.", options: ["Chase", "Reassign", "Let the CEO decide", "Drop dependency"], recommendedOption: "Chase", context: { type: "stale_blocker", blockerTicketId: "t9" } });
    render(<Decisions decisions={[d]} companies={[co, other]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Reassign" }));
    await waitFor(() => expect(screen.getByText("(has it now)")).toBeTruthy());
    expect(screen.getByRole("radio", { name: /Galadriel, QA/ })).toBeTruthy();
    expect(screen.queryByText(/Elsewhere/)).toBeNull();
    expect(fetch).not.toHaveBeenCalledWith("/api/decisions/d1/answer", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "Reassign to the one I picked" }));
    expect(screen.getByRole("alert").textContent).toBe("Pick who should take this ticket.");

    fireEvent.click(screen.getByRole("radio", { name: /Galadriel/ }));
    fireEvent.click(screen.getByRole("button", { name: "Reassign to the one I picked" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/decisions/d1/answer", expect.objectContaining({ body: JSON.stringify({ answer: "Reassign", assigneeAgentId: "a2" }) })));
  });
});

describe("model change cards (BOS-128)", () => {
  const modelChange = (over: Partial<Decision> = {}): Decision =>
    decision({
      kind: "approval",
      question: "The CEO wants to change Engineer's model setup.\n\nCurrent: Harness: Claude Code · Provider: Anthropic · Model: claude-opus-4-5 · Paid from: Claude Max\n\nProposed: Harness: OpenCode · Provider: Ollama · Model: qwen3:8b · Paid from: Ollama Cloud\n\nIt takes effect before their next run.",
      options: ["Approve", "Edit", "Reject"],
      recommendedOption: "Approve",
      context: {
        type: "model_change",
        before: { harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: "f1", fundingSourceName: "Claude Max" },
        proposed: { harness: "opencode", provider: "ollama", model: "qwen3:8b", fundingSourceId: "f2", fundingSourceName: "Ollama Cloud" },
      },
      ...over,
    });

  it("shows current vs proposed for all four fields and sends an edited setup through the same answer", async () => {
    const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url) === "/api/companies/c1/funding-sources") return new Response(JSON.stringify([
        { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" },
        { id: "f2", name: "Ollama Cloud", kind: "subscription", provider: "ollama" },
      ]), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    render(<Decisions decisions={[modelChange()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    for (const text of ["Harness", "Provider", "Paid from"]) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    expect(screen.getByText("Claude Code")).toBeTruthy();
    expect(screen.getByText("OpenCode")).toBeTruthy();
    expect(screen.getByText("Claude Max")).toBeTruthy();
    expect(screen.getByText("Ollama Cloud")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByLabelText("Harness")).toBeTruthy());
    // Only the Ollama source can pay for an Ollama model, so "Paid from" is a line and the pick follows the model (BOS-3335).
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "qwen3:14b" } });
    expect((screen.getByText("Paid from", { selector: "label" }).nextElementSibling as HTMLElement).textContent).toBe("Ollama Cloud");
    fireEvent.click(screen.getByRole("button", { name: "Save and approve" }));
    await waitFor(() => expect(fetch.mock.calls.some((c) => c[0] === "/api/decisions/d1/answer")).toBe(true));
    const call = fetch.mock.calls.find((c) => c[0] === "/api/decisions/d1/answer")!;
    expect(JSON.parse(String((call[1] as { body: string }).body))).toEqual({ answer: "Edit", modelConfig: { harness: "opencode", provider: "ollama", model: "qwen3:14b", fundingSourceId: "f2" } });
  });

  it("warns before approval when a dollar-measured source gets a model with no price (BOS-3384), and not on a subscription", async () => {
    const sourceKind = { current: "api_payg" };
    const fetch = vi.fn(async (url: string) => {
      if (String(url) === "/api/companies/c1/funding-sources") return new Response(JSON.stringify([
        { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" },
        // BOS-3377 prices Ollama Cloud's models, so a Synthetic model (no first-party price) is the unpriced case.
        { id: "f2", name: "Synthetic", kind: sourceKind.current, provider: "synthetic" },
        { id: "f4", name: "Ollama Cloud", kind: "api_payg", provider: "ollama" },
      ]), { status: 200, headers: { "content-type": "application/json" } });
      if (String(url).endsWith("/models")) return new Response(JSON.stringify({ runner: {}, api: [] }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    const warning = "Your provider still charges for this model, but Boss Man has no price for this model: its cost won't be counted, so spending limits cannot count it.";
    const card = modelChange({ context: { type: "model_change", before: { harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: "f1" }, proposed: { harness: "opencode", provider: "synthetic", model: "synthetic/kimi-k3.1-pro", fundingSourceId: "f2" } } });
    render(<Decisions decisions={[card]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    await waitFor(() => expect(screen.getByText(warning)).toBeTruthy());
    // Editing the model re-picks "Paid from" (BOS-3335), so the source and the warning follow the new model.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByLabelText("Harness")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "claude-opus-4-5" } });
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "qwen3:14b" } });
    // BOS-3485: Ollama has a price list Boss Man reads, so for an Ollama account the warning says the price is read when the model first runs.
    expect(screen.getByText("Boss Man has no price for this model yet. When an agent runs on it, Boss Man looks for the price in a published price list, then counts the cost, earlier runs included. If the list doesn't show the model, the cost isn't counted and spending limits can't include it.")).toBeTruthy();
    // BOS-3377: an Ollama Cloud model the Ollama table prices is quiet, now that the warning sees the source's provider.
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "ollama/kimi-k3.1-pro" } });
    expect(screen.queryByText(warning)).toBeNull();
  });

  it("offers the models the runner reported for an Ollama account, and says plainly when there is no list (BOS-3716)", async () => {
    const sources = [
      { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" },
      { id: "f2", name: "Ollama Cloud", kind: "subscription", provider: "ollama" },
    ];
    const lists = { current: { runner: {} as Record<string, unknown>, api: [] as unknown[] } };
    vi.stubGlobal("fetch", async (url: string) => {
      const body = String(url) === "/api/companies/c1/funding-sources" ? sources : String(url).endsWith("/models") ? lists.current : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    render(<Decisions decisions={[modelChange()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByLabelText("Harness")).toBeTruthy());
    // No list from the runner: no empty drop-down, a plain line, and the typed ID still goes through.
    await waitFor(() => expect(screen.getByText(/No model list yet for this setup/)).toBeTruthy());
    expect(screen.getByText(/ollama-cloud\/<name>/)).toBeTruthy();
    expect(screen.getByLabelText("Model").getAttribute("list")).toBeNull();
    expect(document.querySelector("datalist")).toBeNull();
  });

  it("suggests only the models the chosen account can run once the runner has a list (BOS-3716)", async () => {
    const sources = [
      { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" },
      { id: "f2", name: "Ollama Cloud", kind: "subscription", provider: "ollama" },
    ];
    const runner = { opencode: { models: [{ value: "ollama-cloud/mistral-large-4", name: "Mistral Large 4" }, { value: "ollama-cloud/kimi-k3.1-pro", name: "ollama-cloud/kimi-k3.1-pro" }, { value: "openrouter/anthropic/claude-sonnet-4", name: "Sonnet via OpenRouter" }] } };
    vi.stubGlobal("fetch", async (url: string) => {
      const body = String(url) === "/api/companies/c1/funding-sources" ? sources : String(url).endsWith("/models") ? { runner, api: [] } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    render(<Decisions decisions={[modelChange()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(document.querySelector("datalist")).not.toBeNull());
    const values = Array.from(document.querySelectorAll("datalist option")).map((o) => o.getAttribute("value"));
    expect(values).toEqual(["ollama-cloud/mistral-large-4", "ollama-cloud/kimi-k3.1-pro"]);
    expect(screen.getByLabelText("Model").getAttribute("list")).toBe(document.querySelector("datalist")!.id);
  });

  it("lists only accounts this company can use on a model-change card (BOS-3586 review)", async () => {
    const own = [
      { id: "f1", name: "Own Claude", kind: "subscription", provider: "anthropic" },
      { id: "f3", name: "Own Claude 2", kind: "subscription", provider: "anthropic" },
    ];
    stubFetchByUrl({
      "/api/companies/c1/company-lessons": { lessons: [] },
      "/api/companies/c1/funding-sources": own,
      "/api/funding-sources": [...own, { id: "other", name: "Other Co Claude", kind: "subscription", provider: "anthropic" }],
      "/api/companies/c1/models": { runner: {}, api: [] },
      "/api/decisions/tally": { open: 1, waiting: 0 },
    });
    const card = modelChange({
      context: {
        type: "model_change",
        before: { harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: "f1", fundingSourceName: "Own Claude" },
        proposed: { harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: "f1", fundingSourceName: "Own Claude" },
      },
    });
    render(<Decisions decisions={[card]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const select = (await screen.findByLabelText("Paid from")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Own Claude (Anthropic)", "Own Claude 2 (Anthropic)"]);
    expect([...select.options].some((o) => o.textContent?.includes("Other Co"))).toBe(false);
  });

  it("refuses an edited model the account can't serve before sending it (BOS-477)", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (String(url) === "/api/companies/c1/funding-sources") return new Response(JSON.stringify([
        { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" },
        { id: "f3", name: "Claude Max 2", kind: "subscription", provider: "anthropic" },
      ]), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    render(<Decisions decisions={[modelChange()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByLabelText("Harness")).toBeTruthy());

    // A DeepSeek model with only Claude accounts: no source can pay for it, said plainly, and Save is off (BOS-3335).
    fireEvent.change(screen.getByLabelText("Harness"), { target: { value: "opencode" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017" } });
    expect(screen.getByText(/No funding source can pay for this model/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save and approve" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByRole("button", { name: "Save and approve" }).closest("form")!);
    expect(fetch.mock.calls.some((c) => c[0] === "/api/decisions/d1/answer")).toBe(false);

    // A Claude model on a Claude account fits again once the program is Claude Code too (a Claude plan only works
    // there): the line names the account and Save is back on.
    fireEvent.change(screen.getByLabelText("Harness"), { target: { value: "claude" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "claude-opus-4-5" } });
    expect((screen.getByRole("button", { name: "Save and approve" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("write my own answer", () => {
  const open = (over: Partial<Decision> = {}) => {
    const d = decision({ kind: "question", question: "Merge check failed.", options: ["Run the check again", "Skip"], recommendedOption: "Run the check again", ...over });
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Write my own answer" }));
    return screen.getByRole("textbox") as HTMLTextAreaElement;
  };

  it("opens empty with the suggestion as placeholder and Send disabled", () => {
    const box = open();
    expect(box.value).toBe("");
    expect(box.placeholder).toBe("Run the check again");
    expect((screen.getByRole("button", { name: "Send my answer" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Tab on the empty box accepts the suggestion", () => {
    const box = open();
    fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe("Run the check again");
    expect((screen.getByRole("button", { name: "Send my answer" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("the Use suggestion link does the same and Tab does nothing once there is text", () => {
    const box = open();
    fireEvent.click(screen.getByRole("button", { name: "Use suggestion" }));
    expect(box.value).toBe("Run the check again");
    expect(screen.queryByRole("button", { name: "Use suggestion" })).toBeNull();
    fireEvent.change(box, { target: { value: "mine" } });
    expect(fireEvent.keyDown(box, { key: "Tab" })).toBe(true);
    expect(box.value).toBe("mine");
  });

  it("whitespace alone does not enable Send", () => {
    const box = open();
    fireEvent.change(box, { target: { value: "   " } });
    expect((screen.getByRole("button", { name: "Send my answer" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("attaching a picture or file to my own answer (BOS-759)", () => {
  const IMG = "11111111-2222-3333-4444-555555555555";
  const openWithFetch = () => {
    const d = decision({ kind: "question", question: "Which screen is wrong?", options: ["The list", "The detail"], recommendedOption: "The list", blocks: [{ ticketId: "t1", ref: "APP-3", title: "Checkout" }] });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/companies/c1/images") {
        const { name } = JSON.parse(String(init!.body)) as { name: string };
        return new Response(JSON.stringify({ markdown: `![${name}](/api/ticket-images/${IMG})` }), { status: 201 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);
    render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Write my own answer" }));
    return { fetch, box: screen.getByLabelText("Your answer, in your own words") as HTMLTextAreaElement };
  };
  const send = () => screen.getByRole("button", { name: "Send my answer" }) as HTMLButtonElement;

  it("pastes a screenshot, shows it under the box, and sends its link on the end of the answer", async () => {
    const { fetch, box } = openWithFetch();
    expect(screen.getByRole("button", { name: "Attach file" })).toBeTruthy();
    const file = new File([new Uint8Array([137, 80, 78, 71])], "wrong.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [file], getData: () => "" } });
    await waitFor(() => expect(screen.getByRole("img", { name: "wrong.png" })).toBeTruthy());
    expect(box.value).toBe("");
    // Uploaded through the message box's own route, onto the ticket the card is about.
    const [url, init] = fetch.mock.calls.find((c) => c[0] === "/api/companies/c1/images") as unknown as [string, RequestInit];
    expect(url).toBe("/api/companies/c1/images");
    expect(JSON.parse(String(init.body))).toMatchObject({ name: "wrong.png", ticketId: "t1" });
    // An attachment alone is enough to send.
    expect(send().disabled).toBe(false);
    fireEvent.change(box, { target: { value: "It's the detail screen." } });
    fireEvent.click(send());
    await waitFor(() => expect(fetch.mock.calls.some((c) => c[0] === "/api/decisions/d1/answer")).toBe(true));
    const [, answer] = fetch.mock.calls.find((c) => c[0] === "/api/decisions/d1/answer") as unknown as [string, RequestInit];
    expect(JSON.parse(String(answer.body))).toEqual({ answer: `It's the detail screen.\n![wrong.png](/api/ticket-images/${IMG})`, custom: true });
  });

  it("a removed attachment is not sent", async () => {
    const { fetch, box } = openWithFetch();
    const file = new File([new Uint8Array([137, 80, 78, 71])], "wrong.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [file], getData: () => "" } });
    await waitFor(() => expect(screen.getByRole("img", { name: "wrong.png" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.change(box, { target: { value: "Only text." } });
    fireEvent.click(send());
    await waitFor(() => expect(fetch.mock.calls.some((c) => c[0] === "/api/decisions/d1/answer")).toBe(true));
    const [, answer] = fetch.mock.calls.find((c) => c[0] === "/api/decisions/d1/answer") as unknown as [string, RequestInit];
    expect(JSON.parse(String(answer.body))).toEqual({ answer: "Only text.", custom: true });
  });

  it("Back to the options drops what was attached", async () => {
    const { box } = openWithFetch();
    const file = new File([new Uint8Array([137, 80, 78, 71])], "again.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [file], getData: () => "" } });
    await waitFor(() => expect(screen.getByRole("img", { name: "again.png" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Back to the options" }));
    fireEvent.click(screen.getByRole("button", { name: "Write my own answer" }));
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("approval card while the merge runs", () => {
  const approval = (over: Partial<Decision> = {}) =>
    decision({
      kind: "approval",
      question: "Merge \"Export CSV\"? Ada approved it, and it is rated medium risk.",
      options: ["Approve and merge", "Send it back"],
      recommendedOption: "Approve and merge",
      context: { type: "risk_review", ticketId: "t9" },
      ...over,
    });

  it("says who is checking and merging, and offers no approve button", async () => {
    const startedAt = new Date(Date.now() - 4 * 60_000).toISOString();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/tickets/t9/landing") return new Response(JSON.stringify({ landing: { state: "running", startedAt, startedBy: "the owner" } }), { status: 200 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );
    render(<Decisions decisions={[approval()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(await screen.findByText(/Checking and merging since .*started by the owner/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve and merge" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send it back" })).toBeNull();
  });

  it("turns an 'already being checked' refusal into a neutral notice and refreshes the card", async () => {
    let started = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/tickets/t9/landing") {
          return new Response(JSON.stringify({ landing: started ? { state: "running", startedAt: new Date().toISOString(), startedBy: "the owner" } : null }), { status: 200 });
        }
        if (url === "/api/decisions/d1/answer") {
          started = true;
          return new Response(JSON.stringify({ error: "review", message: "This ticket is already being checked and merged." }), { status: 409 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );
    render(<Decisions decisions={[approval()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve and merge" }));
    expect(await screen.findByText(/Already being checked and merged since .*nothing more to do\./)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve and merge" })).toBeNull();
  });

  it("a workflow-change card says why Apply and Skip are greyed out until a reason is typed (BOS-799)", () => {
    const change = decision({
      kind: "approval",
      question: "Apply this workflow change?",
      options: ["Apply the change", "Skip the change"],
      recommendedOption: "Apply the change",
      context: { type: "workflow_change" },
    });
    render(<Decisions decisions={[change]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const apply = screen.getByRole("button", { name: "Apply the change Recommended" });
    expect((apply as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Skip the change" }) as HTMLButtonElement).disabled).toBe(true);
    expect(apply.getAttribute("title")).toBe("Type a reason above to Apply or Skip");
    expect(screen.getByText("Type a reason above to Apply or Skip")).toBeTruthy();

    const box = screen.getByLabelText(/Why \(shown on the Changes table, required\)/) as HTMLTextAreaElement;
    fireEvent.click(apply);
    expect(document.activeElement === box).toBe(true);

    fireEvent.change(box, { target: { value: "Adds a skill; waits for BOS-172" } });
    expect(screen.queryByText("Type a reason above to Apply or Skip")).toBeNull();
    expect((screen.getByRole("button", { name: "Apply the change Recommended" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Apply the change Recommended" }).getAttribute("title")).toBeNull();
  });

  it("other card kinds never show the reason hint (BOS-799)", () => {
    const ask = decision({ kind: "budget", question: "Raise the budget?", context: undefined });
    render(<Decisions decisions={[ask]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(screen.queryByText("Type a reason above to Apply or Skip")).toBeNull();
    expect((screen.getByRole("button", { name: "Raise to $80 Recommended" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
