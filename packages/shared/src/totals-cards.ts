// BOS-3472: every owner-facing card that shows a total and the parts it is made of, in one register, each with the
// builder the card itself calls and a made-up fixture. One test (packages/shared/test/totals-cards.test.ts) runs every
// entry: the parts plus the leftover are the total, and a part measured somewhere else (another disk, another store) is
// listed apart and never subtracted. A guard (apps/web/test/totals-cards-guard.test.ts, `scripts/check-guards.sh
// totals-cards`) fails when a page shows a total with parts and has no entry here, and a move to review that changes one
// of these cards' files asks for one reading on real data (apps/server/src/services/figures-reading-gate.ts).
//
// Why: four cards in one week (28 Nov counts, 2 Dec money, 3 Dec tokens, 3 Dec disk) worked out a total and its parts
// separately and hid the gap. Each builder below goes through the one `breakdown()`; no card adds its own sum.
import { breakdown, type Breakdown, type BreakdownPart } from "./breakdown.js";
import { diskBreakdown, type DiskBreakdownInput } from "./disk-breakdown.js";
import { stateWords } from "./stage-words.js";

export type TokenKinds = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };

/** The four token kinds as parts of a token total. `total` is the figure the card prints, read as given (not re-added). */
export function tokenKindsBreakdown(t: TokenKinds, opts: { apart?: BreakdownPart[] } = {}): Breakdown {
  return breakdown(
    t.total,
    [
      { key: "cacheRead", label: "cached read", value: t.cacheRead },
      { key: "cacheWrite", label: "cached write", value: t.cacheWrite },
      { key: "output", label: "output", value: t.output },
      { key: "input", label: "input", value: t.input },
    ],
    opts,
  );
}

/**
 * Funding card token figure: the last 7 days' day bars added up, split into the four kinds. Runs no record ties to the
 * account (`notRecorded`) are another store: shown apart by the card, never added to or taken from the total.
 */
export function fundingTokensBreakdown(daily: Array<{ tokens: TokenKinds }>, notRecorded?: { runs: number; tokens: { total: number } } | null): Breakdown {
  const t: TokenKinds = { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const d of daily) {
    t.total += d.tokens.total;
    t.input += d.tokens.input;
    t.output += d.tokens.output;
    t.cacheRead += d.tokens.cacheRead;
    t.cacheWrite += d.tokens.cacheWrite;
  }
  const apart = notRecorded && notRecorded.runs > 0 ? [{ key: "notRecorded", label: "Runs no record ties to this account", value: notRecorded.tokens.total }] : [];
  return tokenKindsBreakdown(t, { apart });
}

type WhoRow = { id?: string | null; name: string; tokens: { total: number }; costMicros: number };
export type WhoUsedItInput = {
  totalTokens: { total: number };
  totalMicros: number;
  agents: WhoRow[];
  agentsOthers?: { tokens: { total: number }; costMicros: number; count: number } | null;
  projects: WhoRow[];
  projectsOthers?: { tokens: { total: number }; costMicros: number; count: number } | null;
  bossCalls?: Array<{ caller: string; label: string; tokens: { total: number }; costMicros: number }>;
};

/**
 * Funding "Who used it": one split (agents or projects) against the source's 7-day total, in the card's own basis (spend
 * when the source has any, else tokens, as the shares are). Boss Man's own calls are a part, as the card lists them.
 * What the split misses (a cost row with no run, spend on a run that started before the window) is the leftover, where
 * main's card left the shares short of 100% with nothing said.
 */
export function whoUsedItBreakdown(w: WhoUsedItInput, by: "agents" | "projects"): Breakdown {
  const bySpend = w.totalMicros > 0;
  const v = (r: { tokens: { total: number }; costMicros: number }) => (bySpend ? r.costMicros : r.tokens.total);
  const rows = by === "agents" ? w.agents : w.projects;
  const others = by === "agents" ? w.agentsOthers : w.projectsOthers;
  const parts: BreakdownPart[] = rows.map((r, i) => ({ key: `${i}:${r.id ?? r.name}`, label: r.name, value: v(r) }));
  if (others) parts.push({ key: "others", label: `Everyone else (${others.count})`, value: v(others) });
  const boss = (w.bossCalls ?? []).reduce((n, r) => n + v(r), 0);
  if (boss) parts.push({ key: "bossCalls", label: "Boss Man itself", value: boss });
  return breakdown(bySpend ? w.totalMicros : w.totalTokens.total, parts);
}

/**
 * Funding "by company": each company's 7-day use of the source against the source's 7-day total. A subscription counts
 * tokens: company rows hold run tokens only, so Boss Man's own calls are their own part. Pay-as-you-go counts money:
 * company rows already hold every cost row (Boss Man's calls too), so nothing is added. With no total known (an older
 * server with no who-used-it figures) the rows are their own total.
 */
export function byCompanyBreakdown(
  rows: Array<{ companyId: string | null; name: string; tokens: { total: number }; costMicros: number }>,
  subscription: boolean,
  who: Pick<WhoUsedItInput, "totalTokens" | "totalMicros" | "bossCalls"> | null | undefined,
): Breakdown {
  const parts: BreakdownPart[] = rows.map((r) => ({ key: r.companyId ?? "deleted", label: r.name, value: subscription ? r.tokens.total : r.costMicros }));
  if (subscription) {
    const boss = (who?.bossCalls ?? []).reduce((n, r) => n + r.tokens.total, 0);
    if (boss) parts.push({ key: "bossCalls", label: "Boss Man itself", value: boss });
  }
  const total = who ? (subscription ? who.totalTokens.total : who.totalMicros) : parts.reduce((n, p) => n + p.value, 0);
  return breakdown(total, parts);
}

export const PLAN_SHARE_LEFTOVER = "Outside Boss Man or not itemised";

/** Funding "by company", a subscription's week (BOS-4674): each company's part of the plan's own reading, in tenths of a point. */
export function planShareBreakdown(w: { total: number; parts: Array<{ companyId: string | null; name: string; share: number }> }): Breakdown {
  return breakdown(w.total, w.parts.map((p) => ({ key: p.companyId ?? "deleted", label: p.name, value: p.share })), { remainderLabel: PLAN_SHARE_LEFTOVER });
}

/** Spend page table: each agent's / feature's / project's spend against the report's total (micros). */
export function spendTableBreakdown(rows: Array<{ key: string; name: string; micros: number }>, totalMicros: number): Breakdown {
  return breakdown(
    totalMicros,
    rows.map((r) => ({ key: r.key, label: r.name, value: r.micros })),
  );
}

/** Dashboard "Subscription tokens this month": the four kinds of the month's plan runs. */
export function dashboardTokensBreakdown(t: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): Breakdown {
  const k = { input: t.input, output: t.output, cacheRead: t.cacheRead ?? 0, cacheWrite: t.cacheWrite ?? 0 };
  return tokenKindsBreakdown({ ...k, total: k.input + k.output + k.cacheRead + k.cacheWrite });
}

/**
 * Board: the filter panel's "Show N tasks" against the lane headings. Each lane is the figure its heading shows; the Done
 * heading shows the server's count of every done task when no filter is on, though only the newest are loaded, so those
 * not loaded are a part of their own: without it main's "Show N" counted the loaded ones only and disagreed with the headings.
 */
export function boardLaneBreakdown(lanes: Array<{ key: string; label: string; count: number }>, doneNotLoaded: number): Breakdown {
  const parts: BreakdownPart[] = lanes.map((l) => ({ key: l.key, label: l.label, value: l.count }));
  if (doneNotLoaded > 0) parts.push({ key: "doneNotLoaded", label: "Done, not loaded", value: doneNotLoaded });
  return breakdown(
    parts.reduce((n, p) => n + p.value, 0),
    parts,
  );
}

export type TotalsCard = {
  key: string;
  /** Where the owner sees it, in their words. */
  card: string;
  /** The files that build or show it: a branch changing one needs a real-data reading at review (BOS-3472 point 5). */
  files: readonly string[];
  /** The builder applied to a made-up fixture: the one test checks it adds up. */
  fixture: () => Breakdown;
  /** The builder applied to a fixture with a part measured somewhere else, and that part's key: it must be apart, not subtracted. */
  elsewhere?: { build: () => Breakdown; key: string };
};

// Made-up fixtures (no real host's figures).
const GB = 1024 ** 3;
const diskFixture = (elsewhereBytes: number): DiskBreakdownInput => ({
  usedBytes: 120 * GB,
  docker: [
    { key: "images", sizeBytes: 30 * GB, weekAgoBytes: null },
    { key: "volumes", sizeBytes: 20 * GB, weekAgoBytes: null },
  ],
  folders: [
    { key: "workspaces", bytes: 40 * GB, inDockerVolume: false },
    { key: "runnerData", bytes: 3 * GB, inDockerVolume: true },
  ],
  elsewhereBytes,
  reservedBytes: 6 * GB,
  backupsBytes: 2 * GB,
  databaseBytes: 5 * GB,
  weekAgoParts: null,
});
const tk = (input: number, output: number, cacheRead: number, cacheWrite: number, total = input + output + cacheRead + cacheWrite): TokenKinds => ({ total, input, output, cacheRead, cacheWrite });
const who: WhoUsedItInput = {
  totalTokens: { total: 9_000 },
  // 150 of 1,000 is a cost row with no run (posted by hand): in the total, in no agent or project.
  totalMicros: 1_000,
  agents: [
    { id: "a1", name: "Ada", tokens: { total: 5_000 }, costMicros: 500 },
    { id: "a2", name: "Bo", tokens: { total: 2_000 }, costMicros: 250 },
  ],
  agentsOthers: { tokens: { total: 1_000 }, costMicros: 50, count: 3 },
  projects: [{ id: "p1", name: "Website", tokens: { total: 8_000 }, costMicros: 800 }],
  projectsOthers: null,
  bossCalls: [{ caller: "judge", label: "Permission judge", tokens: { total: 1_000 }, costMicros: 50 }],
};

export const TOTALS_CARDS: readonly TotalsCard[] = [
  {
    key: "disk",
    card: "Settings → Server and runner → Server health: data disk used",
    files: ["packages/shared/src/disk-breakdown.ts", "apps/server/src/services/disk-breakdown.ts", "apps/server/src/services/data-health.ts", "apps/web/src/pages/settings/System.tsx"],
    fixture: () => diskBreakdown(diskFixture(0)),
    elsewhere: { build: () => diskBreakdown(diskFixture(70 * GB)), key: "otherDisk" },
  },
  {
    key: "funding-tokens",
    card: "Settings → Funding: a source's token figure for the last 7 days",
    files: ["apps/web/src/pages/Funding.tsx", "apps/server/src/services/funding.ts"],
    // The second day's total is a server's that counted a kind the four miss: 200 tokens not itemised.
    fixture: () => fundingTokensBreakdown([{ tokens: tk(10, 20, 900, 70) }, { tokens: tk(5, 15, 400, 80, 700) }]),
    elsewhere: { build: () => fundingTokensBreakdown([{ tokens: tk(10, 20, 900, 70) }], { runs: 2, tokens: { total: 5_000 } }), key: "notRecorded" },
  },
  {
    key: "funding-by-company",
    card: "Settings → Funding: a source's \"Last 7 days, by company\"",
    files: ["apps/web/src/pages/Funding.tsx", "apps/server/src/services/funding.ts"],
    fixture: () =>
      byCompanyBreakdown(
        [
          { companyId: "c1", name: "Fernleaf", tokens: { total: 6_000 }, costMicros: 0 },
          { companyId: "c2", name: "Example Co", tokens: { total: 1_500 }, costMicros: 0 },
        ],
        true,
        who,
      ),
  },
  {
    key: "funding-week-by-company",
    card: "Settings → Funding: a subscription's \"By company\", this week's reading",
    files: ["apps/web/src/pages/Funding.tsx", "apps/server/src/services/plan-share.ts", "packages/shared/src/plan-share.ts"],
    fixture: () => planShareBreakdown({ total: 620, parts: [{ companyId: "c1", name: "Fernleaf", share: 413 }, { companyId: null, name: "Deleted company", share: 87 }] }),
  },
  {
    key: "funding-who-used-it",
    card: "Settings → Funding: a source's \"Who used it, last 7 days\" (top agents, by project)",
    files: ["apps/web/src/pages/Funding.tsx", "apps/server/src/services/funding.ts"],
    fixture: () => whoUsedItBreakdown(who, "agents"),
  },
  {
    key: "spend-page",
    card: "Spend page: the by agent / feature / project table and its Total",
    files: ["apps/web/src/pages/SpendReport.tsx", "apps/server/src/services/spend-report.ts"],
    fixture: () =>
      spendTableBreakdown(
        [
          { key: "a1", name: "Ada", micros: 4_000_000 },
          { key: "a2", name: "Bo", micros: 1_000_000 },
        ],
        5_000_000,
      ),
  },
  {
    key: "dashboard-spend",
    card: "Dashboard: \"Subscription tokens this month\" (or API spend)",
    files: ["apps/web/src/pages/Dashboard.tsx", "apps/server/src/services/dashboard.ts"],
    fixture: () => dashboardTokensBreakdown({ input: 10, output: 300, cacheRead: 90_000, cacheWrite: 4_000 }),
  },
  {
    key: "board-lanes",
    card: "Board: lane headings and the filter panel's \"Show N tasks\"",
    files: ["apps/web/src/pages/Board.tsx", "apps/web/src/components/FilterPanel.tsx", "apps/server/src/services/work.ts"],
    fixture: () =>
      boardLaneBreakdown(
        [
          { key: "ready", label: stateWords("ready"), count: 4 },
          { key: "in_progress", label: stateWords("in_progress"), count: 2 },
          { key: "done", label: stateWords("done"), count: 20 },
        ],
        180,
      ),
  },
];

/** The shared pieces every card goes through: a change to one of them is a change to every figures card. */
export const TOTALS_CARD_SHARED_FILES: readonly string[] = ["packages/shared/src/breakdown.ts", "packages/shared/src/totals-cards.ts", "apps/web/src/components/Breakdown.tsx"];

/**
 * The files whose change asks for a real-data reading at review (point 5): the shared pieces, the builders and the files
 * that are mostly figures. Board.tsx, Dashboard.tsx, System.tsx, dashboard.ts and work.ts are left out on purpose: they
 * hold far more than their card, so a reading there would be asked of nearly every board or settings change and read as
 * noise. A change to one of those cards' arithmetic goes through its builder in totals-cards.ts, which is listed.
 */
export const FIGURES_READING_FILES: readonly string[] = [
  ...TOTALS_CARD_SHARED_FILES,
  "packages/shared/src/disk-breakdown.ts",
  "apps/server/src/services/disk-breakdown.ts",
  "apps/server/src/services/data-health.ts",
  "apps/server/src/services/funding.ts",
  "packages/shared/src/plan-share.ts",
  "apps/server/src/services/plan-share.ts",
  "apps/server/src/services/spend-report.ts",
  "apps/web/src/pages/Funding.tsx",
  "apps/web/src/pages/SpendReport.tsx",
];
