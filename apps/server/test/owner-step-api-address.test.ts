import { describe, expect, it } from "vitest";
import { lintOwnerSteps, NOT_OVERRIDABLE, sh, step } from "../src/services/steps.js";
import { checkAsk } from "../src/services/card-check.js";
import { checkOwnerSetup, ownerSetupWriteCheck } from "../src/services/owner-setup-check.js";

// R33 (BOS-3417): an owner step that sends the owner to a raw /api/ address is refused. On 3 Dec a card told the owner
// to type /api/projects/<id>/cost-repair into their browser; the route hung for over 5 minutes.

const lint = (steps: string[]) => lintOwnerSteps(steps, { serverHost: "boss.example.net" }).refuse.filter((x) => x.rule === "R33");
const BAD = "In Boss Man, open Settings → Server and runner → This server, then in your browser open `/api/projects/0f3a9c1e-1111-4222-8333-444455556666/cost-repair` and read the numbers.";

describe("R33: no raw /api/ address in an owner step", () => {
  it("refuses the 3 Dec wording, naming the address and the fix", () => {
    const r = lint([BAD]);
    expect(r).toHaveLength(1);
    expect(r[0]!.step).toBe(1);
    expect(r[0]!.problem).toContain("/api/projects/0f3a9c1e-1111-4222-8333-444455556666/cost-repair");
    expect(r[0]!.problem).toContain("Point the owner at a screen (Settings → …), or have an agent read it");
  });

  it.each([
    ["typed in words", "Type /api/health into your browser's address bar."],
    ["a full address", "Go to https://boss.example.net/api/ready and tell me what it says."],
    ["a markdown link", "Open [the report](https://boss.example.net/api/projects/x/report) and read it."],
    ["a link in brackets", "Open the report (http://192.168.1.50:3100/api/report)."],
    ["inside inline code", "Visit `boss.example.net/api/ready`."],
  ])("refuses %s", (_name, text) => {
    expect(lint([text])).toHaveLength(1);
  });

  it("names the step that has it, among others", () => {
    const r = lint(["Open Settings → Server and runner.", "Press Done.", BAD]);
    expect(r.map((x) => x.step)).toEqual([3]);
  });

  it("leaves steps with no /api/ alone", () => {
    expect(lint(["Open Settings → Server and runner → This server and read the version."])).toEqual([]);
    expect(lint(["Open https://boss.example.net/projects/x/cost-repair."])).toEqual([]);
    // "api" with no slash on both sides is not an address.
    expect(lint(["Create an API token and paste it into Settings → Secrets."])).toEqual([]);
    expect(lint(["Use the api.example.com host."])).toEqual([]);
  });

  it("leaves an outside site's own page whose path has /api/ in the middle", () => {
    expect(lint(["Read https://docs.example.com/fundamentals/api/get-started/create-token/ for how to make a token."])).toEqual([]);
    expect(lint(["Read [the guide](https://docs.example.com/v2/api/tokens) for how to make a token."])).toEqual([]);
  });

  it("does not read a command block: a host command that asks the server on that machine is judged by the command rules", () => {
    const t = step("Check Boss Man answers. This prints the answer:", sh("curl -s http://127.0.0.1:3100/api/ready", { host: "nas01", as: "login" }));
    expect(lint([t])).toEqual([]);
  });

  it("is overridable, like the other judgement rules", () => {
    expect(NOT_OVERRIDABLE.has("R33")).toBe(false);
  });

  it("a card (raise_decision) with it is refused, and the CEO's lintOverride naming the step lets it through; a non-CEO can't", () => {
    const base = { triedFirst: "An agent can't open the owner's browser; the route is read by the owner.", why: "Shows whether the repair ran.", minutes: 2, ownerMustDo: true, options: ["Done"], steps: ["In Boss Man, open Settings → Server and runner → This server, then open `/api/ready` and check it says ok."] };
    expect(checkAsk(base).error).toContain("raw API address");
    expect(checkAsk({ ...base, byCeo: true }).error).toContain("raw API address");
    const why = "This route is a one-line read, timed at under a second on 3 Dec.";
    expect(checkAsk({ ...base, lintOverride: [{ steps: [1], reason: why }] }).error).toMatch(/Only the CEO/);
    const r = checkAsk({ ...base, byCeo: true, lintOverride: [{ steps: [1], reason: why }] });
    expect(r.error).toBeNull();
  });

  it("ownerSetup (set_ticket_state, create_ticket) is refused when written, and the CEO may override with a reason", () => {
    for (const byCeo of [false, true]) {
      const r = ownerSetupWriteCheck([BAD], {}, { byCeo });
      expect(r.error, String(byCeo)).toContain("raw API address");
    }
    const why = "This route is a one-line read, timed at under a second on 3 Dec.";
    const r = ownerSetupWriteCheck([BAD], {}, { byCeo: true, lintOverride: [{ steps: [1], reason: why }] });
    expect(r).toEqual({ error: null, override: expect.any(String) });
    expect(JSON.parse((r as { override: string }).override)).toEqual([{ steps: [1], rules: ["R33"], reason: why }]);
  });

  it("steps saved before the rule are not re-checked: the move to review and go-live leave them alone", () => {
    expect(ownerSetupWriteCheck([BAD], {}, { byCeo: true, strict: false })).toEqual({ error: null, override: null });
    const live = checkOwnerSetup([BAD], {}, "raise");
    expect([...live.hard, ...live.soft].filter((f) => f.rule === "R33")).toEqual([]);
    expect(checkOwnerSetup([BAD], {}, "write").soft.map((f) => f.rule)).toContain("R33");
  });
});
