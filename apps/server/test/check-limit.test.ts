// BOS-1152: the runners follow "Checks at once" after a launcher restart, and a lower limit always says why.
import { describe, expect, it } from "vitest";
import { agentsAtOnce, budgetLine, checkLimitReconciler, isTransientStagingRun, limitReason, MEMORY_DEADBAND_BYTES, memoryLine, memoryOff, offWhy, runnerMemoryOverText, runnerOff, STAGING_TRANSIENT_CAP_MS, wizardMemoryLine } from "../src/services/check-limit.js";
import type { LauncherChecks } from "../src/services/launcher.js";

const GB = 1024 ** 3;
const lc = (o: Partial<LauncherChecks> = {}): LauncherChecks => ({ requested: 3, slots: 3, memoryBytes: 22 * GB, reason: null, runners: [{ slug: "a", slots: 3, memoryBytes: 22 * GB }], ...o });

describe("BOS-1498: agentsAtOnce and memoryLine", () => {
  it("counts the company limit (never above the all-companies one) plus the background slots", () => {
    expect(agentsAtOnce({ instance: 8, company: 4, background: 2 })).toBe(6);
    expect(agentsAtOnce({ instance: 2, company: 2, background: 0 })).toBe(2);
    expect(agentsAtOnce({ instance: 3, company: 5, background: 1 })).toBe(4);
  });
  it("shows the launcher's line, saying first when a runner still has another size", () => {
    const why = "11 GB: 6 agents at once and 1 check, on a 16 GB machine.";
    expect(memoryLine(null)).toBeNull();
    expect(memoryLine(lc())).toBeNull(); // an older launcher gives no line
    expect(memoryLine(lc({ memoryBytes: 11 * GB, why, runners: [{ slug: "a", slots: 1, memoryBytes: 11 * GB }] }))).toBe(why);
    const two = lc({ memoryBytes: 11 * GB, why, runners: [{ slug: "a", slots: 1, memoryBytes: 11 * GB }, { slug: "b", slots: 1, memoryBytes: 16 * GB }] });
    expect(memoryLine(two)).toBe(`Has 16 GB now; from its next restart, ${why}`);
  });
});

describe("BOS-2802: memoryLine leads with how many agents the machine can run", () => {
  const why = "6 GB: 6 agents at once and 1 check would need 11 GB; this 8 GB machine keeps 2 GB for the server and database.";
  const small = lc({ slots: 1, memoryBytes: 6 * GB, agents: 6, ceilingBytes: 6 * GB, why, runners: [{ slug: "a", slots: 1, memoryBytes: 6 * GB }] });
  it("with checks: agents alone, agents plus a check, what a check is, and what to lower", () => {
    // BOS-4106: a check is counted at 5 GB (it peaks at 4 to 4.7 GB), so an 8 GB runner fits 1 agent beside one.
    const eight = { ...small, ceilingBytes: 8 * GB };
    expect(memoryLine(eight, true)).toBe(
      "This machine can run 6 agents at once, or 1 agent plus 1 check. (A check is an automated test run of code changes before they merge; only code projects need one.) Agents at once is set to 6: lower it to 1 to keep room for a check.",
    );
    expect(memoryLine(small, true)).toMatch(/^This machine can run 4 agents at once, with no room for a check beside them\./);
  });
  it("without checks: agents only, no mention of a check, and what to lower", () => {
    expect(memoryLine(small, false)).toBe("This machine can run 4 agents at once. Agents at once is set to 6: lower it to 4.");
    expect(memoryLine({ ...small, agents: 3 }, false)).toBe("This machine can run 4 agents at once.");
    // The owner's 6.7 GB machine: 4.7 GB for the runner, so 2 agents and no checks counted.
    const owners = lc({ agents: 6, ceilingBytes: 4.7 * GB, memoryBytes: 4.7 * GB, why, runners: [] });
    expect(memoryLine(owners, false)).toBe("This machine can run 2 agents at once. Agents at once is set to 6: lower it to 2.");
  });
  it("says nothing to lower when the settings fit, and when no check fits at all", () => {
    const big = lc({ agents: 6, ceilingBytes: 30 * GB, why, runners: [{ slug: "a", slots: 3, memoryBytes: 22 * GB }] });
    expect(memoryLine({ ...big, memoryBytes: 22 * GB }, true)).toMatch(/^This machine can run 28 agents at once, or 23 agents plus 1 check\. \(A check is .*\)$/);
    expect(memoryLine(lc({ agents: 1, ceilingBytes: 4 * GB, memoryBytes: 4 * GB, why, runners: [] }), true)).toMatch(/^This machine can run 2 agents at once, with no room for a check beside them\./);
  });
  it("falls back to the launcher's own line when it did not send the machine's limit", () => {
    expect(memoryLine(lc({ agents: 6, why, runners: [] }), true)).toBe(why);
  });
});

describe("BOS-4032: memoryLine with the host shared between runners", () => {
  const budget = { hostBytes: 40 * GB, reserveBytes: 6 * GB, otherLimitedBytes: 8 * GB, others: [], unlimited: ["db"], budgetBytes: 26 * GB, needBytes: 32 * GB, runnersBytes: 26 * GB, scaled: true, over: false };
  const own = "12.5 GB: this company's share of this 40 GB machine (15 agents at once and 1 check; it would like 20 GB).";
  const shared = lc({ why: "22 GB: 17 agents at once and 1 check.", memoryBytes: 22 * GB, budget, runners: [{ slug: "big", slots: 1, memoryBytes: 25 * GB, plannedBytes: 12.5 * GB, plannedSlots: 1, why: own }] });
  it("BOS-5070: an older shared-host launcher no longer prints a per-company line", () => {
    const line = memoryLine(shared)!;
    expect(line).toContain("Has 25 GB now; from its next restart, 22 GB: 17 agents at once and 1 check.");
    expect(line).toContain("All runners together: 26 GB of this 40 GB machine, 8 GB for other containers; 6 GB kept for the server and database.");
    expect(line).not.toContain("Each company's runner");
  });
  it("BOS-5070: Settings on an older shared-host launcher no longer lists each company's runner", () => {
    const three = lc({
      why: "22 GB: 17 agents at once and 1 check.",
      memoryBytes: 22 * GB,
      budget,
      runners: [
        { slug: "big", slots: 1, memoryBytes: 25 * GB, plannedBytes: 12.5 * GB, plannedSlots: 1, why: own },
        { slug: "small", slots: 1, memoryBytes: 3.75 * GB, plannedBytes: 3.75 * GB, plannedSlots: 1, why: "3.8 GB: ..." },
      ],
    });
    const line = memoryLine(three)!;
    expect(line).not.toContain("Each company's runner");
    expect(line).toContain("All runners together:");
  });
  it("a runner within 512 MB of its share is on plan while the machine fits; exact while it is over (infra review)", () => {
    const r = { slug: "a", slots: 1, memoryBytes: 12.25 * GB, plannedBytes: 12.5 * GB, plannedSlots: 1 };
    expect(runnerOff(r, { slots: 1, memoryBytes: 22 * GB, budget })).toBe(false);
    expect(runnerOff({ ...r, memoryBytes: 11.5 * GB }, { slots: 1, memoryBytes: 22 * GB, budget })).toBe(true);
    expect(runnerOff(r, { slots: 1, memoryBytes: 22 * GB, budget: { ...budget, over: true } })).toBe(true);
    // An older launcher (no budget): exact, as before.
    expect(runnerOff({ slug: "a", slots: 1, memoryBytes: 22 * GB - 1 }, { slots: 1, memoryBytes: 22 * GB })).toBe(true);
    expect(MEMORY_DEADBAND_BYTES).toBe(512 * 1024 ** 2);
  });
  it("says when the limits add up to more than the machine has", () => {
    expect(budgetLine({ budget: { ...budget, over: true } })).toMatch(/That is more than the machine has, so it may run out of memory\.$/);
    expect(budgetLine({ budget: null })).toBeNull();
    expect(budgetLine({})).toBeNull();
  });
});

describe("BOS-4106: Settings says when a runner got less than it needs, and what other containers are allowed", () => {
  // A launcher whose runner limits are ceilings (it sends peerIdleBytes). A 30 GB machine with Penpot and a staging runner.
  const budget = {
    hostBytes: 30 * GB,
    reserveBytes: 4.5 * GB,
    otherLimitedBytes: 10.6 * GB,
    guardBytes: 0,
    others: [
      { name: "penpot", memoryBytes: 4.6 * GB },
      { name: "boss-man-staging-runner-x", memoryBytes: 4 * GB, runner: true },
      { name: "other-tool", memoryBytes: 2 * GB },
    ],
    unlimited: ["db"],
    budgetBytes: 17.9 * GB,
    peerIdleBytes: GB,
    short: [],
    needBytes: 30 * GB,
    runnersBytes: 24 * GB,
    scaled: true,
    over: false,
  };
  const runners = [
    { slug: "boss-man-co", slots: 1, memoryBytes: 16.75 * GB, plannedBytes: 16.75 * GB, plannedSlots: 1, why: "16.8 GB: less than ...", neededBytes: 19 * GB },
    { slug: "small", slots: 1, memoryBytes: 8 * GB, plannedBytes: 8 * GB, plannedSlots: 1, why: "8 GB: 1 agent at once and 1 check." },
  ];
  it("BOS-5070: names the short runner with what it needs, the other containers' limits, sharing, and advice in Soo's words", () => {
    const line = memoryLine(lc({ why: "x", memoryBytes: 16 * GB, budget, runners, companies: { "boss-man-co": { agents: 12, checks: true }, small: { agents: 1, checks: false } } }));
    expect(line).toBe(
      "This machine has 30 GB of memory. 4.5 GB of it is kept for the server and database, and other containers may use up to 6.6 GB (penpot 4.6 GB, other-tool 2 GB). " +
        "boss-man-co's runner can use up to 16.8 GB. With its settings it needs 19 GB, so its agents may be slow or stop part-way. small's runner can use up to 8 GB. " +
        "Each limit is worked out with the other runners idle, counted at 1 GB each, so the machine can run short if several are busy at once. " +
        "To give boss-man-co's runner more memory, give penpot or other-tool a smaller memory limit, lower Agents at once, move a company to another machine or add memory to this machine.",
    );
  });
  it("says nothing about a shortfall when every runner got what it needs", () => {
    const line = memoryLine(lc({ why: "x", memoryBytes: 16 * GB, budget, runners: [runners[1]!] }));
    expect(line).toBe(
      "This machine has 30 GB of memory. 4.5 GB of it is kept for the server and database, and other containers may use up to 6.6 GB (penpot 4.6 GB, other-tool 2 GB). " +
        "small's runner can use up to 8 GB. Each limit is worked out with the other runners idle, counted at 1 GB each, so the machine can run short if several are busy at once.",
    );
    expect(line).not.toContain("With its settings");
  });
  it("BOS-5070: Settings no longer says a runner is under 6 GB, and the card says what holds the memory instead of 'adds up to more than it has'", () => {
    const over = { ...budget, short: ["boss-man-co"], over: true };
    const line = memoryLine(lc({ why: "x", memoryBytes: 16 * GB, budget: over, runners, companies: { "boss-man-co": { agents: 12, checks: true }, small: { agents: 1, checks: false } } }));
    expect(line).not.toContain("under the 6 GB");
    expect(line).not.toContain("got less memory");
    const card = runnerMemoryOverText(over);
    expect(card).toMatch(/^A Boss Man runner on this 30 GB machine has a memory limit that doesn't fit beside everything else: 4\.5 GB is kept for the server, database and Docker, other containers are allowed 6\.6 GB \(penpot 4\.6 GB, other-tool 2 GB\), and each other runner is counted at 1 GB while idle\. boss-man-co is under the 6 GB/);
    expect(card).not.toMatch(/add up to more/);
  });
});

describe("BOS-5070: wizard and Settings memory wording (Soo's words)", () => {
  const GB = 1024 ** 3;
  const budget = (hostGB: number, extra: Record<string, unknown> = {}) => ({
    hostBytes: hostGB * GB,
    reserveBytes: 1.5 * GB,
    otherLimitedBytes: 0,
    guardBytes: 0,
    others: [],
    unlimited: [],
    budgetBytes: Math.max(0, (hostGB - 1.5) * GB),
    peerIdleBytes: GB,
    runnerCount: 1,
    short: [] as string[],
    envMemoryCap: null as number | null,
    needBytes: 6 * GB,
    runnersBytes: 2 * GB,
    scaled: true,
    over: false,
    ...extra,
  });
  const small = lc({
    why: "x",
    memoryBytes: 2 * GB,
    agents: 1,
    ceilingBytes: 2 * GB,
    budget: budget(3.7, { short: ["fernfield-reports"], over: true }),
    companies: { "fernfield-reports": { agents: 1, checks: false } },
    runners: [{ slug: "fernfield-reports", slots: 1, memoryBytes: 0, plannedBytes: 2 * GB, plannedSlots: 1, why: "x", neededBytes: 6 * GB }],
  });
  const eight = lc({
    why: "x",
    memoryBytes: 4.5 * GB,
    agents: 1,
    ceilingBytes: 4.5 * GB,
    budget: budget(8, { reserveBytes: 3.2 * GB, short: ["acme"], over: true }),
    companies: { acme: { agents: 1, checks: true } },
    runners: [{ slug: "acme", slots: 1, memoryBytes: 4.5 * GB, plannedBytes: 4.5 * GB, plannedSlots: 1, why: "x", neededBytes: 6 * GB }],
  });
  it("wizard on a 3.7 GB machine says memory, recommendation, risk and that you can carry on, in three sentences", () => {
    const line = wizardMemoryLine(small, "fernfield-reports")!;
    expect(line).toBe("This machine has 3.7 GB of memory, and we recommend at least 8 GB. An agent may be slow or stop part-way. You can carry on and try one small task.");
    expect(line.match(/[.!?](\s|$)/g)!.length).toBeLessThanOrEqual(3);
  });
  it("wizard W0/W2: shows nothing when the machine size is unknown or this company has no runner yet", () => {
    expect(wizardMemoryLine(lc({ why: "x", memoryBytes: 4 * GB, runners: [] }), "acme")).toBeNull();
    const noRunner = lc({ why: "x", memoryBytes: 2 * GB, budget: budget(16), runners: [] });
    expect(wizardMemoryLine(noRunner, "acme")).toBeNull();
  });
  it("wizard W3/W4: never shows 0 GB and gives no restart promise when no limit is in force, nor when the limit is as big as the machine", () => {
    const noLimit = lc({
      why: "x",
      memoryBytes: 11 * GB,
      agents: 6,
      ceilingBytes: 11 * GB,
      budget: budget(16, { scaled: false, runnersBytes: 11 * GB }),
      runners: [{ slug: "a", slots: 1, memoryBytes: 0, plannedBytes: 11 * GB, plannedSlots: 1, why: "x" }],
    });
    expect(wizardMemoryLine(noLimit, "a")).toBe("The runner can use as much of this machine's 16 GB of memory as is free. You can carry on. If memory runs out, an agent or Boss Man itself may stop.");
    expect(wizardMemoryLine({ ...noLimit, memoryLimitSupported: false }, "a")).toBe(
      "This machine's Docker can't limit memory, so the runner can use as much of its 16 GB as is free. You can carry on. If memory runs out, an agent or Boss Man itself may stop.",
    );
    const asBig = { ...noLimit, runners: [{ slug: "a", slots: 1, memoryBytes: 16 * GB, plannedBytes: 16 * GB, plannedSlots: 1, why: "x" }] };
    expect(wizardMemoryLine(asBig, "a")).toBe("The runner can use as much of this machine's 16 GB of memory as is free. You can carry on. If memory runs out, an agent or Boss Man itself may stop.");
    for (const l of [wizardMemoryLine(noLimit, "a")!, wizardMemoryLine({ ...noLimit, memoryLimitSupported: false }, "a")!, memoryLine(noLimit)!]) {
      expect(l).not.toMatch(/0 GB/);
      expect(l).not.toMatch(/next restart/i);
    }
  });
  it("wizard W5/W6: a limit under the settings need says so, with or without 'several agents' and lower Agents advice", () => {
    expect(wizardMemoryLine(eight, "acme")).toBe(
      "The runner can use up to 4.5 GB of this machine's 8 GB of memory. With your settings it needs 6 GB for itself, so an agent may be slow or stop part-way. You can carry on and try one small task.",
    );
    const two = {
      ...eight,
      memoryBytes: 6 * GB,
      ceilingBytes: 6 * GB,
      budget: budget(10, { reserveBytes: 1.5 * GB, short: ["acme"], over: true }),
      companies: { acme: { agents: 2, checks: true } },
      runners: [{ slug: "acme", slots: 1, memoryBytes: 6 * GB, plannedBytes: 6 * GB, plannedSlots: 1, why: "x", neededBytes: 9 * GB }],
    };
    expect(wizardMemoryLine(two, "acme")).toBe(
      "The runner can use up to 6 GB of this machine's 10 GB of memory. With your settings it needs 9 GB for itself, so agents may be slow or stop part-way when several work at once. You can carry on. If that happens, lower Agents at once in Settings → Server and runner → Limits and checks.",
    );
  });
  it("wizard W7: says how much the runner can use, and that it is enough only when known true", () => {
    const normal = lc({
      why: "x",
      memoryBytes: 8 * GB,
      agents: 6,
      ceilingBytes: 8 * GB,
      budget: budget(16, { reserveBytes: 4 * GB, scaled: false, runnersBytes: 8 * GB }),
      companies: { acme: { agents: 6, checks: true } },
      runners: [{ slug: "acme", slots: 1, memoryBytes: 8 * GB, plannedBytes: 8 * GB, plannedSlots: 1, why: "x" }],
    });
    expect(wizardMemoryLine(normal, "acme")).toBe("The runner can use up to 8 GB of this machine's 16 GB of memory. That is enough for your settings.");
    expect(wizardMemoryLine(normal, "acme")).toBe("The runner can use up to 8 GB of this machine's 16 GB of memory. That is enough for your settings.");
    expect(wizardMemoryLine({ ...normal, budget: budget(16, { reserveBytes: 4 * GB, scaled: false, runnersBytes: 8 * GB, envMemoryCap: 9 * GB }) }, "acme")).toBe(
      "The runner can use up to 8 GB of this machine's 16 GB of memory.",
    );
    const waiting = { ...normal, runners: [{ slug: "acme", slots: 1, memoryBytes: 6 * GB, plannedBytes: 8 * GB, plannedSlots: 1, why: "x" }] };
    expect(wizardMemoryLine(waiting, "acme")).toBe("The runner can use up to 6 GB of this machine's 16 GB of memory.");
  });
  it("Settings follows S1–S4 for the finished examples", () => {
    expect(memoryLine(eight)!).toBe(
      "This machine has 8 GB of memory, and 3.2 GB of it is kept for the server and database. acme's runner can use up to 4.5 GB. With its settings it needs 6 GB, so its agents may be slow or stop part-way. To give it more memory, add memory to this machine.",
    );
    const dockerCannot = { ...small, memoryLimitSupported: false };
    expect(memoryLine(dockerCannot)!).toBe(
      "This machine has 3.7 GB of memory. This machine's Docker can't limit memory, so fernfield-reports's runner can use as much as is free. If memory runs out, an agent or Boss Man itself may stop. We recommend at least 8 GB.",
    );
    const thirty = lc({
      why: "x",
      memoryBytes: 16.8 * GB,
      budget: budget(30, {
        reserveBytes: 4.5 * GB,
        otherLimitedBytes: 6.6 * GB,
        others: [
          { name: "penpot", memoryBytes: 4.6 * GB },
          { name: "other-tool", memoryBytes: 2 * GB },
        ],
        runnerCount: 2,
        short: [] as string[],
        runnersBytes: 24.8 * GB,
        scaled: true,
        over: false,
      }),
      companies: { acme: { agents: 12, checks: true }, small: { agents: 1, checks: false } },
      runners: [
        { slug: "acme", slots: 1, memoryBytes: 16.8 * GB, plannedBytes: 16.8 * GB, plannedSlots: 1, why: "x", neededBytes: 19 * GB },
        { slug: "small", slots: 1, memoryBytes: 8 * GB, plannedBytes: 8 * GB, plannedSlots: 1, why: "x" },
      ],
    });
    expect(memoryLine(thirty)!).toBe(
      "This machine has 30 GB of memory. 4.5 GB of it is kept for the server and database, and other containers may use up to 6.6 GB (penpot 4.6 GB, other-tool 2 GB). " +
        "acme's runner can use up to 16.8 GB. With its settings it needs 19 GB, so its agents may be slow or stop part-way. small's runner can use up to 8 GB. " +
        "Each limit is worked out with the other runners idle, counted at 1 GB each, so the machine can run short if several are busy at once. " +
        "To give acme's runner more memory, give penpot or other-tool a smaller memory limit, lower Agents at once, move a company to another machine or add memory to this machine.",
    );
  });
  it("Settings S2: no limit (Docker can apply one or can't tell why) and a waiting limit, never 0 GB", () => {
    const unknown = memoryLine(small)!;
    expect(unknown).not.toMatch(/0 GB/);
    expect(unknown).not.toMatch(/next restart/i);
    expect(unknown).toContain("fernfield-reports's runner has no memory limit, so it can use as much as is free. If memory runs out, an agent or Boss Man itself may stop.");
    expect(unknown).toContain("To give it more memory, add memory to this machine.");
    expect(unknown).not.toMatch(/lower Agents at once|move a company|other runners/);
    const canApply = { ...small, memoryLimitSupported: true };
    expect(memoryLine(canApply)!).toContain("fernfield-reports's runner has no memory limit now. After its next restart it can use up to 2 GB.");
    const waiting = lc({
      why: "x",
      memoryBytes: 24 * GB,
      memoryLimitSupported: true,
      budget: budget(40, { reserveBytes: 6 * GB, runnerCount: 1, short: ["acme"], over: true }),
      companies: { acme: { agents: 12, checks: true } },
      runners: [{ slug: "acme", slots: 1, memoryBytes: 24 * GB, plannedBytes: 20 * GB, plannedSlots: 1, why: "x", neededBytes: 22 * GB }],
    });
    expect(memoryLine(waiting)!).toContain("acme's runner can use up to 24 GB now, and up to 20 GB after its next restart. With its settings it needs 22 GB, so its agents may be slow or stop part-way.");
  });
  it("a runner with no limit is not treated as off-plan where the host cannot apply limits (no churn), and offWhy says no limit", () => {
    const r = { slug: "a", slots: 1, memoryBytes: 0, plannedBytes: 2 * GB, plannedSlots: 1 };
    const host = { slots: 1, memoryBytes: 2 * GB, budget: budget(3.7, { short: ["a"], over: true }), memoryLimitSupported: false };
    expect(memoryOff(r, host)).toBe(false);
    expect(runnerOff(r, host)).toBe(false);
    expect(memoryOff(r, { ...host, memoryLimitSupported: true })).toBe(true);
    expect(offWhy({ ...host, memoryLimitSupported: true, runners: [r] })).toBe("the runner launcher's plan differs from what this runner was made with (a: memory no limit → 2 GB).");
    expect(offWhy({ ...host, memoryLimitSupported: true, runners: [r] })).not.toContain("0 GB");
  });
  it("the memory card follows the same advice rules and names no other runner when there is one", () => {
    const card = runnerMemoryOverText({
      ...budget(8, { reserveBytes: 3.2 * GB, short: ["acme"], over: true, scaled: true, runnersBytes: 4.5 * GB }),
      shortCanLowerAgents: false,
    });
    expect(card).toContain("What to do: add memory to this machine. This card closes itself once the limits fit.");
    expect(card).not.toContain("lower Settings");
    expect(card).not.toContain("each other runner");
    const card2 = runnerMemoryOverText({
      ...budget(10, { reserveBytes: 1.5 * GB, short: ["acme"], over: true, scaled: true, runnersBytes: 4.5 * GB }),
      shortCanLowerAgents: true,
    });
    expect(card2).toContain("lower Settings → Server and runner → Limits and checks → Agents at once");
  });
});

describe("limitReason", () => {
  it("has no reason when the limit is the setting", () => expect(limitReason(3, lc())).toBeNull());
  it("keeps the launcher's own reason", () => expect(limitReason(3, lc({ slots: 2, reason: "Not enough free memory." }))).toBe("Not enough free memory."));
  it("explains a launcher that was never sent the setting (the 1-at-once case)", () => {
    const r = limitReason(3, lc({ requested: 1, slots: 1, reason: null }));
    expect(r).toMatch(/not been given your setting of 3/);
  });
  it("never leaves a lower limit without a reason, for every combination", () => {
    for (const setting of [1, 2, 3, 8])
      for (const slots of [1, 2, 3, 8])
        for (const requested of [null, 1, setting])
          for (const reason of [null, "because"]) {
            const r = limitReason(setting, lc({ requested, slots, reason }));
            if (slots < setting) expect(r, `${setting}/${slots}/${requested}/${reason}`).toBeTruthy();
            else expect(r).toBeNull();
          }
  });
});

describe("checkLimitReconciler", () => {
  function setup(first: LauncherChecks, afterPush: LauncherChecks, hold = false) {
    let current = first;
    const calls: string[] = [];
    const whys: string[] = [];
    let t = 0;
    const rec = checkLimitReconciler({
      slots: async () => 3,
      launch: { enabled: true, setChecks: async (n) => { calls.push(`set ${n}`); current = afterPush; }, checks: async () => current },
      holdActive: async () => hold,
      startDrain: async (why) => { calls.push("drain"); whys.push(why); },
      now: () => t,
    });
    return { rec, calls, whys, tick: (ms: number) => (t += ms) };
  }

  it("sends the setting again to a launcher that fell back to 1, then drains the runner", async () => {
    const { rec, calls, whys } = setup(lc({ requested: 1, slots: 1, runners: [{ slug: "a", slots: 1, memoryBytes: 16 * GB }] }), lc({ runners: [{ slug: "a", slots: 1, memoryBytes: 16 * GB }] }));
    expect(await rec.step()).toBe("draining");
    expect(calls).toEqual(["set 3", "drain"]);
    // BOS-4360: the drain says which runner is off its plan and what differs, for the update's record.
    expect(whys).toEqual(["Boss Man's once-a-minute runner sizing check found that the runner launcher's plan differs from what this runner was made with (a: check slots 1 → 3; memory 16 GB → 22 GB)."]);
  });

  it("BOS-4360: offWhy names only the runners off their plan, each with what differs (its own planned share when given)", () => {
    const two = lc({
      runners: [
        { slug: "a", slots: 3, memoryBytes: 22 * GB },
        { slug: "b", slots: 2, memoryBytes: 8 * GB, plannedSlots: 1, plannedBytes: 8 * GB },
        { slug: "c", slots: 3, memoryBytes: 6 * GB, plannedSlots: 3, plannedBytes: 7 * GB },
      ],
    });
    expect(offWhy(two)).toBe("the runner launcher's plan differs from what these runners were made with (b: check slots 2 → 1, c: memory 6 GB → 7 GB).");
  });

  it("does nothing when the launcher and runners already follow the setting", async () => {
    const { rec, calls } = setup(lc(), lc());
    expect(await rec.step()).toBe("ok");
    expect(calls).toEqual([]);
  });

  it("does not start a second drain while a hold is on, or inside the cool-down", async () => {
    const off = lc({ runners: [{ slug: "a", slots: 1, memoryBytes: 16 * GB }] });
    const held = setup(off, off, true);
    expect(await held.rec.step()).toBe("waiting");
    expect(held.calls).toEqual([]);
    const s = setup(off, off);
    expect(await s.rec.step()).toBe("draining");
    expect(await s.rec.step()).toBe("waiting");
    s.tick(11 * 60_000);
    expect(await s.rec.step()).toBe("draining");
  });

  it("BOS-1498: pushes when Agents at once changed, and not again and again to a launcher too old to take it", async () => {
    const calls: string[] = [];
    let current = lc({ agents: 6 });
    const rec = checkLimitReconciler({
      slots: async () => 3,
      agents: async () => 4,
      launch: { enabled: true, setChecks: async (n, a) => { calls.push(`set ${n} ${a}`); current = lc({ agents: a }); }, checks: async () => current },
      holdActive: async () => false,
      startDrain: async () => { calls.push("drain"); },
    });
    expect(await rec.step()).toBe("pushed");
    expect(calls).toEqual(["set 3 4"]);
    // An older launcher reports no agents: only the slots are compared.
    const old: string[] = [];
    const recOld = checkLimitReconciler({ slots: async () => 3, agents: async () => 4, launch: { enabled: true, setChecks: async (n, a) => void old.push(`set ${n} ${a}`), checks: async () => lc() }, holdActive: async () => false, startDrain: async () => {} });
    expect(await recOld.step()).toBe("ok");
    expect(old).toEqual([]);
  });

  it("BOS-4032: sends each company's need to a launcher that shares the host, once, and drains a runner off its own size", async () => {
    const calls: string[] = [];
    const needs = { big: { agents: 6, checks: true }, small: { agents: 3, checks: false } };
    const budget = { hostBytes: 40 * GB, reserveBytes: 6 * GB, otherLimitedBytes: 8 * GB, others: [], unlimited: [], budgetBytes: 26 * GB, needBytes: 16 * GB, runnersBytes: 16 * GB, scaled: false, over: false };
    const runners = [
      { slug: "big", slots: 1, memoryBytes: 25 * GB, plannedBytes: 11 * GB, plannedSlots: 1 },
      { slug: "small", slots: 1, memoryBytes: 5 * GB, plannedBytes: 5 * GB, plannedSlots: 1 },
    ];
    let current = lc({ slots: 1, requested: 3, agents: 6, budget, runners });
    const rec = checkLimitReconciler({
      slots: async () => 3,
      agents: async () => 6,
      companies: async () => needs,
      launch: { enabled: true, setChecks: async (n, a, c) => { calls.push(`set ${n} ${a} ${JSON.stringify(c)}`); current = { ...current, companies: c }; }, checks: async () => current },
      holdActive: async () => false,
      startDrain: async () => { calls.push("drain"); },
    });
    // The big runner still has the old instance-wide 25 GB: it is off its own 11 GB, even though the one plan says 22 GB. The
    // machine isn't over-promised (this fake budget says so), so it waits SETTLE_PASSES passes in a row first (infra review).
    expect(await rec.step()).toBe("settling");
    expect(await rec.step()).toBe("settling");
    expect(await rec.step()).toBe("draining");
    expect(calls).toEqual([`set 3 6 ${JSON.stringify(needs)}`, "drain"]);
    // Recreated at its own size: nothing more to push or drain.
    current = { ...current, runners: runners.map((r) => ({ ...r, memoryBytes: r.plannedBytes })) };
    calls.length = 0;
    expect(await rec.step()).toBe("ok");
    expect(calls).toEqual([]);
  });

  it("BOS-4032 (infra review): drift that goes away before it settles drains nothing; an over-promised machine drains at once", async () => {
    const budget = { hostBytes: 40 * GB, reserveBytes: 6 * GB, otherLimitedBytes: 8 * GB, others: [], unlimited: [], budgetBytes: 26 * GB, needBytes: 16 * GB, runnersBytes: 16 * GB, scaled: true, over: false };
    const onPlan = [{ slug: "a", slots: 1, memoryBytes: 12 * GB, plannedBytes: 12 * GB, plannedSlots: 1 }];
    // Another stack recreates a 4 GB runner: for a pass or two our share is 2 GB larger, then back.
    const drift = [{ ...onPlan[0]!, plannedBytes: 14 * GB }];
    const calls: string[] = [];
    let current = lc({ slots: 1, requested: 3, budget, runners: drift });
    const rec = checkLimitReconciler({ slots: async () => 3, launch: { enabled: true, setChecks: async () => {}, checks: async () => current }, holdActive: async () => false, startDrain: async () => void calls.push("drain") });
    expect(await rec.step()).toBe("settling");
    expect(await rec.step()).toBe("settling");
    current = { ...current, runners: onPlan };
    expect(await rec.step()).toBe("ok");
    current = { ...current, runners: drift };
    expect(await rec.step()).toBe("settling"); // the count starts again
    expect(calls).toEqual([]);
    // Over-promised (runners still on old, larger limits): no wait.
    current = { ...current, budget: { ...budget, over: true } };
    expect(await rec.step()).toBe("draining");
    expect(calls).toEqual(["drain"]);
  });

  it("BOS-4032: never sends the per-company list to a launcher that doesn't report a budget", async () => {
    const calls: unknown[] = [];
    const rec = checkLimitReconciler({ slots: async () => 3, agents: async () => 6, companies: async () => ({ a: { agents: 1, checks: true } }), launch: { enabled: true, setChecks: async (...a) => void calls.push(a), checks: async () => lc({ agents: 6 }) }, holdActive: async () => false, startDrain: async () => {} });
    expect(await rec.step()).toBe("ok");
    expect(calls).toEqual([]);
  });

  it("skips quietly when the launcher is off or too old", async () => {
    const rec = checkLimitReconciler({ slots: async () => 3, launch: { enabled: true, setChecks: async () => {}, checks: async () => null }, holdActive: async () => false, startDrain: async () => {} });
    expect(await rec.step()).toBe("off");
  });

  it("BOS-5070: passes whether Docker can limit memory to the budget watch", async () => {
    let seen: unknown;
    const rec = checkLimitReconciler({
      slots: async () => 3,
      launch: { enabled: true, setChecks: async () => {}, checks: async () => lc({ memoryLimitSupported: false }) },
      onBudget: async (_b, supported) => { seen = supported; },
      holdActive: async () => false,
      startDrain: async () => {},
    });
    await rec.step();
    expect(seen).toBe(false);
  });

  it("BOS-4484: defers runner drains and budget alerts while an on-demand staging deploy is actively running, then resumes once it finishes", async () => {
    const calls: string[] = [];
    let stagingActive = true;
    const overBudget = { hostBytes: 39 * GB, reserveBytes: 6 * GB, otherLimitedBytes: 12 * GB, others: [], unlimited: [], budgetBytes: 18.75 * GB, needBytes: 23 * GB, runnersBytes: 18.75 * GB, actualRunnersBytes: 23 * GB, scaled: true, over: true };
    const offRunner = [{ slug: "main", slots: 2, memoryBytes: 23 * GB, plannedBytes: 18.75 * GB, plannedSlots: 1 }];
    const current = lc({ slots: 1, requested: 3, budget: overBudget, runners: offRunner });
    const rec = checkLimitReconciler({
      slots: async () => 3,
      launch: { enabled: true, setChecks: async () => {}, checks: async () => current },
      onBudget: async () => { calls.push("budget"); },
      holdActive: async () => false,
      startDrain: async () => { calls.push("drain"); },
      stagingRunning: async () => stagingActive,
    });
    // While staging is running, neither onBudget nor startDrain fires.
    expect(await rec.step()).toBe("waiting");
    expect(calls).toEqual([]);
    // Once staging finishes (or fails open past the failsafe cap), enforcement resumes immediately.
    stagingActive = false;
    expect(await rec.step()).toBe("draining");
    expect(calls).toEqual(["budget", "drain"]);
  });
});

describe("isTransientStagingRun (BOS-4484)", () => {
  const now = Date.parse("2026-12-20T16:40:00Z");
  it("is true only for a fresh running staging status and fails open when stale, finished or invalid", () => {
    expect(isTransientStagingRun({ result: "running", started: "2026-12-20T16:38:00Z" }, now)).toBe(true);
    expect(isTransientStagingRun({ result: "running", started: new Date(now - STAGING_TRANSIENT_CAP_MS).toISOString() }, now)).toBe(false);
    expect(isTransientStagingRun({ result: "running", started: new Date(now + 5 * 60_000).toISOString() }, now)).toBe(false);
    expect(isTransientStagingRun({ result: "deployed", started: "2026-12-20T16:38:00Z" }, now)).toBe(false);
    expect(isTransientStagingRun({ result: "running", started: "not-a-date" }, now)).toBe(false);
    expect(isTransientStagingRun(null, now)).toBe(false);
  });
});

describe("CHECK_MEMORY_CEILING_BYTES (BOS-1165)", () => {
  it("matches the default ceiling check-all.sh applies, so the panel shows the figure that is enforced", async () => {
    const { readFileSync } = await import("node:fs");
    const { CHECK_MEMORY_CEILING_BYTES } = await import("../src/services/check-limit.js");
    const script = readFileSync(new URL("../../../scripts/check-all.sh", import.meta.url), "utf8");
    const m = /BOSSMAN_CHECK_MEMORY_MB:-(\d+)/.exec(script);
    expect(m).not.toBeNull();
    expect(Number(m![1]) * 1024 ** 2).toBe(CHECK_MEMORY_CEILING_BYTES);
  });
});
