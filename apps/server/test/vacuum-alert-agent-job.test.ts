// Direct tests for two pure helpers (BOS-2973, untested-helpers lane row 77):
// opencodeVacuumAlerts (the CEO card for a runner that stopped an OpenCode VACUUM, BOS-622) and
// agentJob (an agent's job words for app-wide search, BOS-2347).
import { describe, expect, it } from "vitest";
import type { AlertInput } from "../src/services/alert-ladder.js";
import { opencodeVacuumAlerts } from "../src/services/opencode-vacuum.js";
import { agentJob } from "../src/routes/search.js";

const GB = 1024 ** 3;
const runner = { id: "runner-1", companyId: "company-1" };
const cut = (heldSeconds: number, agentHome = false, bytes = 20 * GB) => ({ heldSeconds, agentHome, bytes });

function recorder() {
  const inputs: AlertInput[] = [];
  const alerts = opencodeVacuumAlerts({
    alert: async (input) => {
      inputs.push(input);
      return null;
    },
  });
  return { inputs, alerts };
}

describe("opencodeVacuumAlerts", () => {
  it("names a fenced agent's own database when agentHome is set", async () => {
    const { inputs, alerts } = recorder();
    await alerts.onCut(runner, cut(1800, true), new Date("2026-11-07T10:00:00Z"));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.question).toContain("a fenced agent's own OpenCode database");
    expect(inputs[0]!.question).not.toContain("the runner's OpenCode database");
  });

  it("names the runner's database when agentHome is not set", async () => {
    const { inputs, alerts } = recorder();
    await alerts.onCut(runner, cut(1800, false), new Date("2026-11-07T10:00:00Z"));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.question).toContain("the runner's OpenCode database");
    expect(inputs[0]!.question).not.toContain("a fenced agent's own OpenCode database");
  });

  it("reports the size in GB with one decimal", async () => {
    const { inputs, alerts } = recorder();
    await alerts.onCut(runner, cut(60, false, 1.5 * GB), new Date("2026-11-07T10:00:00Z"));
    await alerts.onCut(runner, cut(60, false, 20 * GB), new Date("2026-11-07T10:00:00Z"));
    expect(inputs[0]!.question).toContain("(1.5 GB)");
    expect(inputs[1]!.question).toContain("(20.0 GB)");
  });

  it("rounds the minutes, with a floor of 1 for a few seconds", async () => {
    const { inputs, alerts } = recorder();
    for (const heldSeconds of [3, 89, 90, 1800]) {
      await alerts.onCut(runner, cut(heldSeconds), new Date("2026-11-07T10:00:00Z"));
    }
    expect(inputs.map((i) => /held every new OpenCode run for (\d+) min/.exec(i.question)![1])).toEqual(["1", "1", "2", "30"]);
  });

  it("dedupes per runner per UTC day", async () => {
    const { inputs, alerts } = recorder();
    await alerts.onCut(runner, cut(1800), new Date("2026-11-07T00:00:01Z"));
    await alerts.onCut(runner, cut(1800, true), new Date("2026-11-07T23:59:59Z"));
    await alerts.onCut(runner, cut(1800), new Date("2026-11-08T00:00:01Z"));
    await alerts.onCut({ id: "runner-2", companyId: "company-1" }, cut(1800), new Date("2026-11-07T10:00:00Z"));
    expect(inputs.map((i) => i.dedupeKey)).toEqual([
      "opencode-vacuum:runner-1:2026-11-07",
      "opencode-vacuum:runner-1:2026-11-07",
      "opencode-vacuum:runner-1:2026-11-08",
      "opencode-vacuum:runner-2:2026-11-07",
    ]);
    expect(inputs[0]!.companyId).toBe("company-1");
    expect(inputs[0]!.kind).toBe("opencode_vacuum_cut");
  });
});

describe("agentJob", () => {
  it("says CEO for a ceo, whatever its title or duty", () => {
    expect(agentJob({ role: "ceo", title: null, duty: null })).toBe("CEO");
    expect(agentJob({ role: "ceo", title: "Boss", duty: "wiki" })).toBe("CEO");
  });

  it("uses the title when one is set", () => {
    expect(agentJob({ role: "engineer", title: "Senior Dev", duty: null })).toBe("Senior Dev");
    expect(agentJob({ role: "manager", title: "Release Manager", duty: null })).toBe("Release Manager");
    expect(agentJob({ role: "engineer", title: "Keeper", duty: "wiki" })).toBe("Keeper");
  });

  it("says Wiki Maintainer for the wiki duty with no title", () => {
    expect(agentJob({ role: "engineer", title: null, duty: "wiki" })).toBe("Wiki Maintainer");
  });

  it("says Manager for a manager with no title", () => {
    expect(agentJob({ role: "manager", title: null, duty: null })).toBe("Manager");
  });

  it("says Agent otherwise", () => {
    expect(agentJob({ role: "engineer", title: null, duty: null })).toBe("Agent");
    expect(agentJob({ role: "engineer", title: null, duty: "support" })).toBe("Agent");
  });
});
