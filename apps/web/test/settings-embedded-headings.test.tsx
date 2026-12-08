// @vitest-environment jsdom
// BOS-3809: Settings → Secrets and Settings → Permissions draw these two pages inside Settings, whose own title is the
// page's one h1. Their inner title is a section heading (h2), so a screen reader's heading list has one h1.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Rules } from "../src/pages/Rules";
import { Secrets } from "../src/pages/Secrets";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

describe("embedded Settings pages keep one h1 per page", () => {
  it("Secrets: its own title is an h2, and it adds no h1", async () => {
    stubFetchByUrl({ "/api/secrets": [], "/api/companies/c1/grants": [], "/api/companies/c1/deploy-targets": [] });
    const { container } = render(<Secrets companies={[company]} companyId="c1" />);
    expect(screen.getByRole("heading", { level: 2, name: "Secrets" })).toBeTruthy();
    expect(container.querySelectorAll("h1").length).toBe(0);
  });

  it("Permissions: 'Decision rules' is an h2, and the page adds no h1", async () => {
    stubFetchByUrl({
      "/api/policy-rules": { company: [], global: [], defaults: [] },
      "/api/policy-rules/usage": { rules: {} },
      "/api/policy-rules/most-asked": { cards: [] },
    });
    const { container } = render(<Rules companies={[company]} companyId="c1" go={() => {}} />);
    expect(screen.getByRole("heading", { level: 2, name: "Decision rules" })).toBeTruthy();
    expect(container.querySelectorAll("h1").length).toBe(0);
    await screen.findByText("None yet.");
  });
});
