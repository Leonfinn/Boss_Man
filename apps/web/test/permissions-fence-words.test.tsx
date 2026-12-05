// @vitest-environment jsdom
// BOS-3648: Settings → Permissions names the fence choices in plain words, with no ticket number.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { FenceSetting } from "../src/pages/settings/Permissions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "App Co", fenceMode: "off" } as unknown as Company;

describe("the agent fence choices (BOS-3648)", () => {
  it("offers Enforce with the reason in plain words and no ticket number", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ registered: false }), { status: 200, headers: { "content-type": "application/json" } })));
    render(<FenceSetting company={company} onChanged={() => {}} />);
    const choice = await screen.findByRole("option", { name: /Enforce: not available yet/ });
    expect(choice.textContent!.trim()).toBe("Enforce: not available yet (waiting for a security fix)");
    expect(choice.closest("select")!.textContent).not.toContain("BOS-");
  });
});
