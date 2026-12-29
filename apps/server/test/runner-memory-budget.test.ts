// BOS-4032: each company's runner is sized for that company, and one card says when the runners and other containers are
// promised more memory than the machine has, closing itself once they fit.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { agents, companies, projects, settings } from "../src/db/schema.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { kindCeiling } from "../src/services/alert-kinds.js";
import { checksRunHere, readCompanyNeeds, RUNNER_MEMORY_ALERT_KEY, runnerBudgetWatch, runnerMemoryFitsReason, runnerMemoryOverText } from "../src/services/check-limit.js";
import { RUNNER_SLUG_KEY, type LauncherBudget } from "../src/services/launcher.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await openPglite());
});
afterEach(async () => {
  await close();
});

const GB = 1024 ** 3;
const T0 = new Date("2026-12-09T15:00:00Z");
const limits = { instance: 8, company: 6, background: 2 };

async function company(name: string, slug: string, agentCount: number, opts: { repo?: boolean; paused?: number } = {}) {
  const [c] = await db.insert(companies).values({ name }).returning({ id: companies.id });
  await db.insert(settings).values({ key: `${RUNNER_SLUG_KEY}${c!.id}`, value: slug });
  for (let i = 0; i < agentCount + (opts.paused ?? 0); i++) await db.insert(agents).values({ companyId: c!.id, name: `${name} ${i}`, role: "worker", agentKind: "claude", paused: i >= agentCount });
  if (opts.repo) await db.insert(projects).values({ companyId: c!.id, name: "Code", repoUrl: "https://example.com/repo.git" });
  return c!.id;
}

describe("readCompanyNeeds", () => {
  it("sizes each company from its own unpaused agents (never over the run limit plus background slots), and checks only where code is", async () => {
    await company("Big Co", "big-co", 12, { repo: true });
    await company("Small Co", "small-co", 3, { paused: 5 });
    await company("Empty Co", "empty-co", 0);
    expect(await readCompanyNeeds(db, limits)).toEqual({
      "big-co": { agents: 6 + 2, checks: true }, // the run limit (6) plus 2 background slots caps its 12 agents
      // Infra review: each agent has one run at a time, so 3 unpaused agents are 3, not 3 + the background slots.
      "small-co": { agents: 3, checks: false }, // paused agents don't count; no code project, no checks
      "empty-co": { agents: 0, checks: false },
    });
  });
  it("keeps check memory for a code company that also has a check worker taking both kinds, since its runner still takes checks (BOS-4348)", async () => {
    // 16 Dec 2026: with the "Truenas" worker taking both kinds, Boss Man Co was sent checks: false and its runner was sized at
    // 2 GB + 1 GB an agent = 13 GB, while the dispatcher still gave it three full checks at once. Workers no longer enter the need.
    const id = await company("Worker Co", "worker-co", 2, { repo: true });
    expect(await readCompanyNeeds(db, limits)).toEqual({ "worker-co": { agents: 2, checks: true } });
    expect(await checksRunHere(db, id)).toBe(true);
    expect(await checksRunHere(db)).toBe(true);
    const other = await company("Words Co", "words-co", 1);
    expect(await checksRunHere(db, other)).toBe(false); // no code project, still no checks
  });
  it("skips a slug setting the launcher would refuse, so one bad row doesn't block every company's list (infra review)", async () => {
    await company("Good Co", "good-co", 1);
    await company("Odd Co", "Not A Slug!", 1);
    expect(Object.keys(await readCompanyNeeds(db, limits))).toEqual(["good-co"]);
  });
  it("uses the owner's saved run limits over the defaults", async () => {
    await company("Big Co", "big-co", 12);
    await db.insert(settings).values({ key: "run_limits", value: { instance: 10, company: 9, background: 0 } });
    expect((await readCompanyNeeds(db, limits))["big-co"]).toEqual({ agents: 9, checks: false });
  });
});

describe("runner memory over the machine", () => {
  const over: LauncherBudget = {
    hostBytes: 40 * GB,
    reserveBytes: 6 * GB,
    otherLimitedBytes: 14 * GB,
    others: [{ name: "staging-runner-a", memoryBytes: 4 * GB }],
    unlimited: ["boss-man-db-1", "some-app"],
    budgetBytes: 20 * GB,
    needBytes: 27 * GB,
    runnersBytes: 27 * GB,
    scaled: false,
    over: true,
  };

  it("raises one card for the CEO naming the totals, other limits and unlimited containers, and closes when the limits fit", async () => {
    const raised: Array<Record<string, unknown>> = [];
    let now = T0;
    const watch = runnerBudgetWatch(db, { now: () => now, homeCompany: async () => "co-1", raise: async (i) => raised.push(i as unknown as Record<string, unknown>), isOpen: async () => raised.length > 0 });
    expect(await watch(over)).toBe("raised");
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ kind: "runner_memory_over", from: "ceo", dedupeKey: RUNNER_MEMORY_ALERT_KEY, clearWhen: [{ kind: "runnerMemoryFits" }] });
    const q = String(raised[0]!.question);
    expect(q).toContain("Boss Man's runners 27 GB plus other containers 14 GB, against 34 GB once 6 GB is kept");
    expect(q).toContain("staging-runner-a 4 GB");
    expect(q).toContain("boss-man-db-1, some-app");
    expect(await watch(over)).toBe("open"); // no second card while it is open
    expect(await runnerMemoryFitsReason(db, now)).toBeNull();

    now = new Date(T0.getTime() + 60_000);
    expect(await watch({ ...over, over: false, runnersBytes: 20 * GB })).toBe("fits");
    expect(await runnerMemoryFitsReason(db, now)).toMatch(/^the runners' memory limits fit the machine again \(20 GB for runners/);
    // A reading older than 10 minutes (the launcher stopped answering) doesn't close it.
    expect(await runnerMemoryFitsReason(db, new Date(now.getTime() + 11 * 60_000))).toBeNull();
  });

  it("keeps nothing and raises nothing for an older launcher (no budget)", async () => {
    const raised: unknown[] = [];
    const watch = runnerBudgetWatch(db, { now: () => T0, homeCompany: async () => "co-1", raise: async (i) => raised.push(i), isOpen: async () => false });
    expect(await watch(undefined)).toBe("none");
    expect(await watch(null)).toBe("none");
    expect(raised).toEqual([]);
    expect(await runnerMemoryFitsReason(db, T0)).toBeNull();
  });

  it("is an allowed alert kind that may reach the owner, with its own closer", () => {
    expect(kindCeiling("runner_memory_over", undefined)).toBe("owner");
    expect(clearWhenOf({ clearWhen: [{ kind: "runnerMemoryFits" }] })).toEqual([{ kind: "runnerMemoryFits" }]);
    expect(runnerMemoryOverText(over)).toMatch(/This card closes itself once the limits fit\.$/);
    // Infra review: generic for every owner, no date from one install's outage.
    expect(runnerMemoryOverText(over)).not.toMatch(/December|8 Dec/);
  });

  it("names the staging stack's server and database, and counts its runners idle, when staging takes the host over (BOS-4038)", () => {
    // The shape a current launcher sends (apps/launcher/test/two-installs-settle.test.ts builds this list from a real two-install
    // host): every staging runner is marked `runner: true` and counted at peerIdleBytes, while the server and database are counted
    // at their full limits and named, so the owner sees who holds the memory and what lowering which limit would free.
    const live: LauncherBudget = {
      hostBytes: 16 * GB,
      reserveBytes: 4 * GB,
      otherLimitedBytes: 14 * GB,
      others: [
        { name: "boss-man-staging-server-1", memoryBytes: 3 * GB },
        { name: "boss-man-staging-db-1", memoryBytes: 1 * GB },
        ...["s1", "s2", "s3", "s4", "s5"].map((s) => ({ name: `boss-man-staging-runner-${s}`, memoryBytes: 2 * GB, runner: true })),
      ],
      unlimited: [],
      budgetBytes: 3 * GB,
      peerIdleBytes: GB,
      short: ["a"],
      needBytes: 8 * GB,
      runnersBytes: 3 * GB,
      scaled: true,
      over: true,
    };
    const q = runnerMemoryOverText(live);
    expect(q).toContain("other containers are allowed 4 GB (boss-man-staging-server-1 3 GB, boss-man-staging-db-1 1 GB)");
    expect(q).toContain("each other runner is counted at 1 GB while idle.");
    expect(q).toContain("a is under the 6 GB a runner with an agent should have");
    // Staging's runners are counted at their idle size, not listed at their limit, and lowering them is not the advice.
    expect(q).not.toContain("boss-man-staging-runner-");
    expect(q).toContain("give boss-man-staging-server-1 or boss-man-staging-db-1 a smaller memory limit");
  });

  it("an older launcher (no peerIdleBytes) still gets the names of staging's server, database and runners (BOS-4038)", () => {
    const staging: LauncherBudget = {
      hostBytes: 16 * GB,
      reserveBytes: 2 * GB,
      otherLimitedBytes: 14 * GB,
      others: [
        { name: "boss-man-staging-server-1", memoryBytes: 3 * GB },
        { name: "boss-man-staging-db-1", memoryBytes: 1 * GB },
        ...["s1", "s2", "s3", "s4", "s5"].map((s) => ({ name: `boss-man-staging-runner-${s}`, memoryBytes: 2 * GB })),
      ],
      unlimited: [],
      budgetBytes: 0,
      needBytes: 8 * GB,
      runnersBytes: 1 * GB,
      scaled: true,
      over: true,
    };
    const q = runnerMemoryOverText(staging);
    expect(q).toContain("boss-man-staging-server-1 3 GB");
    expect(q).toContain("boss-man-staging-db-1 1 GB");
    for (const s of ["s1", "s2", "s3", "s4", "s5"]) expect(q).toContain(`boss-man-staging-runner-${s} 2 GB`);
    expect(q).toContain("plus other containers 14 GB, against 14 GB once 2 GB is kept");
  });

  it("counts runners still on their old, larger limits, and this launcher's guards with the other containers (infra review)", () => {
    const q = runnerMemoryOverText({ ...over, runnersBytes: 20 * GB, actualRunnersBytes: 75 * GB, guardBytes: 0.25 * GB });
    expect(q).toContain("Boss Man's runners 75 GB (some runners still have the larger limits they were made with; they get their share at their next restart) plus other containers 14.3 GB");
  });

  // BOS-4106 (infra review): a launcher whose runner limits are ceilings (it sends peerIdleBytes).
  const ceiling: LauncherBudget = {
    ...over,
    others: [
      { name: "boss-man-staging-runner-a", memoryBytes: 4 * GB, runner: true },
      { name: "penpot", memoryBytes: 4.6 * GB },
    ],
    otherLimitedBytes: 8.6 * GB,
    peerIdleBytes: GB,
    short: [],
    runnersBytes: 37 * GB,
  };

  it("the ceiling card still names unlimited containers and runners not yet remade at their new limit", () => {
    const q = runnerMemoryOverText({ ...ceiling, actualRunnersBytes: 60 * GB });
    expect(q).toContain("other containers are allowed 4.6 GB (penpot 4.6 GB), and each other runner is counted at 1 GB while idle.");
    expect(q).toContain("Some runners still have the larger limits they were made with; they get their new limit at their next restart.");
    expect(q).toContain("Running with no memory limit (covered only by the 6 GB kept back): boss-man-db-1, some-app.");
    expect(runnerMemoryOverText(ceiling)).not.toContain("still have the larger limits");
  });

  it("BOS-4429: says whether BOSSMAN_RUNNER_MEMORY is set on the host, never 'if it is set'", () => {
    for (const shape of [over, ceiling]) {
      const set = runnerMemoryOverText({ ...shape, envMemoryCap: 9 * GB });
      expect(set).toContain("BOSSMAN_RUNNER_MEMORY is set to 9 GB in the host's .env: remove it (Boss Man then ");
      expect(set).not.toContain("if it is set");

      const unset = runnerMemoryOverText({ ...shape, envMemoryCap: null });
      expect(unset).not.toContain("BOSSMAN_RUNNER_MEMORY");
      expect(unset).not.toContain("remove");
      expect(unset).not.toContain("if it is set");

      const unknown = runnerMemoryOverText(shape);
      expect(unknown).toContain("Boss Man can't tell whether BOSSMAN_RUNNER_MEMORY is set in the host's .env: the launcher on this host is older than this version and doesn't report it.");
      expect(unknown).not.toContain("if it is set");
    }
  });

  it("the ceiling card's close reason doesn't add up the runners' limits or count the other stack's runners at their limit", async () => {
    const watch = runnerBudgetWatch(db, { now: () => T0, homeCompany: async () => "co-1", raise: async () => undefined, isOpen: async () => false });
    expect(await watch({ ...ceiling, over: false })).toBe("fits");
    const why = await runnerMemoryFitsReason(db, T0);
    expect(why).toBe("the runners' memory limits fit the machine again (on 40 GB with 6 GB kept back and 4.6 GB for other containers, each runner can reach its limit while the other runners are idle at 1 GB each)");
    expect(why).not.toContain("37 GB");
  });

  it("BOS-5070: where Docker can't limit memory, the card gives its own words and raises only when a runner is short", async () => {
    const host = {
      ...ceiling,
      hostBytes: 3.7 * GB,
      reserveBytes: 1.5 * GB,
      runnerCount: 1,
      short: ["fernfield-reports"],
      shortCanLowerAgents: false,
      over: true,
    };
    expect(runnerMemoryOverText(host, false)).toBe(
      "This machine has 3.7 GB of memory, and we recommend at least 8 GB. Its Docker can't limit memory, so agents can use as much as is free. If memory runs out, an agent or Boss Man itself may stop.\n\n" +
        "What to do: add memory to this machine. This card closes itself once there is enough memory.",
    );
    expect(runnerMemoryOverText({ ...host, hostBytes: 8 * GB, runnerCount: 2 }, false)).toBe(
      "This machine has 8 GB of memory, less than your settings need. Its Docker can't limit memory, so agents can use as much as is free. If memory runs out, an agent or Boss Man itself may stop.\n\n" +
        "What to do: move a company to another machine or add memory to this machine. This card closes itself once there is enough memory.",
    );
    const q = runnerMemoryOverText({ ...host, envMemoryCap: 9 * GB, shortCanLowerAgents: true }, false);
    expect(q).not.toContain("BOSSMAN_RUNNER_MEMORY");
    expect(q).not.toContain("smaller memory limit");
    expect(q).not.toContain("Agents at once");

    // A limit that is too big (over true, short empty) raises nothing where limits are ignored, and closes an open card.
    const raised: Array<Record<string, unknown>> = [];
    const watch = runnerBudgetWatch(db, { now: () => T0, homeCompany: async () => "co-1", raise: async (i) => raised.push(i as unknown as Record<string, unknown>), isOpen: async () => false });
    expect(await watch({ ...host, short: [], over: true }, false)).toBe("fits");
    expect(raised).toEqual([]);
    expect(await runnerMemoryFitsReason(db, T0)).not.toBeNull();
    expect(await watch(host, false)).toBe("raised");
    expect(String(raised[0]!.question)).toContain("This machine has 3.7 GB of memory, and we recommend at least 8 GB.");
  });
});
