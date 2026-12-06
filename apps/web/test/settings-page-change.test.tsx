// @vitest-environment jsdom
// BOS-3806 (from the BOS-3797 accessibility walk): choosing a Settings page by keyboard must move focus to the
// page's title, so the next Tab reaches the page's own controls instead of starting again at "Skip to main
// content". The shell rebuilds Settings on every change (`<PageGuard key={route}>`), so the page must move focus
// on every draw, not only when a memory of the last page differs. And every page must name itself in the tab
// (WCAG 2.4.2): "Settings: <page> · <company>" for Settings, "<page> · Boss Man" for the rest.
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { pageTitle, PageGuard } from "../src/App";
import { Settings } from "../src/pages/Settings";
import { SETTINGS_PAGES } from "../src/pages/Settings";
import { SETTINGS_PAGE_TITLES, SETTINGS_PAGE_IDS } from "../src/pages/settings-redirect";

afterEach(() => {
  cleanup();
  document.title = "";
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

describe("Settings focus follows the page (BOS-3806)", () => {
  for (const id of SETTINGS_PAGE_IDS) {
    it(`focuses the ${id} page's title when the shell rebuilds Settings for it`, () => {
      const route = ["settings", "c1", id];
      const { container } = render(
        <PageGuard key={route.join("/")}>
          <Settings key={route.join("/")} companies={[company]} companyId="c1" tab={id} go={noop} onChanged={noop} />
        </PageGuard>,
      );
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(container.querySelector("h1"));
      cleanup();
    });
  }

  it("focuses the menu's own title when the address is the bare Settings menu (the back link's landing)", () => {
    for (const route of [["settings"], ["settings", "c1"]]) {
      const { container } = render(
        <PageGuard key={route.join("/")}>
          <Settings companies={[company]} companyId="c1" tab={undefined} go={noop} onChanged={noop} />
        </PageGuard>,
      );
      const title = container.querySelector("h1");
      expect(title?.textContent).toBe("Settings");
      expect(document.activeElement).toBe(title);
      cleanup();
    }
  });

  it("does not move focus when the page is redrawn for the same address", () => {
    const route = ["settings", "c1", "funding"];
    const page = (key: string) => (
      <PageGuard key={key}>
        <Settings companies={[company]} companyId="c1" tab="funding" go={noop} onChanged={noop} />
      </PageGuard>
    );
    const { rerender, container } = render(page(route.join("/")));
    const title = container.querySelector("h1");
    expect(document.activeElement).toBe(title);
    // The owner moves on to a control in the page; a poll's redraw must not pull focus back to the title.
    const input = container.querySelector<HTMLElement>(".set-find input")!;
    input.focus();
    rerender(page(route.join("/")));
    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(title);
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
