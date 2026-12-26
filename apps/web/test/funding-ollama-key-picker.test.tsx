// BOS-4260 review: an Ollama or OpenRouter funding source can have its own key attached in Settings → Funding, so
// each card reads that account's figure even when companies hold different keys. Every request is answered by URL
// through the shared stub so an unexpected call fails the test by name.
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company, FundingSource } from "../src/api";
import { Funding } from "../src/pages/settings/Funding";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
});

const company = { id: "c1", name: "Co", mission: null, paused: false, agents: [] } as Company;
const secrets = [
  { id: "sec-1", name: "Ollama key A", kind: "generic" },
  { id: "sec-2", name: "Ollama key B", kind: "generic" },
  { id: "sec-3", name: "Claude login", kind: "claude_oauth_token" },
];
const baseSource = { monthlyGrantMicros: null, cycleAnchor: null, secretId: null };

function stubFunding(sources: FundingSource[]) {
  const bodies = { posts: [] as Array<Record<string, unknown>>, patches: [] as Array<Record<string, unknown>> };
  stubFetchByUrl({
    "/api/secrets": secrets,
    "/api/funding-sources": (_url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") return sources;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.posts.push(body);
      return { id: "new-source", ...baseSource, ...body };
    },
    "/api/funding-sources/*": (url: string, init?: RequestInit) => {
      const found = sources.find((s) => url.endsWith(s.id));
      if (!found) return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
      if ((init?.method ?? "GET") !== "PATCH") return found;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.patches.push(body);
      return { ...found, ...body };
    },
  });
  return bodies;
}

describe("Ollama funding source key picker (BOS-4260)", () => {
  it("shows a key picker for an Ollama source, lists generic secrets, and sends the chosen key on create", async () => {
    const bodies = stubFunding([]);
    render(<Funding company={company} onChanged={() => {}} />);

    expect(screen.queryByLabelText("Ollama account key")).toBeNull();
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "ollama" } });
    const picker = (await screen.findByLabelText("Ollama account key")) as HTMLSelectElement;
    await waitFor(() => expect([...picker.options].map((o) => o.textContent)).toContain("Ollama key A"));
    const labels = [...picker.options].map((o) => o.textContent);
    expect(labels).toContain("None (company key)");
    expect(labels).toContain("Ollama key B");
    expect(labels).not.toContain("Claude login");

    fireEvent.change(screen.getByLabelText("New funding source"), { target: { value: "My Ollama" } });
    fireEvent.change(picker, { target: { value: "sec-1" } });
    fireEvent.click(screen.getByText("Add funding source"));
    await waitFor(() => expect(bodies.posts).toContainEqual(expect.objectContaining({ name: "My Ollama", provider: "ollama", secretId: "sec-1" })));
  });

  it("pre-fills the source's key on edit and sends a changed key or a cleared key on PATCH", async () => {
    const source = { ...baseSource, id: "f1", name: "Ollama Cloud", kind: "subscription", provider: "ollama", secretId: "sec-1" };
    const bodies = stubFunding([source]);
    render(<Funding company={company} onChanged={() => {}} />);

    fireEvent.click(await screen.findByLabelText("Edit Ollama Cloud"));
    const picker = (await screen.findByLabelText("Ollama account key")) as HTMLSelectElement;
    expect(picker.value).toBe("sec-1");
    await waitFor(() => expect([...picker.options].map((o) => o.value)).toContain("sec-2"));
    fireEvent.change(picker, { target: { value: "sec-2" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(bodies.patches.at(-1)).toMatchObject({ secretId: "sec-2" }));

    fireEvent.click(screen.getByLabelText("Edit Ollama Cloud"));
    const again = (await screen.findByLabelText("Ollama account key")) as HTMLSelectElement;
    await waitFor(() => expect([...again.options].map((o) => o.value)).toContain("sec-2"));
    fireEvent.change(again, { target: { value: "" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(bodies.patches.at(-1)).toEqual(expect.objectContaining({ secretId: null })));
  });

  it("shows the same picker for OpenRouter and sends its key on create and edit", async () => {
    const source = { ...baseSource, id: "f2", name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: "sec-2" };
    const bodies = stubFunding([source]);
    render(<Funding company={company} onChanged={() => {}} />);

    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "api_payg" } });
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openrouter" } });
    const picker = (await screen.findByLabelText("OpenRouter account key")) as HTMLSelectElement;
    await waitFor(() => expect([...picker.options].map((o) => o.textContent)).toContain("Ollama key A"));
    expect(screen.getByText(/or with OPENROUTER_API_KEY from Settings → Secrets/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("New funding source"), { target: { value: "My OpenRouter" } });
    fireEvent.change(picker, { target: { value: "sec-1" } });
    fireEvent.click(screen.getByText("Add funding source"));
    await waitFor(() => expect(bodies.posts.at(-1)).toMatchObject({ name: "My OpenRouter", provider: "openrouter", secretId: "sec-1" }));

    fireEvent.click(await screen.findByLabelText("Edit OpenRouter"));
    const editPicker = (await screen.findByLabelText("OpenRouter account key")) as HTMLSelectElement;
    expect(editPicker.value).toBe("sec-2");
    fireEvent.change(editPicker, { target: { value: "" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(bodies.patches.at(-1)).toEqual(expect.objectContaining({ secretId: null })));
  });

  it("shows the same picker for Synthetic and sends its key on create and edit", async () => {
    const source = { ...baseSource, id: "f3", name: "Synthetic plan", kind: "subscription", provider: "synthetic", secretId: "sec-2" };
    const bodies = stubFunding([source]);
    render(<Funding company={company} onChanged={() => {}} />);

    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "synthetic" } });
    const picker = (await screen.findByLabelText("Synthetic account key")) as HTMLSelectElement;
    await waitFor(() => expect([...picker.options].map((o) => o.textContent)).toContain("Ollama key A"));
    expect(screen.getByText(/or with SYNTHETIC_API_KEY from Settings → Secrets/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("New funding source"), { target: { value: "My Synthetic" } });
    fireEvent.change(picker, { target: { value: "sec-1" } });
    fireEvent.click(screen.getByText("Add funding source"));
    await waitFor(() => expect(bodies.posts.at(-1)).toMatchObject({ name: "My Synthetic", provider: "synthetic", secretId: "sec-1" }));

    fireEvent.click(await screen.findByLabelText("Edit Synthetic plan"));
    const editPicker = (await screen.findByLabelText("Synthetic account key")) as HTMLSelectElement;
    expect(editPicker.value).toBe("sec-2");
    fireEvent.change(editPicker, { target: { value: "" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(bodies.patches.at(-1)).toEqual(expect.objectContaining({ secretId: null })));
  });

  it("warns before saving that an edited source's current key belongs to the old provider and will be taken off", async () => {
    const source = { ...baseSource, id: "f1", name: "Ollama Cloud", kind: "api_payg", provider: "ollama", secretId: "sec-1" };
    stubFunding([source]);
    render(<Funding company={company} onChanged={() => {}} />);

    fireEvent.click(await screen.findByLabelText("Edit Ollama Cloud"));
    await screen.findByLabelText("Ollama account key");
    expect(screen.queryByTestId("funding-key-removed-warning")).toBeNull();

    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openrouter" } });
    const warning = screen.getByTestId("funding-key-removed-warning");
    expect(warning.textContent).toContain("The current key belongs to Ollama and will be taken off when you save.");
    expect(warning.textContent).toContain("Choose a key for OpenRouter");
    // Picking a key for the new provider says the old one still comes off and the new one goes on instead.
    fireEvent.change(await screen.findByLabelText("OpenRouter account key"), { target: { value: "sec-2" } });
    expect(screen.getByTestId("funding-key-removed-warning").textContent).toContain(
      "The current key belongs to Ollama and will be taken off when you save. The OpenRouter key you chose will be attached instead.",
    );
    // A provider this form can't attach a key to still says the old key comes off, without claiming the provider never uses one.
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai" } });
    expect(screen.getByTestId("funding-key-removed-warning").textContent).toContain(
      "The current key belongs to Ollama and will be taken off when you save. This form can't attach a key to an OpenAI source.",
    );
  });

  it("clears the old provider's key when the provider changes: the new key provider asks for one, another sends none", async () => {
    const source = { ...baseSource, id: "f1", name: "Ollama Cloud", kind: "subscription", provider: "ollama", secretId: "sec-1" };
    const bodies = stubFunding([source]);
    render(<Funding company={company} onChanged={() => {}} />);

    fireEvent.click(await screen.findByLabelText("Edit Ollama Cloud"));
    expect(((await screen.findByLabelText("Ollama account key")) as HTMLSelectElement).value).toBe("sec-1");
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "api_payg" } });
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openrouter" } });
    const picker = (await screen.findByLabelText("OpenRouter account key")) as HTMLSelectElement;
    expect(picker.value).toBe("");
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(bodies.patches.at(-1)).toEqual(expect.objectContaining({ provider: "openrouter", secretId: null })));

    fireEvent.click(await screen.findByLabelText("Edit Ollama Cloud"));
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => {
      const last = bodies.patches.at(-1)!;
      expect(last).toMatchObject({ provider: "openai" });
      expect("secretId" in last).toBe(false);
    });
  });
});
