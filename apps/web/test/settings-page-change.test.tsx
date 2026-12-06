// @vitest-environment jsdom
// BOS-3806 (from the BOS-3797 accessibility walk): choosing a Settings page by keyboard must move focus to the
// page's title, so the next Tab reaches the page's own controls instead of starting again at "Skip to main
// content". The shell rebuilds Settings on every change (`<PageGuard key={route}>`), so the page keeps "which page
// was shown" for the whole app, not in a memory the rebuild resets. And every page must name itself in the tab
// (WCAG 2.4.2): "Settings: <page> · <company>" for Settings, "<page> · Boss Man" for the rest.
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { pageTitle, PageGuard } from "../src/App";
import { Settings, resetSettingsPageMemory } from "../src/pages/Settings";
import { SETTINGS_PAGES } from "../src/pages/Settings";
import { SETTINGS_PAGE_TITLES, SETTINGS_PAGE_IDS } from "../src/pages/settings-redirect";

beforeEach(() => resetSettingsPageMemory());
afterEach(() => {
  cleanup();
  document.title = "";
  resetSettingsPageMemory();
});

const company = { id: "c1", name: "Fernleaf Studio", mission: null, paused: false, agents: [] } as Company;
const noop = () => {};

/** The shell's own title effect, without mounting the whole signed-in app. */
function TitleFor({ route }: { route: string[] }) {
  useEffect(() => {
    document.title = pageTitle(route, company.name);
  }, [route]);
  return null;
}

/** One Settings address as the shell draws it: a new `<PageGuard key={route}>` per address, so a change remounts it. */
function shell(route: string[]) {
  const tab = route[2];
  return (
    <PageGuard key={route.join("/")}>
      <Settings companies={[company]} companyId="c1" tab={tab} go={noop} onChanged={noop} />
    </PageGuard>
  );
}

describe("Settings focus follows a page change, not a landing (BOS-3806)", () => {
  it("leaves focus where the browser put it on the first draw of a page opened from the address bar", () => {
    for (const id of SETTINGS_PAGE_IDS) {
      // Nothing has been shown yet: an address typed in or a reload is a landing, and must not steal focus.
      resetSettingsPageMemory();
      render(shell(["settings", "c1", id]));
      expect(document.activeElement, `${id}: a landing moved focus`).toBe(document.body);
      cleanup();
    }
    resetSettingsPageMemory();
    const { container } = render(shell(["settings"]));
    expect(container.querySelector("h1")?.textContent).toBe("Settings");
    expect(document.activeElement, "the menu landing moved focus").toBe(document.body);
  });

  it("focuses the new page's title when the address changes, for every Settings page and the menu", () => {
    // Land on Funding first (a landing), then every change moves focus to the new title.
    const first = render(shell(["settings", "c1", "funding"]));
    for (const id of [...SETTINGS_PAGE_IDS, ""] as const) {
      const route = id ? ["settings", "c1", id] : ["settings"];
      if (id === "funding") continue; // the landing above
      first.rerender(shell(route));
      const title = document.querySelector(".page-head h1");
      expect(title, `${id || "menu"}: no title drawn`).toBeTruthy();
      expect(document.activeElement, `${id || "menu"}: focus is not on the new page's title`).toBe(title);
    }
    cleanup();
  });

  it("does not move focus when the page is redrawn for the same address", () => {
    render(shell(["settings", "c1", "funding"]));
    // Now shown: a change to another page moves focus, then a redraw for the same address must leave it alone.
    const { rerender, container } = render(shell(["settings", "c1", "secrets"]));
    const input = container.querySelector<HTMLElement>(".set-find input")!;
    input.focus();
    rerender(shell(["settings", "c1", "secrets"]));
    expect(document.activeElement).toBe(input);
  });
});

describe("every page names itself in the tab (BOS-3806)", () => {
  it("has a title for every Settings page, equal to its menu label", () => {
    for (const p of SETTINGS_PAGES) expect(SETTINGS_PAGE_TITLES[p.id]).toBe(p.label);
  });

  it("gives Settings pages 'Settings: <page> · <company>' and the menu its own", () => {
    expect(pageTitle(["settings", "c1", "updates"], "Fernleaf Studio")).toBe("Settings: Updates · Fernleaf Studio");
    expect(pageTitle(["settings", "c1", "funding"], "Fernleaf Studio")).toBe("Settings: Funding · Fernleaf Studio");
    expect(pageTitle(["settings"], "Fernleaf Studio")).toBe("Settings · Fernleaf Studio");
    expect(pageTitle(["settings", "c1"], "Fernleaf Studio")).toBe("Settings · Fernleaf Studio");
    // The company list may not have arrived yet: say whose company is meant without guessing a name.
    expect(pageTitle(["settings", "c1", "email"], undefined)).toBe("Settings: Email · this company");
  });

  it("gives every other route '<page> · Boss Man', and never the app's name alone", () => {
    const others: Array<[string[], string]> = [
      [["dashboard"], "Dashboard · Boss Man"],
      [[], "Dashboard · Boss Man"],
      [["board", "p1"], "Tickets · Boss Man"],
      [["tickets", "t1"], "Ticket · Boss Man"],
      [["decisions"], "Decisions · Boss Man"],
      [["runs", "r1"], "Runs · Boss Man"],
      [["wiki", "c1", "a-page"], "Wiki · Boss Man"],
      [["merge-queue", "c1"], "Merge queue · Boss Man"],
      [["some-new-page"], "Boss Man · Boss Man"],
    ];
    for (const [route, title] of others) expect(pageTitle(route, "Fernleaf Studio")).toBe(title);
  });

  it("sets the tab's title as the owner moves between pages", () => {
    const { rerender } = render(<TitleFor route={["settings", "c1", "secrets"]} />);
    expect(document.title).toBe("Settings: Secrets · Fernleaf Studio");
    rerender(<TitleFor route={["settings", "c1", "email"]} />);
    expect(document.title).toBe("Settings: Email · Fernleaf Studio");
    rerender(<TitleFor route={["board"]} />);
    expect(document.title).toBe("Tickets · Boss Man");
  });
});
