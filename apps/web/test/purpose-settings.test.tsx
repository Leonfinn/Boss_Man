// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { OWNER_TERMS } from "@boss-man/shared";
import { PurposeSetting } from "../src/pages/settings/Purpose";
import { rolesFirstOf } from "../src/pages/Agents";
import type { Company } from "../src/api";

// BOS-3256: Settings → Company → Purpose and toggles. Picking a purpose shows what would change and sends nothing
// until confirmed; toggles can be changed one by one. A company with no purpose reads "not set" and stays as it is.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const base: Company = { id: "c1", name: "Co", mission: null, paused: false, agents: [] } as Company;

function stub() {
  const bodies: Array<unknown> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return json({});
    }),
  );
  return bodies;
}

const patchBodies = (bodies: unknown[]) => bodies.filter((b) => typeof b === "object" && b !== null && ("purpose" in (b as object) || "purposeToggles" in (b as object)));

describe("Settings → Company → Purpose and toggles", () => {
  it("shows Purpose: not set for a company that never picked one, and lists the four purposes", () => {
    stub();
    render(<PurposeSetting company={base} onChanged={() => {}} />);
    expect(screen.getByText(/Purpose: not set/)).toBeTruthy();
    for (const label of ["Code on git", "Documents and wiki", "Homelab and operations", "Media (preview)"]) expect(screen.getByText(label)).toBeTruthy();
  });

  it("shows the toggles a purpose would change and sends nothing until it is confirmed", async () => {
    const bodies = stub();
    render(<PurposeSetting company={base} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: /Documents and wiki/ }));
    expect(await screen.findByText(/changes nothing until you confirm/)).toBeTruthy();
    // The change list names the setup-guide toggle, which Documents turns off.
    expect(screen.getAllByText(/Setup guide: the git, repo and checks steps/).length).toBeGreaterThan(0);
    expect(patchBodies(bodies)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /Use Documents and wiki/ }));
    expect(patchBodies(bodies)).toEqual([{ purpose: "documents" }]);
  });

  it("sends only the one toggle that was changed, so the rest stay as they are", async () => {
    const bodies = stub();
    const code: Company = { ...base, purpose: "code", purposeToggles: { setupCodeSteps: true, hireRolesFirst: ["Senior Developer"] } };
    render(<PurposeSetting company={code} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /Setup guide: the git, repo and checks steps/ }));
    expect(patchBodies(bodies)).toEqual([{ purposeToggles: { setupCodeSteps: false } }]);
  });

  it("explains purpose, toggle and preset on the screen", () => {
    // BOS-2709: each new owner word has its meaning from the shared list on screen.
    const plain = renderToStaticMarkup(<PurposeSetting company={base} onChanged={() => {}} />).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
    for (const id of ["purpose", "toggle", "preset"]) expect(plain).toContain(OWNER_TERMS.find((t) => t.id === id)!.meaning);
  });

  it("saves the hire roles on blur, so a comma typed mid-word isn't eaten", async () => {
    const bodies = stub();
    const code: Company = { ...base, purpose: "code", purposeToggles: { hireRolesFirst: ["Senior Developer", "QA"] } };
    render(<PurposeSetting company={code} onChanged={() => {}} />);
    const field = screen.getByLabelText(/Hire form: the roles it leads with/) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "Senior Developer, QA, " } });
    // Typing sends nothing yet, and the trailing comma stays in the box.
    expect(patchBodies(bodies)).toHaveLength(0);
    expect(field.value).toBe("Senior Developer, QA, ");
    fireEvent.blur(field);
    expect(patchBodies(bodies)).toEqual([{ purposeToggles: { hireRolesFirst: ["Senior Developer", "QA"] } }]);
  });

  it("BOS-3941: with Purpose not set, the merge train box is ticked when the server runs one, and says where that comes from", () => {
    stub();
    const running: Company = { ...base, mergeTrainOn: true };
    render(<PurposeSetting company={running} onChanged={() => {}} />);
    const train = screen.getByRole("checkbox", { name: /Merge approved work in order and wait for GitHub CI/ }) as HTMLInputElement;
    expect(train.checked).toBe(true);
    expect(train.disabled).toBe(true);
    expect(screen.getByTestId("toggle-source-mergeTrain").textContent).toContain("Settings → Server and runner → Limits and checks");
    // The usability gate really is off for a company with no purpose, so its box is not ticked.
    expect((screen.getByRole("checkbox", { name: /Usability gate on tickets with no code/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: /Setup guide: the git, repo and checks steps/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("BOS-3941: picking Code on a company with no purpose lists the real changes, keeps the running merge train, and sends nothing until confirmed", async () => {
    const bodies = stub();
    render(<PurposeSetting company={{ ...base, mergeTrainOn: true }} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: /Code on git/ }));
    const list = await screen.findByRole("list", { name: "What picking this purpose changes" });
    expect(list.textContent).toContain("Usability gate on tickets with no code: Off → On");
    // The Code preset's merge train Off is never offered: that switch is server-wide and stays On.
    expect(list.textContent).not.toContain("Merge approved work");
    expect(screen.getByText(/Merge approved work in order and wait for GitHub CI stays On/)).toBeTruthy();
    expect(patchBodies(bodies)).toHaveLength(0);
  });

  it("BOS-5137: shows no boxes for the removed toggles, even when a company still has them stored", () => {
    stub();
    const legacy: Company = { ...base, purpose: "code", purposeToggles: { setupCodeSteps: true, codeRules: true, decisionRecords: true, infraReviewOffered: true } };
    render(<PurposeSetting company={legacy} onChanged={() => {}} />);
    expect(screen.queryByRole("checkbox", { name: /Decision records in the wiki/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Infra and adversarial reviews/ })).toBeNull();
    expect(screen.queryByTestId("toggle-source-decisionRecords")).toBeNull();
    expect(screen.queryByTestId("toggle-source-infraReviewOffered")).toBeNull();
  });

  it("returns the purpose's hire roles only for a company that has one", () => {
    expect(rolesFirstOf(base)).toEqual([]);
    expect(rolesFirstOf({ ...base, purpose: "media", purposeToggles: { hireRolesFirst: ["Designer", "Writer"] } })).toEqual(["Designer", "Writer"]);
  });
});
