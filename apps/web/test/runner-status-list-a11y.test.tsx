// @vitest-environment jsdom
// BOS-3810: Settings → Runner's status facts stay a real description list (role="status" sits on a wrapper, not the dl,
// which axe flagged as "dlitem" serious: the dt/dd lost their list), and each add-on's "About it" link has its own name.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNNER_ADDONS } from "@boss-man/shared";
import { Runner } from "../src/pages/settings/Runner";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "Acme" } as never;
const runner = { registered: true, runnerId: "r1", connected: false, lastSeenAt: null, imageVersion: "runner-1.2.3", diskUsedBytes: null, addons: null };
const common = { "/api/setup-progress": { dismissed: true, step: 2, companyId: "c1" }, "/api/self-deploy/runner-addons": { enabled: true, saved: null, built: null } };

function expectPlainListInRegion() {
  const now = screen.getByTestId("runner-now");
  const dl = now.closest("dl")!;
  expect(dl).not.toBeNull();
  // A role on the dl replaces its list meaning and orphans every dt/dd in it.
  expect(dl.getAttribute("role")).toBeNull();
  const region = dl.closest('[role="status"]');
  expect(region).not.toBeNull();
  expect(region).not.toBe(dl);
  expect(dl.querySelector(":scope > dt")?.textContent).toBe("Now");
}

describe("Settings → Runner status facts and add-on links (BOS-3810)", () => {
  it("a runner set up by hand: the facts are a plain dl inside the live region", async () => {
    stubFetchByUrl({ ...common, "/api/companies/c1/runner": runner });
    render(<Runner company={company} />);
    await screen.findByTestId("runner-now");
    expectPlainListInRegion();
    expect(screen.getByText("runner-1.2.3").tagName).toBe("DD");
  });

  it("a launched runner: the facts are a plain dl inside the live region, and each About link names its add-on", async () => {
    stubFetchByUrl({ ...common, "/api/companies/c1/runner": { ...runner, launcher: { slug: "acme", container: null } } });
    render(<Runner company={company} />);
    await screen.findByTestId("runner-now");
    expectPlainListInRegion();
    const names = (await screen.findAllByRole("link", { name: /^About it/ })).map((a) => a.textContent);
    expect(names).toEqual(RUNNER_ADDONS.map((a) => `About it: ${a.title}`));
    // Every name is different, so a links list can tell them apart.
    expect(new Set(names).size).toBe(RUNNER_ADDONS.length);
  });
});
