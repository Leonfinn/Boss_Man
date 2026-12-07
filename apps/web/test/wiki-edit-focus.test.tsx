// @vitest-environment jsdom
// BOS-3803: opening the wiki editor puts focus in its title box, and Cancel or Escape puts it back on Edit.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Wiki } from "../src/pages/Wiki";

// The editor unmounts and the page's buttons remount, so the returned focus is a fresh Edit button:
// what a keyboard user needs is that it is focused, not that it is the same node.
const focused = () => (document.activeElement as HTMLElement | null)?.textContent?.trim();

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open() {
  const page = { id: "p1", slug: "spec", folder: "", title: "Spec", body: "Body text.", updatedAt: new Date().toISOString(), updatedBy: "Brian", revisions: [], tickets: [] };
  vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(url.includes("/wiki/spec") ? json(page) : json([]))));
  render(<Wiki companies={[{ id: "c1", name: "App Co", agents: [] } as never]} companyId="c1" slug="spec" go={() => {}} />);
}

describe("wiki editor focus (BOS-3803)", () => {
  it("puts focus in the title box when Edit opens the editor", async () => {
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const title = (await screen.findByLabelText("Title")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("Cancel closes the editor and returns focus to Edit", async () => {
    open();
    const edit = await screen.findByRole("button", { name: "Edit" });
    fireEvent.click(edit);
    await screen.findByLabelText("Title");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(focused()).toBe("Edit"));
    expect(screen.queryByLabelText("Title")).toBeNull();
  });

  it("Escape closes the editor and returns focus to Edit", async () => {
    open();
    const edit = await screen.findByRole("button", { name: "Edit" });
    fireEvent.click(edit);
    const title = await screen.findByLabelText("Title");
    fireEvent.keyDown(title, { key: "Escape" });
    await waitFor(() => expect(focused()).toBe("Edit"));
    expect(screen.queryByLabelText("Title")).toBeNull();
  });
});
