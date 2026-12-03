// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PurposeChoice, workOf } from "../src/pages/Setup";

// BOS-3256: the setup guide's step 2 asks the purpose (extending BOS-2813's "What will your team work on?"), so a
// new company sets it on day 1 rather than only from Settings. The four purposes are on screen, and picking one
// tells the guide to show or hide the git, repo and checks steps.

afterEach(() => {
  cleanup();
});

describe("setup guide purpose choice (BOS-3256)", () => {
  it("shows the four purposes as one choice", () => {
    const plain = renderToStaticMarkup(<PurposeChoice purpose={null} onPick={() => {}} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    for (const label of ["Code on git", "Documents and wiki", "Homelab and operations", "Media (preview)"]) expect(plain).toContain(label);
  });

  it("marks the company's purpose and hands the pick back", () => {
    const picked: string[] = [];
    render(<PurposeChoice purpose="documents" onPick={(p) => picked.push(p)} />);
    expect((screen.getByRole("radio", { name: /Documents and wiki/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /Homelab and operations/ }));
    expect(picked).toEqual(["homelab"]);
  });

  it("keeps the git and checks steps on for Code only", () => {
    expect(workOf("code")).toBe("code");
    for (const p of ["documents", "homelab", "media"] as const) expect(workOf(p)).toBe("docs");
  });
});
