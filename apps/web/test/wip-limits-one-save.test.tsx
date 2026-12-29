// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WipLimits } from "../src/pages/Settings";
import type { Company } from "../src/api";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-1944: the in-progress limits and the quick-check / owner-card holds are one section with one Save, and that Save is
// muted until something changes. BOS-4466: the work-in-hand limits (per agent, whole company) are in the same section and the
// same Save, the merges-waiting field is gone, and the kept places are told in words.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", holdStartsMergesWaiting: 20, holdStartsQuickChecksQueued: null } as unknown as Company;
const WIP = { agent: 2, company: null, defaultAgent: 2 };
const HAND = { agent: 4, company: 40, kept: 3, defaults: { agent: 4, company: 40, kept: 3 } };

type Call = { url: string; method?: string; body?: string };
const routes = (calls: Call[]) => {
  const seen = (url: string, init: RequestInit | undefined, body: unknown) => {
    calls.push({ url, method: init?.method, body: init?.body as string | undefined });
    return body;
  };
  return {
    "/api/wip-limits": (url: string, init?: RequestInit) => seen(url, init, WIP),
    "/api/work-in-hand-limits": (url: string, init?: RequestInit) => seen(url, init, HAND),
    "/api/companies/c1": (url: string, init?: RequestInit) => seen(url, init, {}),
  };
};

describe("Work in hand and in progress section", () => {
  it("has one Save, muted until a field changes, and saves all endpoints together", async () => {
    const calls: Call[] = [];
    stubFetchByUrl(routes(calls));
    render(<WipLimits company={company} onChanged={() => {}} />);
    await screen.findByLabelText(/Tickets in progress, whole company/);
    const saves = screen.getAllByRole("button", { name: /^Save/ }) as HTMLButtonElement[];
    const save = saves[0]!;
    expect(saves).toHaveLength(1);
    expect(save.disabled).toBe(true);
    expect(save.className).not.toContain("primary");

    fireEvent.change(screen.getByLabelText(/whole company \(leave empty/), { target: { value: "5" } });
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(save.className).toContain("primary");
    fireEvent.change(screen.getByLabelText(/whole company \(leave empty/), { target: { value: "" } });
    expect(save.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/quick checks are queued/), { target: { value: "7" } });
    fireEvent.click(save);
    await waitFor(() => expect(calls.some((c) => c.url.includes("/api/companies/c1") && c.method === "PATCH")).toBe(true));
    expect(calls.some((c) => c.url.includes("/api/wip-limits") && c.method === "PUT")).toBe(true);
    expect(calls.find((c) => c.method === "PATCH")!.body).toContain('"holdStartsQuickChecksQueued":7');
    // The merges-waiting hold is no longer sent (nothing reads it).
    expect(calls.find((c) => c.method === "PATCH")!.body).not.toContain("holdStartsMergesWaiting");
  });

  // BOS-2196: the third limit, cards that need the owner, saves with the same one Save and is off (null) when empty.
  it("saves the 'need you' limit with the other two, and an empty box sends null", async () => {
    const calls: Call[] = [];
    stubFetchByUrl(routes(calls));
    render(<WipLimits company={company} onChanged={() => {}} />);
    const box = (await screen.findByLabelText(/Hold new starts when this many need you/)) as HTMLInputElement;
    expect(box.value).toBe("");
    fireEvent.change(box, { target: { value: "5" } });
    fireEvent.click(screen.getAllByRole("button", { name: /^Save/ })[0]!);
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const body = JSON.parse(calls.find((c) => c.method === "PATCH")!.body!) as Record<string, unknown>;
    expect(body).toEqual({ holdStartsQuickChecksQueued: null, holdStartsOwnerWaiting: 5 });
  });

  it("shows the work-in-hand limits with their defaults and the kept places, and has no merges-waiting field", async () => {
    stubFetchByUrl(routes([]));
    render(<WipLimits company={company} onChanged={() => {}} />);
    expect(((await screen.findByLabelText("Work in hand per agent")) as HTMLInputElement).value).toBe("4");
    expect((screen.getByLabelText("Work in hand, whole company") as HTMLInputElement).value).toBe("40");
    expect(screen.getByTestId("kept-places").textContent).toMatch(/The last 3 places are kept/);
    expect(screen.getByTestId("kept-places").textContent).toMatch(/An agent's own urgent or live-fix mark does not take one/);
    expect(screen.queryByLabelText(/merges are waiting/)).toBeNull();
  });

  it("won't save a work-in-hand limit below the in-progress one, and says why", async () => {
    const calls: Call[] = [];
    stubFetchByUrl(routes(calls));
    render(<WipLimits company={company} onChanged={() => {}} />);
    const agent = (await screen.findByLabelText("Work in hand per agent")) as HTMLInputElement;
    const save = screen.getAllByRole("button", { name: /^Save/ })[0] as HTMLButtonElement;
    fireEvent.change(agent, { target: { value: "1" } });
    expect(save.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Work in hand per agent (1) can't be below the tickets in progress per agent (2)");
    fireEvent.change(agent, { target: { value: "2" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(save.disabled).toBe(false);
  });

  it("says why Save is off when the company's limit is not more than its kept places", async () => {
    stubFetchByUrl(routes([]));
    render(<WipLimits company={company} onChanged={() => {}} />);
    const total = (await screen.findByLabelText("Work in hand, whole company")) as HTMLInputElement;
    const save = screen.getAllByRole("button", { name: /^Save/ })[0] as HTMLButtonElement;
    fireEvent.change(total, { target: { value: "3" } });
    expect(save.disabled).toBe(true);
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain("The company's limit must be more than its 3 kept places, or no ordinary ticket could start.");
    fireEvent.change(total, { target: { value: "40" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("saves the work-in-hand limits to their own endpoint with the kept places unchanged, and there is no way to leave them empty", async () => {
    const calls: Call[] = [];
    stubFetchByUrl(routes(calls));
    render(<WipLimits company={company} onChanged={() => {}} />);
    const agent = (await screen.findByLabelText("Work in hand per agent")) as HTMLInputElement;
    const save = screen.getAllByRole("button", { name: /^Save/ })[0] as HTMLButtonElement;
    fireEvent.change(agent, { target: { value: "" } });
    expect(save.disabled).toBe(true);
    fireEvent.change(agent, { target: { value: "6" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(calls.some((c) => c.url.includes("/api/work-in-hand-limits") && c.method === "PUT")).toBe(true));
    expect(JSON.parse(calls.find((c) => c.url.includes("/api/work-in-hand-limits") && c.method === "PUT")!.body!)).toEqual({ agent: 6, company: 40, kept: 3 });
  });
});
