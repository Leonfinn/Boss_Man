// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORK_KINDS, WORK_KIND_SWITCHES, workKindSpend, type WorkKind, type WorkKindSpend } from "@boss-man/shared";
import type { Company } from "../src/api";
import { WorkOutsideTicketsSettings } from "../src/pages/settings/WorkOutside";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

const kind = (k: WorkKind, position: string | null, extra: Record<string, unknown> = {}) => ({
  kind: k,
  label: WORK_KINDS[k].label,
  position,
  live: WORK_KIND_SWITCHES[k].live,
  ...extra,
});

const baseKinds = () => [
  kind("chat", null, { live: true }),
  kind("colleagues", "wake", { live: true }),
  kind("idle", "ceo_replans", { live: false }),
  kind("manager_cards", "ceo_first", { live: true, warning: "The CEO handled 3 cards in the last 14 days. With “Straight to me”, those would come to you instead.", ceoHandled14d: 3 }),
  kind("workflow_report", "daily", { live: true }),
  kind("old_cards", null, { live: true }),
  kind("stuck_watch", "boss_only", { live: true }),
  kind("merge_line", null, { live: true }),
  kind("booked_checks", null, { live: true }),
  kind("engagements", "ceo_first", { live: true }),
  kind("update_alerts", "ceo_first", { live: true, warning: "The CEO handled 1 card in the last 14 days. With “Straight to me”, it would come to you instead." }),
  kind("plan_at_risk", "roadmap_only", { live: true }),
  kind("security", "ceo_first", { live: true, warning: "The CEO handled 0 cards in the last 14 days." }),
  kind("feedback", null, { live: true }),
  kind("restart", null, { live: true }),
  kind("ticket_work", null, { live: true }),
  kind("meaning_search", "words_only", { live: true }),
  kind("second_opinion", "rules_only", { live: true }),
  kind("wiki_upkeep", "after_work", { live: true }),
];

const to = new Date();
const from = new Date(to.getTime() - 14 * 86_400_000);
const spend = (over: Partial<WorkKindSpend> = {}): WorkKindSpend =>
  over.outsideTickets
    ? (over as WorkKindSpend)
    : workKindSpend({
        from: from.toISOString(),
        to: to.toISOString(),
        rows: [
          { what: "run", reason: "owner_chat", onTicket: false, source: "max", runs: 584, costMicros: 79_140_000, changedNothing: 22, changedRecorded: 41 },
          { what: "run", reason: "nudge", onTicket: false, source: "max", runs: 3, costMicros: 0 },
          { what: "call", reason: "wiki_embeddings", onTicket: false, source: "router", runs: 1_210, costMicros: 840_000 },
        ],
        totals: { outsideTickets: [] },
        sourceNames: { max: "Claude Max", router: "OpenRouter" },
      });

function setup(
  positions = baseKinds(),
  figures: WorkKindSpend = spend(),
  put: (url: string, init?: RequestInit) => Response | Promise<Response> = () => new Response(JSON.stringify({ kinds: positions }), { status: 200, headers: { "content-type": "application/json" } }),
) {
  const stub = stubFetchByUrl({
    "/api/companies/c1/work-kind-positions": { kinds: positions },
    "/api/companies/c1/work-kinds?*": figures,
  });
  const base = globalThis.fetch as unknown as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if ((init?.method ?? "GET").toUpperCase() === "PUT") {
        stub.stub.calls.push(`PUT ${url}`);
        return put(url, init);
      }
      return base(input, init);
    }),
  );
  return Object.assign(render(<WorkOutsideTicketsSettings company={company} />), { calls: stub.stub.calls });
}

describe("Settings → Work outside tickets (BOS-5041)", () => {
  it("shows every live kind with its positions and the shared lose/still words, and chat as always on with no switch", async () => {
    setup();
    const page = await screen.findByTestId("work-outside");
    expect(await screen.findByTestId("work-outside-row-chat")).toBeTruthy();
    expect(within(page).getByText("Always on")).toBeTruthy();
    expect(within(page).getByText(WORK_KIND_SWITCHES.chat.noSwitch!)).toBeTruthy();
    expect(within(screen.getByTestId("work-outside-row-chat")).queryAllByRole("radio")).toHaveLength(0);

    for (const k of ["colleagues", "manager_cards", "workflow_report", "stuck_watch", "engagements", "update_alerts", "plan_at_risk", "security", "meaning_search", "second_opinion", "wiki_upkeep"] as const) {
      const row = screen.getByTestId(`work-outside-row-${k}`);
      const def = WORK_KIND_SWITCHES[k];
      expect(within(row).getAllByRole("radio"), k).toHaveLength(def.positions.length);
      const view = baseKinds().find((x) => x.kind === k)!;
      const cur = def.positions.find((p) => p.id === view.position)!;
      expect(row.textContent, k).toContain(cur.lose);
      expect(row.textContent, k).toContain(cur.still);
      const defaultPos = def.positions.find((p) => p.id === def.default)!;
      expect(row.textContent, k).toContain(`${defaultPos.label} (default)`);
      if (def.noOff) expect(row.textContent, k).toContain(def.noOff);
    }
    expect(screen.getByTestId("work-outside-row-chat").textContent).toContain("Chat with you");
    const expectedShown = baseKinds().filter((k) => k.live && (k.kind === "chat" || WORK_KIND_SWITCHES[k.kind].store !== "none"));
    expect(screen.getAllByTestId(/^work-outside-figures-/).map((el) => el.dataset.testid).sort()).toEqual(
      expectedShown.map((k) => `work-outside-figures-${k.kind}`).sort(),
    );
  });

  it("shows only kinds whose step-down is live, and hides kinds with no switch", async () => {
    setup(baseKinds().map((k) => (k.kind === "idle" ? { ...k, live: false } : k)));
    await screen.findByTestId("work-outside-row-colleagues");
    expect(screen.queryByTestId("work-outside-row-idle")).toBeNull();
    expect(screen.queryByTestId("work-outside-row-old_cards")).toBeNull();
    expect(screen.queryByTestId("work-outside-row-feedback")).toBeNull();
    expect(screen.queryByTestId("work-outside-row-merge_line")).toBeNull();
    expect(screen.queryByTestId("work-outside-row-booked_checks")).toBeNull();
    expect(screen.queryByTestId("work-outside-row-restart")).toBeNull();
    expect(screen.queryByTestId("work-outside-row-ticket_work")).toBeNull();
    expect(screen.getByRole("heading", { name: "Talking" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Cards and alerts" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Upkeep and reports" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Boss Man's own model calls" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Idle-team alerts" })).toBeNull();
  });

  it("shows the 14-day figures, changed-nothing counts, zero runs, and Boss Man's own calls", async () => {
    setup();
    await screen.findByTestId("work-outside-row-chat");
    const fig = (k: string) => screen.getByTestId(`work-outside-figures-${k}`).textContent ?? "";
    expect(fig("chat")).toBe("Last 14 days: 584 runs · $79.14 · 22 of 41 recorded runs changed nothing");
    expect(fig("colleagues")).toBe("Last 14 days: 3 runs · $0.00");
    expect(fig("wiki_upkeep")).toBe("Last 14 days: no runs yet");
    expect(fig("meaning_search")).toBe("Last 14 days: 1,210 calls · $0.84 · not an agent run");
    expect(screen.getByTestId("work-outside-row-manager_cards").textContent).toContain("The CEO handled 3 cards in the last 14 days.");
  });

  it("shows cost not known when every run has no known price", async () => {
    const figures = spend({
      outsideTickets: {
        kinds: [{ kind: "colleagues", label: "Messages between agents", note: "", bossOwn: false, runs: 4, costMicros: 0, bySource: {}, reasons: [], changedNothing: 0, changedRecorded: 0, unpricedRuns: 4 }],
        notItemised: { runs: 0, costMicros: 0, bySource: {}, reasons: [] },
        total: { runs: 4, costMicros: 0, bySource: {} },
        calls: { total: 0, bySource: {} },
        money: { total: 0, remainder: 0, overlap: 0, parts: [] },
        count: { total: 4, remainder: 0, overlap: 0, parts: [] },
      },
    } as unknown as WorkKindSpend);
    setup(baseKinds(), figures);
    await screen.findByTestId("work-outside-row-colleagues");
    expect(screen.getByTestId("work-outside-figures-colleagues").textContent).toBe("Last 14 days: 4 runs · cost not known (no price for the model)");
  });

  it("uses singular for one recorded run and localises counts", async () => {
    const figures = spend({
      outsideTickets: {
        kinds: [
          { kind: "wiki_upkeep", label: "Wiki upkeep", note: "", bossOwn: false, runs: 2, costMicros: 1_000_000, bySource: {}, reasons: [], changedNothing: 1, changedRecorded: 1, unpricedRuns: 1 },
          { kind: "colleagues", label: "Messages between agents", note: "", bossOwn: false, runs: 1_234, costMicros: 0, bySource: {}, reasons: [], changedNothing: 1_000, changedRecorded: 2_000, unpricedRuns: 1_100 },
        ],
        notItemised: { runs: 0, costMicros: 0, bySource: {}, reasons: [] },
        total: { runs: 0, costMicros: 0, bySource: {} },
        calls: { total: 0, bySource: {} },
        money: { total: 0, remainder: 0, overlap: 0, parts: [] },
        count: { total: 0, remainder: 0, overlap: 0, parts: [] },
      },
    } as unknown as WorkKindSpend);
    setup(baseKinds(), figures);
    await screen.findByTestId("work-outside-row-wiki_upkeep");
    expect(screen.getByTestId("work-outside-figures-wiki_upkeep").textContent).toBe(
      "Last 14 days: 2 runs · $1.00 · 1 of 1 recorded run changed nothing · 1 without a known price",
    );
    expect(screen.getByTestId("work-outside-figures-colleagues").textContent).toBe(
      "Last 14 days: 1,234 runs · $0.00 · 1,000 of 2,000 recorded runs changed nothing · 1,100 without a known price",
    );
  });

  it("saves a higher position at once and shows Saved beside the row", async () => {
    const before = baseKinds().map((k) => (k.kind === "colleagues" ? { ...k, position: "next_run" } : k));
    const after = before.map((k) => (k.kind === "colleagues" ? { ...k, position: "wake" } : k));
    const view = setup(before, spend(), () => new Response(JSON.stringify({ kinds: after }), { status: 200, headers: { "content-type": "application/json" } }));
    await screen.findByTestId("work-outside-row-colleagues");
    const row = screen.getByTestId("work-outside-row-colleagues");
    fireEvent.click(within(row).getByRole("radio", { name: /Wake them at once/ }));
    await waitFor(() => expect(within(row).getByRole("status").textContent).toBe("Saved"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(view.calls.some((c) => c.startsWith("PUT /api/companies/c1/work-kind-positions"))).toBe(true);
    expect((within(row).getByRole("radio", { name: /Wake them at once/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("opens the in-row warning before turning down, focuses Keep as it is, and Escape keeps it", async () => {
    setup();
    await screen.findByTestId("work-outside-row-colleagues");
    const row = screen.getByTestId("work-outside-row-colleagues");
    fireEvent.click(within(row).getByRole("radio", { name: /Pass on at their next run/ }));
    const dialog = await within(row).findByRole("alertdialog");
    expect(dialog.textContent).toContain("Turn messages between agents down to “Pass on at their next run”?");
    expect(dialog.textContent).toContain("You lose:");
    expect(dialog.textContent).toContain("Boss Man still:");
    expect(dialog.textContent).toContain("You can turn this back up here at any time.");
    const keep = within(dialog).getByRole("button", { name: "Keep as it is" });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    expect(within(dialog).getByRole("button", { name: "Switch to Pass on at their next run" })).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(within(row).queryByRole("alertdialog")).toBeNull();
    expect((within(row).getByRole("radio", { name: /Wake them at once/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("turning a kind off asks before saving and uses Turn off", async () => {
    const before = baseKinds().map((k) => (k.kind === "wiki_upkeep" ? { ...k, position: "after_work" } : k));
    const after = before.map((k) => (k.kind === "wiki_upkeep" ? { ...k, position: "off" } : k));
    setup(before, spend(), () => new Response(JSON.stringify({ kinds: after }), { status: 200, headers: { "content-type": "application/json" } }));
    await screen.findByTestId("work-outside-row-wiki_upkeep");
    const row = screen.getByTestId("work-outside-row-wiki_upkeep");
    fireEvent.click(within(row).getByRole("radio", { name: /^Off/ }));
    const dialog = await within(row).findByRole("alertdialog");
    expect(dialog.textContent).toContain("Turn wiki upkeep off?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(within(row).queryByRole("alertdialog")).toBeNull());
    expect((within(row).getByRole("radio", { name: /^Off/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("shows a failed save under the row and keeps the old setting", async () => {
    setup(baseKinds(), spend(), () => new Response(JSON.stringify({ error: "work_kind", message: "First choose which agent is the Scrum Master, under Settings → Watchdog." }), { status: 422, headers: { "content-type": "application/json" } }));
    await screen.findByTestId("work-outside-row-stuck_watch");
    const row = screen.getByTestId("work-outside-row-stuck_watch");
    fireEvent.click(within(row).getByRole("radio", { name: /Scrum Master/ }));
    await waitFor(() => expect(within(row).getByRole("alert").textContent).toBe("Not saved: First choose which agent is the Scrum Master, under Settings → Watchdog. Your setting is still Boss Man only."));
    expect((within(row).getByRole("radio", { name: /Boss Man only/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("shows the loading line and the load error wording", async () => {
    const loadingCompany = { ...company, id: "c-loading" };
    stubFetchByUrl({ "/api/companies/c-loading/work-kind-positions": () => new Promise(() => {}), "/api/companies/c-loading/work-kinds?*": () => new Promise(() => {}) });
    render(<WorkOutsideTicketsSettings company={loadingCompany} />);
    expect(document.querySelector(".loader[role='status']")).toBeTruthy();
    expect(await screen.findByText(/Loading work outside tickets/, {}, { timeout: 2500 })).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl({
      "/api/companies/c1/work-kind-positions": () => new Response(JSON.stringify({ error: "internal_error" }), { status: 500, headers: { "content-type": "application/json" } }),
      "/api/companies/c1/work-kinds?*": spend(),
    });
    render(<WorkOutsideTicketsSettings company={company} />);
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Couldn't load the switches and figures for work outside tickets. They will show when the server answers; reload the page to try now.");
  });

  it("shows an existing switch set on its own page, and shows notes from the API", async () => {
    const changed = baseKinds().map((k) => {
      if (k.kind === "stuck_watch") return { ...k, position: "scrum_master", note: "Sam is the Scrum Master." };
      if (k.kind === "plan_at_risk") return { ...k, position: "ceo_replans", note: "On for 2 of 5 milestones." };
      if (k.kind === "meaning_search") return { ...k, position: "on" };
      if (k.kind === "second_opinion") return { ...k, position: "on" };
      return k;
    });
    setup(changed);
    await screen.findByTestId("work-outside-row-stuck_watch");
    expect((within(screen.getByTestId("work-outside-row-stuck_watch")).getByRole("radio", { name: /Scrum Master/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("work-outside-row-stuck_watch").textContent).toContain("Sam is the Scrum Master.");
    expect((within(screen.getByTestId("work-outside-row-plan_at_risk")).getByRole("radio", { name: /CEO re-plans/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("work-outside-row-plan_at_risk").textContent).toContain("On for 2 of 5 milestones.");
    expect((within(screen.getByTestId("work-outside-row-meaning_search")).getByRole("radio", { name: /^On/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(screen.getByTestId("work-outside-row-second_opinion")).getByRole("radio", { name: /^On/ }) as HTMLInputElement).checked).toBe(true);
  });
});
