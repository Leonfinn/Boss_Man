// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BiggestScratch, ServerHealth } from "../src/pages/settings/System";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-2380: Settings → System → Server health shows the disk, the database and its growth, the limit counts and slow queries.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const GB = 1024 ** 3;
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const text = (id: string) => screen.getByTestId(id).textContent ?? "";

describe("Server health", () => {
  it("shows the figures, a warning and a slow query with values removed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          disk: { freeBytes: 8 * GB, totalBytes: 100 * GB, freePercent: 8 },
          database: { bytes: 3 * GB, dayAgoBytes: 2.9 * GB, weekAgoBytes: 1.5 * GB, growthPercent7d: 100 },
          limits: { statementTimeouts: 2, poolFull: 1 },
          slowQueries: [{ seconds: 75, query: "select * from tickets where id = ?" }],
          warnings: ["The server's data disk is running low: 8.0 GB free of 100.0 GB (8%)."],
        }),
      ),
    );
    render(<ServerHealth />);
    await screen.findByTestId("health-disk");
    expect(text("health-disk")).toContain("8.0 GB free of 100.0 GB (8% free)");
    expect(text("health-db")).toContain("3.0 GB. 1 day ago 2.9 GB, 7 days ago 1.5 GB (growth: +100% in 7 days)");
    expect(text("health-limits")).toContain("2 queries cut off");
    expect(text("health-limits")).toContain("1 times the connection pool was full");
    expect(text("health-slow")).toContain("75 s: select * from tickets where id = ?");
    expect(screen.getByRole("alert").textContent).toContain("running low");
  });

  it("lists the daily history with the change, marks a jump over 10%, and counts days so far", async () => {
    const MB = 1024 ** 2;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          disk: null,
          database: { bytes: 1000 * MB, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
          history: [
            { day: "2026-11-21", bytes: 500 * MB },
            { day: "2026-11-22", bytes: 620 * MB },
            { day: "2026-11-23", bytes: 640 * MB },
          ],
          limits: { statementTimeouts: 0, poolFull: 0 },
          slowQueries: [],
          warnings: [],
        }),
      ),
    );
    render(<ServerHealth />);
    const fold = await screen.findByTestId("health-db-history");
    expect(fold.querySelectorAll("tr")).toHaveLength(3);
    expect(fold.textContent).toContain("3 days recorded so far");
    expect(fold.textContent).toContain("+120 MB (grew over 10%)");
    expect(fold.textContent).toContain("+20 MB");
    expect(screen.getAllByTestId("health-db-jump")).toHaveLength(1);
  });

  it("lists the daily disk line with the 7-day rate and days to full (BOS-2918)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          disk: { freeBytes: 100 * GB, totalBytes: 1000 * GB, freePercent: 10 },
          database: { bytes: 1000, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
          diskHistory: [
            { day: "2026-11-22", usedBytes: 880 * GB, totalBytes: 1000 * GB },
            { day: "2026-11-23", usedBytes: 890 * GB, totalBytes: 1000 * GB },
          ],
          diskTrend: { perDayBytes: 5 * GB, growthPercent7d: 3.5, daysToFull: 20 },
          limits: { statementTimeouts: 0, poolFull: 0 },
          slowQueries: [],
          warnings: [],
        }),
      ),
    );
    render(<ServerHealth />);
    const fold = await screen.findByTestId("health-disk-history");
    expect(fold.querySelectorAll("tr")).toHaveLength(2);
    expect(fold.textContent).toContain("890.0 GB of 1000.0 GB");
    expect(fold.textContent).toContain("+10.0 GB");
    expect(text("health-disk-trend")).toContain("full in about 20 days");
  });

  it("names tickets whose kept scratch is over the ceiling, and says nothing when none is (BOS-4051)", () => {
    const { rerender } = render(<BiggestScratch scratch={[{ ticketId: "a", title: "OpenCode soak", bytes: 23 * GB }, { ticketId: "b", title: "Long proof run", bytes: 7 * GB }]} />);
    const line = screen.getByTestId("health-scratch").textContent ?? "";
    expect(line).toContain("over the 5.0 GB size limit");
    expect(line).toContain("OpenCode soak (23.0 GB)");
    expect(line).toContain("Long proof run (7.0 GB)");
    expect(line).toContain("Nothing is deleted for being too big, but a folder left untouched for a week is still removed");
    rerender(<BiggestScratch scratch={[]} />);
    expect(screen.queryByTestId("health-scratch")).toBeNull();
    rerender(<BiggestScratch scratch={undefined} />);
    expect(screen.queryByTestId("health-scratch")).toBeNull();
  });

  it("says so when there is no history or no disk reading", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ disk: null, database: { bytes: 1024 ** 2 * 40, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null }, limits: { statementTimeouts: 0, poolFull: 0 }, slowQueries: [], warnings: [] })),
    );
    render(<ServerHealth />);
    await screen.findByTestId("health-disk");
    expect(text("health-disk")).toContain("not available");
    expect(text("health-db")).toContain("1 day ago not available");
    expect(text("health-db")).toContain("growth: not enough history yet");
    expect(text("health-slow")).toContain("No query is running over 60 seconds.");
    expect(screen.queryByTestId("health-github-rate-limit")).toBeNull();
  });

  it("shows when Boss Man is waiting on a GitHub rate-limit refusal and until when (BOS-4319)", async () => {
    stubFetchByUrl({
      "/api/data-health": {
        disk: null,
        database: { bytes: 1024 ** 2 * 40, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
        limits: { statementTimeouts: 0, poolFull: 0 },
        slowQueries: [],
        githubRateLimits: [{ repo: "example/app", until: "2026-12-17T10:05:00.000Z", tokenName: "GIT_CI_TOKEN", status: 429 }],
        warnings: [],
      },
    });
    render(<ServerHealth />);
    await screen.findByTestId("health-github-rate-limit");
    const line = text("health-github-rate-limit");
    expect(line).toContain("Waiting on GitHub");
    expect(line).toContain("example/app");
    expect(line).toContain("2026-12-17 10:05 UTC");
  });

  it("shows the last 24 hours' GitHub writes per kind and token, plus queued budget waits (BOS-4241)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          disk: null,
          database: { bytes: 1024 ** 2 * 40, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
          limits: { statementTimeouts: 0, poolFull: 0 },
          githubWrites: {
            windowHours: 24,
            defaultCap: 40,
            total: 46,
            queued: 2,
            nextSlotAt: "2025-01-15T14:30:00.000Z",
            byToken: [
              {
                token: "GIT_CI_TOKEN",
                total: 42,
                lastHour: 40,
                cap: 40,
                queued: 2,
                nextSlotAt: "2025-01-15T14:30:00.000Z",
                counts: { push: 20, branch_delete: 15, rerun: 5, cancel: 2 },
              },
              {
                token: "GIT_TOKEN",
                total: 4,
                lastHour: 1,
                cap: 40,
                queued: 0,
                nextSlotAt: null,
                counts: { push: 0, branch_delete: 3, rerun: 1, cancel: 0 },
              },
            ],
          },
          slowQueries: [],
          warnings: [],
        }),
      ),
    );
    render(<ServerHealth />);
    await screen.findByTestId("health-github-writes");
    expect(text("health-github-writes")).toContain("46 in all");
    expect(text("health-github-writes-queued")).toContain("2 waiting for GitHub budget, next slot at 14:30 UTC");
    expect(text("health-github-writes-GIT_CI_TOKEN")).toContain("GIT_CI_TOKEN");
    expect(text("health-github-writes-GIT_CI_TOKEN")).toContain("42 in 24 h (40/40 this hour)");
    expect(text("health-github-writes-GIT_CI_TOKEN")).toContain("Pushes: 20 · Deletes: 15 · Re-runs: 5 · Cancels: 2");
    expect(text("health-github-writes-GIT_TOKEN")).toContain("GIT_TOKEN");
    expect(text("health-github-writes-GIT_TOKEN")).toContain("Pushes: 0 · Deletes: 3 · Re-runs: 1 · Cancels: 0");
  });

  it("shows memory by part with the total, and names a container whose log has no size limit (BOS-4108)", async () => {
    const MB = 1024 ** 2;
    stubFetchByUrl({
      "/api/data-health": {
        disk: null,
        database: { bytes: 1000 * MB, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
        limits: { statementTimeouts: 0, poolFull: 0 },
        slowQueries: [],
        warnings: [],
        memory: {
          totalBytes: 5 * 1024 ** 3,
          parts: [
            { key: "server", label: "Server", kind: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * 1024 ** 3 },
            { key: "db", label: "Database", kind: "database", memoryBytes: 300 * MB, memoryLimitBytes: 1024 ** 3 },
            { key: "runner:bm-runner-main", label: "Runner bm-runner-main", kind: "runner", memoryBytes: 3 * 1024 ** 3, memoryLimitBytes: 6 * 1024 ** 3 },
            { key: "runner:bm-runner-app", label: "Runner bm-runner-app", kind: "runner", memoryBytes: 500 * MB, memoryLimitBytes: 2 * 1024 ** 3 },
            { key: "other", label: "Other containers", kind: "other", memoryBytes: 300 * MB, memoryLimitBytes: null },
          ],
          noLogLimit: ["bm-runner-main"],
        },
      },
    });
    render(<ServerHealth />);
    const line = await screen.findByTestId("health-memory");
    expect(line.textContent).toContain("Runner bm-runner-main 3.00 GB of 6.00 GB allowed");
    expect(line.textContent).toContain("Runner bm-runner-app 500 MB of 2.00 GB allowed");
    expect(line.textContent).toContain("Other containers 300 MB");
    expect(line.textContent).toContain("Server 900 MB of 2.00 GB allowed");
    expect(line.textContent).toContain("5.00 GB in all");
    expect(text("health-log-no-limit")).toContain("bm-runner-main");
  });

  it("says when memory was not read for a container and the total is partial (BOS-4108)", async () => {
    const MB = 1024 ** 2;
    stubFetchByUrl({
      "/api/data-health": {
        disk: null,
        database: { bytes: 1000 * MB, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
        limits: { statementTimeouts: 0, poolFull: 0 },
        slowQueries: [],
        warnings: [],
        memory: {
          totalBytes: 900 * MB,
          parts: [{ key: "server", label: "Server", kind: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * 1024 ** 3 }],
          noLogLimit: [],
          missingMemory: ["bm-db-1"],
        },
      },
    });
    render(<ServerHealth />);
    const line = await screen.findByTestId("health-memory");
    expect(line.textContent).toContain("900 MB in all, partial");
    expect(line.textContent).not.toContain("Database 0");
    expect(text("health-memory-partial")).toContain("Memory was not read for bm-db-1, so the total leaves them out");
  });

  it("shows no total when no container's memory could be read (BOS-4108)", async () => {
    stubFetchByUrl({
      "/api/data-health": {
        disk: null,
        database: { bytes: 1000, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
        limits: { statementTimeouts: 0, poolFull: 0 },
        slowQueries: [],
        warnings: [],
        memory: { totalBytes: null, parts: [], noLogLimit: [], missingMemory: ["bm-db-1"] },
      },
    });
    render(<ServerHealth />);
    const line = await screen.findByTestId("health-memory");
    expect(line.textContent).toContain("not read for bm-db-1");
    expect(line.textContent).not.toContain("0 GB");
  });

  it("says memory is not measured on an image install, and when the host report has no readings yet (BOS-4108)", async () => {
    for (const [missing, reason] of [["image-install", "image installs do not report it yet"], ["host-report", "host report has not included it yet"]] as const) {
      stubFetchByUrl({
        "/api/data-health": { disk: null, database: { bytes: 1000, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null }, limits: { statementTimeouts: 0, poolFull: 0 }, slowQueries: [], warnings: [], memory: null, memoryMissing: missing },
      });
      render(<ServerHealth />);
      const line = await screen.findByTestId("health-memory-not-measured");
      expect(line.textContent).toContain("not measured on this install");
      expect(line.textContent).toContain(reason);
      expect(screen.queryByTestId("health-memory")).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });
});
