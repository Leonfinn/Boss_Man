// @vitest-environment jsdom
// BOS-3725: a "See also" link carries the section in `?at=`, so the target Settings page opens and scrolls to that
// section on arrival. This renders the real Settings page with a `?at=` on the address and checks it scrolls the
// named section into view (the same retry a menu jump uses). The Secrets tab only embeds the page passed in, so this
// exercises the Settings shell itself with nothing to load.
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Settings } from "../src/pages/Settings";

const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOSS", nextTicketNumber: 1, agents: [], projects: [] } as never;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("See also deep link", () => {
  it("scrolls to the section named in ?at= when the page opens", async () => {
    window.location.hash = "#/settings/c1/secrets?at=main-ci-h";
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      if (this.id) scrolled.push(this.id);
    };
    try {
      render(
        <Settings companies={[company]} companyId="c1" tab="secrets" go={() => {}} onChanged={() => {}}>
          <h2 id="main-ci-h">Main's CI</h2>
        </Settings>,
      );
      await waitFor(() => expect(document.getElementById("main-ci-h")).toBeTruthy());
      await waitFor(() => expect(scrolled).toContain("main-ci-h"), { timeout: 2000 });
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("does nothing extra with no ?at= on the address", async () => {
    window.location.hash = "#/settings/c1/secrets";
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      if (this.id) scrolled.push(this.id);
    };
    try {
      render(
        <Settings companies={[company]} companyId="c1" tab="secrets" go={() => {}} onChanged={() => {}}>
          <h2 id="main-ci-h">Main's CI</h2>
        </Settings>,
      );
      await waitFor(() => expect(document.getElementById("main-ci-h")).toBeTruthy());
      expect(scrolled).not.toContain("main-ci-h");
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});
