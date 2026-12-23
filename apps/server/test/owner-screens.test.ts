import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER_SECTIONS } from "@boss-man/shared";
import { checkAsk } from "../src/services/decisions.js";
import { hasWalkingSettingsPath, walkingMenuRoot } from "../src/services/owner-screens.js";
import { THIS_HOST_POINTER, lintOwnerSteps } from "../src/services/steps.js";

// R8 (the screen a step sends the owner to) and R13 (the value of a field a step tells them to fill in), BOS-442.
// The 3 Nov cards' own text isn't kept anywhere the tests can read, so their wording below is rebuilt from the
// cock-ups log (P5) and the BOS-421 addendum: what each said, and where it was wrong.

const rule = (r: string) => (steps: string[], options: string[] = []) => lintOwnerSteps(steps, { options }).refuse.filter((f) => f.rule === r);
const r8 = rule("R8");
const r13 = rule("R13");
const all = (steps: string[]) => lintOwnerSteps(steps, {}).refuse;

describe("R8: the screen a step sends the owner to", () => {
  it("refuses card 1b5189cf's merge-check setting under Settings, and names the right screen", () => {
    for (const s of [
      "Open Settings and set Before merging, Boss Man will to Run the quick check, then press Save.",
      "Open Settings → Server and runner and set **Before merging, Boss Man will** to Run the quick check.",
      "Set the Before merging, Boss Man will… setting to Run the quick check under Settings.",
    ]) {
      const [f, ...more] = r8([s]);
      expect(more, s).toEqual([]);
      expect(f?.problem, s).toContain('"Before merging, Boss Man will"');
      expect(f?.problem, s).toContain("Projects → (the project) → Config");
    }
  });

  it("passes the merge-check setting on the project's Config tab or the Projects page", () => {
    for (const s of [
      "Open Projects → Development → Config, set Before merging, Boss Man will to Run the quick check and press Save.",
      "Open Project → Development → Config and set **Before merging, Boss Man will** to Run the quick check.",
      "Open Project → Config and set Before merging, Boss Man will to Run the quick check.",
      "On the Projects page, set For high-risk work, also to Run the full check.",
    ])
      expect(all([s]), s).toEqual([]);
  });

  it("refuses a menu entry written as a Settings tab (Wiki), and passes Notifications since BOS-2327", () => {
    const [f] = r8(["Open Settings → Wiki and tick Send to my phone through my own ntfy server."]);
    expect(f?.problem).toMatch(/Wiki isn't under Settings: it is Wiki/);
    expect(all(["Open Settings → Notifications and tick Send to my phone through my own ntfy server."])).toEqual([]);
  });

  it("sends the owner to Funding for a funding source (it moved there in BOS-1019)", () => {
    // Since BOS-1019 a funding source is added on Settings → Funding itself, not on a separate Access and funding tab.
    expect(all(["Open Settings → Funding and add a funding source: under **New funding source** set **Kind** to **Anthropic subscription**, then press Save."])).toEqual([]);
    expect(all(["Open Settings → Funding. Under **New funding source** set **Kind** to **Anthropic subscription**, then press Save."])).toEqual([]);
  });

  it("refuses a page under the wrong page, a retired tab, and a button on another page", () => {
    expect(r8(["Open Settings → Funding → Watchdog and press Save."])[0]?.problem).toMatch(/Watchdog isn't under Settings → Funding: it is Settings → Watchdog/);
    expect(r8(["Open Settings → Projects."])[0]?.problem).toMatch(/it is Projects/);
    expect(r8(["Open Settings → Secrets and press Build and update runners."])[0]?.problem).toContain("Settings → Server and runner");
    expect(r8(["Open Settings → Secrets → Build and update runners."])[0]?.problem).toContain("Settings → Server and runner");
  });

  it("passes paths through headings it doesn't know, and buttons every screen has", () => {
    for (const s of [
      "Open Settings → Server and runner → Updates and press Build and update runners.",
      "Settings → Server and runner → Updates → Build and update runners",
      "Open Settings → Secrets, then press Save.",
      "Open Settings → Funding and press Save.",
      "Open Projects, open Acme, click Config, then click Re-detect.",
      "Open Settings → Team and CEO and press Run a retro now.",
      "Open BOS-368 and press Approve and merge.",
      "Open Dashboard → Something new and press Save.",
      // A page named by its first word; "Reviews" is also a button on a ticket's page.
      "Move the review to another agent in Settings → Reviews",
      "Open Settings → Server and runner → Server: Role reads leader, and Settings → Reviews should look as expected.",
    ])
      expect(r8([s]), s).toEqual([]);
  });

  // BOS-2716: "Security" is also an Outgoing email field, so the Security reviewer's page was refused both ways.
  it("accepts the review kinds as the Reviews page names them", () => {
    for (const s of [
      "Open Settings → Reviews and name a Security reviewer.",
      "Open Settings → Reviews → Security review and pick an agent.",
      "Open Settings → Reviews → Security and pick an agent.",
      "Open Settings → Reviews → Infrastructure review and pick an agent.",
      "Open Settings → Reviews → Adversarial review and pick an agent.",
      "Open Settings → Reviews → Code and pick an agent.",
      "Open Settings → Reviews for Security and pick an agent.",
      "Open Settings > Reviews > Security review and pick an agent.",
    ])
      expect(r8([s]), s).toEqual([]);
  });

  it("still refuses a bare review kind straight under Settings, and Security's email field under Reviews' neighbour", () => {
    expect(r8(["Open Settings → Security and pick an agent."])[0]?.problem).toContain("Server and runner");
    expect(r8(["Open Settings → Server and runner → Reviews → Security review."])[0]?.problem).toContain("Settings → Reviews");
  });

  it("keeps skills propose's 'no Security Reviewer' text on a path the step check accepts", () => {
    const src = readFileSync(join(import.meta.dirname, "../src/services/skill-proposals.ts"), "utf8");
    const path = /name one in (Settings [^,]*?),/.exec(src)?.[1];
    expect(path).toBe("Settings → Reviews → Security review");
    expect(r8([`Open ${path} and pick an agent.`])).toEqual([]);
  });

  it("names the screen the path reaches when R7 refuses a button", () => {
    const [f] = rule("R7")(["Open Settings → Server and runner and click Restart server."]);
    expect(f?.problem).toContain("The buttons on Server and runner are:");
  });
});

describe("R13: a field the owner fills in has its value", () => {
  it("refuses the first second-Claude-Max card: no Variable name given", () => {
    const [f, ...more] = r13(["Open Settings → Secrets, choose Claude token under Add, paste the setup-token from step 1 into Value and fill in Variable name, then press Save."]);
    expect(more).toEqual([]);
    expect(f?.problem).toContain('"Variable name"');
  });

  it("passes bac2347c's wording: every field has its value", () => {
    const steps = [
      "Open Settings → Secrets.",
      "Under Add choose Claude token, paste the setup-token from step 1 into Value, set Variable name to `CLAUDE_CODE_OAUTH_TOKEN` and leave Name blank (any name works). Press Save.",
    ];
    expect(all(steps)).toEqual([]);
  });

  it("refuses a field left unsaid however it is named", () => {
    for (const s of [
      "Open Settings → Funding and fill in the Order field.",
      'Open Settings → Secrets and enter a variable name in "Variable name".',
      "Open Settings → Secrets, type the variable name and press Save.",
      "Open Settings → Secrets and set **Name**.",
    ])
      expect(r13([s]).length, s).toBe(1);
  });

  it("passes a value given any way, or a plain 'any value works'", () => {
    for (const s of [
      "Open Settings → Funding and set Order to 2.",
      "Open Settings → Funding and set **Order** to 2.",
      'Open Settings → Secrets and type "GITHUB_TOKEN" in Variable name.',
      "Open Settings → Secrets and fill in Name (any name works, it is only a label).",
      "Open Settings → Secrets, paste the token you copied into Value and press Save.",
      "Open Settings → Funding and set Kind to Anthropic subscription.",
      "Open Settings → Secrets and leave Name empty.",
      // Named, not filled in.
      "Open Settings → Secrets: the Variable name field shows CLAUDE_CODE_OAUTH_TOKEN.",
      "Open Notifications and tick Send to my phone through my own ntfy server.",
    ])
      expect(r13([s]), s).toEqual([]);
  });

  it("doesn't take a button or an everyday word for a field", () => {
    for (const s of ["Open Settings → Secrets, click **Add** and choose Claude token.", "Enter your password when asked, then choose the value you want and press Save."])
      expect(r13([s]), s).toEqual([]);
  });
});

describe("R8 and R13 in checkAsk", () => {
  it("refuse a card, and the CEO can override them with a reason", () => {
    const base = { triedFirst: "Read the Secrets page in the web app code.", why: "The owner finds the right screen.", minutes: 2 };
    const steps = ["Open Settings → Wiki and fill in Topic."];
    expect(checkAsk({ ...base, steps }).error).toMatch(/Wiki isn't under Settings/);
    const ceo = checkAsk({ ...base, steps, lintOverride: "Checked the screen by hand; the list is behind.", byCeo: true });
    expect(ceo.error).toBeNull();
    expect(ceo.lint?.override?.findings.map((x) => x.rule).sort()).toEqual(["R13", "R8"]);
  });
});

// BOS-1649 (16 Nov): an owner card sent the owner to "Settings → Server and runner → Network guard"-style paths whose last
// part isn't on any page. R8 used to skip a word it didn't know; now a part after Settings, a Settings page or a project
// tab must be a tab, a listed heading, a button or a field. These rows fail on the code before BOS-1649 (R8 and R17 passed them).
describe("R8: a path part must exist (BOS-1649)", () => {
  it("refuses a made-up part after Settings, a group or a page, and lists what is there", () => {
    for (const s of [
      "Open Settings → Server and runner → Network settings and look at the guard.",
      "Open Settings → Network settings.",
      "Open Settings → Reviews → Approval matrix.",
      "Open Settings → Server and runner → This server → Facts nobody gave.",
      "Open Projects → Development → Budget → Money box.",
    ]) {
      const [f, ...more] = r8([s]);
      expect(more, s).toEqual([]);
      expect(f?.problem, s).toMatch(/there is no ".+" under /);
      expect(f?.problem, s).toContain("What is there:");
    }
    expect(r8(["Open Settings → Server and runner → Network settings."])[0]!.problem).toContain("Updates, Limits and checks, Runner");
  });

  it("passes real tabs, headings and buttons, and words in plain sentences", () => {
    for (const s of [
      "Open Settings → Server and runner → This server → Network guard.",
      "Open Settings → Server and runner → Updates → Build and update runners.",
      "Open Settings → Server and runner → Checks → Check workers.",
      "Open Settings → Permissions → Agent fence → Setting up a host.",
      "Open Settings → Server and runner → Checks lands tickets one at a time meanwhile.",
      "Open Projects → Development → Budget → Cap.",
      "Open Projects → Development → Config → Re-detect.",
      "Open Settings and look around for the thing that suits you.",
    ])
      expect(r8([s]), s).toEqual([]);
  });

  it("passes the Settings menu's Company group and its one page, and still refuses a made-up page under it (BOS-3760)", () => {
    // pages/Settings.tsx lists "Company" as the last group, holding "Purpose and toggles" (BOS-3256); the website guides write it so.
    expect(r8(["Open Settings → Company → Purpose and toggles and pick a purpose."])).toEqual([]);
    expect(r8(["Open Settings → Company."])).toEqual([]);
    const [f] = r8(["Open Settings → Company → Facts nobody gave."]);
    expect(f?.problem).toContain('no "Facts nobody gave" under Settings → Company');
  });

  it("does not hold a menu item without a page list to unknown words", () => {
    expect(r8(["Open Dashboard → Overview."])).toEqual([]);
  });
});

// BOS-3680: on 5 Dec a card sent the owner to "Projects → Edit settings (on the Development row) → Cost correction", a panel
// that wasn't on the live server yet (BOS-3719 later landed it). Anything unknown under Projects was taken as a project's
// name, the bracketed remark ended the path before the panel name was read, and a project page or row form had no closed
// list of what it holds. Each refusal below failed (the step passed) on the code before this change.
describe("R8: Projects paths name real projects and real panels (BOS-3680)", () => {
  const projects = ["Development", "Boss Man Docs"];
  const r8p = (s: string, names: readonly string[] | null = projects, sections?: Record<string, readonly string[]>) =>
    lintOwnerSteps([s], { ...(names ? { projects: names } : {}), ...(sections ? { sections } : {}) }).refuse.filter((f) => f.rule === "R8");

  it("refuses the 5 Dec card's panel while the list lacks 'Cost correction', and passes once it is added", () => {
    const s = "Open Projects → Edit settings (on the Development row) → Cost correction and set it to 5.";
    const withoutCostCorrection = { ...OWNER_SECTIONS, "Projects → Edit settings": [] };
    for (const names of [projects, null]) {
      const [f, ...more] = r8p(s, names, withoutCostCorrection);
      expect(more).toEqual([]);
      expect(f?.problem).toContain('there is no "Cost correction" under Projects → Edit settings');
      // BOS-3719 landed "Cost correction" on the Projects row form, so with the live list it passes.
      expect(r8p(s, names)).toEqual([]);
    }
  });

  it("refuses a project that is not one of the company's, and lists the real ones", () => {
    const [f, ...more] = r8p("Open Projects → Atlantis → Config and press Save.");
    expect(more).toEqual([]);
    expect(f?.problem).toContain('there is no "Atlantis" under Projects');
    expect(f?.problem).toContain("Development, Boss Man Docs");
    // Without the names (a caller that has none) a project name is not judged, as before.
    expect(r8p("Open Projects → Atlantis → Config and press Save.", null)).toEqual([]);
  });

  it("passes a real project in any case, its tabs and the listed headings, buttons and fields", () => {
    for (const s of [
      "Open Projects → development → Config and press Save.",
      "Open Projects → Boss Man Docs → Budget → Cap.",
      "Open Projects → Development → Config → Project brief.",
      "Open Projects → Development → Config → Archive this project.",
      "Open Projects → Development → Kanban.",
      "Open Projects → New project and set Name to Docs.",
      "Open Projects → Check now.",
      "Open Projects → Edit settings and set Git repo to example.com/acme/app.",
      "Open Projects → Edit settings (on the Development row) → Default branch and set it to main.",
      "Open Projects → Edit settings (on the Development row) → Cost correction.",
    ])
      expect(r8p(s), s).toEqual([]);
  });

  it("refuses a panel that is on neither the project page, its tab nor the row form", () => {
    for (const s of [
      "Open Projects → Development → Cost correction.",
      "Open Projects → Development → Config → Cost correction.",
      "Open Projects → Development → Project brief.",
      "Open Projects → Cost correction.",
      "Open Projects → Edit settings → Phantom panel.",
      "Open Projects → Edit settings (on the Development row) → Phantom panel.",
      // BOS-3680: a project name with "and" in it no longer ends the row form early and hides the panel after it.
      "Open Projects → Edit settings on the Research and Development row → Phantom panel.",
    ]) {
      const [f, ...more] = r8p(s);
      expect(more, s).toEqual([]);
      expect(f?.problem, s).toMatch(/there is no "Cost correction"|there is no "Project brief"|there is no "Phantom panel"/);
    }
  });

  it("passes the real project names other companies choose, with ordinary words after them", () => {
    const names = ["Research and Development", "Acme, Inc", "Marketing page", "The Website", "Website (new)", "Development", "Boss Man Docs"];
    for (const s of [
      "Open Projects → Research and Development → Config and press Save.",
      "Open Projects → Acme, Inc → Config and press Save.",
      "Open Projects → Marketing page → Config and press Save.",
      "Open Projects → The Website → Config and press Save.",
      "Open Projects → Website (new) → Config and press Save.",
      "Open Projects → Development to change the setting.",
      "Open Projects → Development in Boss Man and press Save.",
      "Open Projects → Boss Man Docs for the figures.",
      "Open Projects → Marketing page shows the repo settings.",
    ])
      expect(r8p(s, names), s).toEqual([]);
  });

  it("passes the row form written with 'on the X row' (no brackets) and its Archive section", () => {
    for (const s of [
      "Open Projects → Edit settings on the Development row → Cost correction.",
      "Open Projects → Edit settings → Archive this project.",
      "Open Projects → Edit settings on the Development row → Archive this project.",
      "Open Projects → Edit settings → Archived.",
      "Open Projects → Edit settings (on the Development row) → GitHub feedback watcher.",
      "Open Projects → Edit settings (on the Development row) → GitHub feedback watcher → Watch this repo.",
    ])
      expect(r8p(s), s).toEqual([]);
  });

  it("passes a project's Kanban headings, including the shown 'In review', lane names directly under the project, and owner-renamed columns", () => {
    for (const lane of ["Review", "In review", "Done", "In progress", "Being checked", "Passed, held", "Parked until", "Backlog", "Ready", "Blocked", "Watching", "Approved, merging", "Your review"])
      expect(r8p(`Open Projects → Development → Kanban → ${lane}.`), lane).toEqual([]);
    // A column the owner renamed (Board.tsx RenameColumn) is a real place, so the Kanban tab accepts any lane name.
    for (const lane of ["QA", "Doing", "Phantom lane"])
      expect(r8p(`Open Projects → Development → Kanban → ${lane}.`), lane).toEqual([]);
    // A default lane named straight under the project (its default page is the Kanban board) also passes.
    for (const lane of ["Review", "In review", "Done"])
      expect(r8p(`Open Projects → Development → ${lane}.`), lane).toEqual([]);
    // An unknown word under the project itself or its Config tab is still refused.
    const [f, ...more] = r8p("Open Projects → Development → Phantom lane.");
    expect(more).toEqual([]);
    expect(f?.problem).toContain('there is no "Phantom lane" under Projects → (the project)');
  });

  it("still sends a Settings page named under Projects to where it is", () => {
    expect(r8p("Open Projects → Secrets.")[0]?.problem).toMatch(/Secrets isn't under Projects: it is Settings → Secrets/);
  });
});

describe("R17 counts a Settings path only if it walks (BOS-1649)", () => {
  const r17 = (step: string) => lintOwnerSteps([step]).refuse.filter((f) => f.rule === "R17");
  it("refuses a host action whose only how-to is a path to nowhere, and passes a real one", () => {
    expect(r17("Delete the NTFY_IMAGE line from the stack's .env file: Settings → Server and runner → Network settings.")).not.toEqual([]);
    expect(r17("Restart the ntfy service (Settings → Server and runner → Updates).")).toEqual([]);
  });
  it("accepts Boss Man's own This server pointer", () => {
    expect(r17(`Remove the NTFY_IMAGE line from the .env file the stack starts with (${THIS_HOST_POINTER} shows it).`)).toEqual([]);
    expect(r8([`Open ${THIS_HOST_POINTER}.`])).toEqual([]);
  });
});

// BOS-2266: the two path-reading helpers behind R8/R17/R21, tested directly so a break in them can't hide behind
// lintOwnerSteps. hasWalkingSettingsPath is walkingMenuRoot limited to the Settings menu entry.
describe("hasWalkingSettingsPath: a Settings path that walks (BOS-2266)", () => {
  it("is true for a Settings path that reaches a real page, tab or heading", () => {
    for (const s of [
      "Open Settings → Secrets and press Save.",
      "Restart the ntfy service (Settings → Server and runner → Updates).",
      "Settings → Reviews should look as expected.",
    ])
      expect(hasWalkingSettingsPath(s), s).toBe(true);
  });

  it("is false for a refused path, a non-Settings path, or no path at all", () => {
    for (const s of [
      "Open Settings → Network settings.",
      "Open Projects → Development → Config and press Save.",
      "Open the dashboard → Overview.",
      "Open Settings and look around.",
    ])
      expect(hasWalkingSettingsPath(s), s).toBe(false);
  });
});

describe("walkingMenuRoot: the menu entry a walking path starts from (BOS-2117)", () => {
  it("names the menu entry on the normal case, and finds a path that follows a plain sentence", () => {
    expect(walkingMenuRoot("Open Settings → Secrets and press Save.")).toBe("Settings");
    expect(walkingMenuRoot("Open Wiki → Deleted pages and check the list.")).toBe("Wiki");
    expect(walkingMenuRoot("Open the log first. Then Settings → Secrets.")).toBe("Settings");
  });

  it("only limits it to the given menu entry, and a path starting at a tab (not the menu) gives null", () => {
    expect(walkingMenuRoot("Open Settings → Secrets.", "settings")).toBe("Settings");
    expect(walkingMenuRoot("Open Settings → Secrets.", "wiki")).toBeNull();
    expect(walkingMenuRoot("Open Secrets → Add and choose Claude token.", "secrets")).toBeNull();
  });

  it("gives null for a menu entry whose path the walker refuses", () => {
    expect(walkingMenuRoot("Open Settings → Wiki and tick the box.")).toBeNull();
  });
});

describe("R8: removing a skill from the Skills screen (BOS-3616)", () => {
  it("passes a step that names the Skills screen as the app shows it", () => {
    for (const s of [
      "Open Skills → claude-seo, then press Remove.",
      "Open Skills, pick claude-seo and press **Remove**.",
      "On the Skills page, pick claude-seo and press Remove.",
    ])
      expect(all([s]), s).toEqual([]);
  });

  it("refuses the same step written under Settings, and names Skills as a screen of its own", () => {
    const [f] = r8(["Open Settings → Skills → claude-seo and press Remove."]);
    expect(f?.problem).toMatch(/Skills isn't under Settings: it is Skills/);
  });
});
