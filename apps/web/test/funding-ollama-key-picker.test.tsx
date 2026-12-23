// BOS-4260 review: an Ollama funding source can have its own key attached in Settings → Funding, so the card can read
// that account's balance even when companies hold different OLLAMA_API_KEY values.
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Funding } from "../src/pages/settings/Funding";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "Co", mission: null, paused: false, agents: [] } as Company;
const secrets = [
  { id: "sec-1", name: "Ollama key A", kind: "generic" },
  { id: "sec-2", name: "Ollama key B", kind: "generic" },
  { id: "sec-3", name: "Claude login", kind: "claude_oauth_token" },
];

const mockFetch = (sources: unknown[]) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    const body = url === "/api/secrets" ? secrets : url.startsWith("/api/funding-sources") ? sources : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });

describe("Ollama funding source key picker (BOS-4260)", () => {
  it("shows a key picker for an Ollama source, lists generic secrets, and sends the chosen key on create", async () => {
    const fetchMock = mockFetch([]);
    vi.stubGlobal("fetch", fetchMock);
    render(<Funding company={company} onChanged={() => {}} />);

    expect(screen.queryByLabelText("Ollama account key")).toBeNull();
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "ollama" } });
    const picker = (await screen.findByLabelText("Ollama account key")) as HTMLSelectElement;
    await waitFor(() => expect([...picker.options].map((o) => o.textContent)).toContain("Ollama key A"));
    const labels = [...picker.options].map((o) => o.textContent);
    expect(labels).toContain("Ollama key B");
    expect(labels).not.toContain("Claude login");

    fireEvent.change(screen.getByLabelText("New funding source"), { target: { value: "My Ollama" } });
    fireEvent.change(picker, { target: { value: "sec-1" } });
    fireEvent.click(screen.getByText("Add funding source"));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
      const body = JSON.parse(String(call?.[1]?.body));
      expect(body).toMatchObject({ name: "My Ollama", provider: "ollama", secretId: "sec-1" });
    });
  });

  it("pre-fills the source's key on edit and sends a changed key or a cleared key on PATCH", async () => {
    const source = { id: "f1", name: "Ollama Cloud", kind: "subscription", provider: "ollama", monthlyGrantMicros: null, cycleAnchor: null, secretId: "sec-1" };
    const fetchMock = mockFetch([source]);
    vi.stubGlobal("fetch", fetchMock);
    render(<Funding company={company} onChanged={() => {}} />);

    fireEvent.click(await screen.findByLabelText("Edit Ollama Cloud"));
    const picker = (await screen.findByLabelText("Ollama account key")) as HTMLSelectElement;
    expect(picker.value).toBe("sec-1");
    await waitFor(() => expect([...picker.options].map((o) => o.value)).toContain("sec-2"));
    fireEvent.change(picker, { target: { value: "sec-2" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
      expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ secretId: "sec-2" });
    });

    fireEvent.click(screen.getByLabelText("Edit Ollama Cloud"));
    const again = (await screen.findByLabelText("Ollama account key")) as HTMLSelectElement;
    await waitFor(() => expect([...again.options].map((o) => o.value)).toContain("sec-2"));
    fireEvent.change(again, { target: { value: "" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => {
      const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
      expect(JSON.parse(String(patches.at(-1)?.[1]?.body))).toMatchObject({ secretId: null });
    });
  });
});
