// @vitest-environment jsdom
// BOS-3648: Settings → Import and export links to the Paperclip migration guide by name, not by file path.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImportCompany } from "../src/pages/settings/Transfer";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Paperclip migration guide link (BOS-3648)", () => {
  it("names the guide and shows no file path in the page text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } })));
    render(<ImportCompany go={() => {}} onChanged={() => {}} />);
    const link = await screen.findByRole("link", { name: "the Paperclip migration guide" });
    expect(link.getAttribute("href")).toBe("https://github.com/Leonfinn/Boss_Man/blob/main/docs/14-paperclip-migration.md");
    const para = screen.getByText(/Pick a zip of either a Boss Man export/);
    expect(para.textContent).toContain("the Paperclip migration guide");
    expect(para.textContent).not.toContain("docs/");
    expect(para.textContent).not.toContain("paperclip-migration.md");
  });
});
