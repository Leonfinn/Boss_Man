import { describe, expect, it } from "vitest";
import { NO_DEPLOY_PATHS, RUNNER_UPDATE_PATHS } from "../src/go-live.js";

describe("NO_DEPLOY_PATHS (BOS-1609)", () => {
  it("matches tests, docs and CI workflows", () => {
    expect(NO_DEPLOY_PATHS.test("apps/x/test/y.ts")).toBe(true);
    expect(NO_DEPLOY_PATHS.test("apps/x/tests/y.ts")).toBe(true);
    expect(NO_DEPLOY_PATHS.test("apps/x/__tests__/y.ts")).toBe(true);
    expect(NO_DEPLOY_PATHS.test("packages/shared/src/go-live.test.ts")).toBe(true);
    expect(NO_DEPLOY_PATHS.test("docs/a.md")).toBe(true);
    expect(NO_DEPLOY_PATHS.test("README.md")).toBe(true);
    expect(NO_DEPLOY_PATHS.test(".github/workflows/ci.yml")).toBe(true);
    expect(NO_DEPLOY_PATHS.test("apps/web/vitest.config.mts")).toBe(true);
    expect(NO_DEPLOY_PATHS.test("vitest.workspace.ts")).toBe(true);
  });

  it("does not match scripts, configs or a nested markdown file", () => {
    expect(NO_DEPLOY_PATHS.test("scripts/a.sh")).toBe(false);
    expect(NO_DEPLOY_PATHS.test("config.yml")).toBe(false);
    expect(NO_DEPLOY_PATHS.test("apps/web/README.md")).toBe(false);
    expect(NO_DEPLOY_PATHS.test("apps/runner/claude-pack/CLAUDE.md")).toBe(false);
    expect(NO_DEPLOY_PATHS.test("packages/shared/src/go-live.ts")).toBe(false);
  });

  it("does not treat a name that only looks like a test or a doc as one", () => {
    expect(NO_DEPLOY_PATHS.test("apps/server/src/testing.ts")).toBe(false);
    expect(NO_DEPLOY_PATHS.test("apps/server/src/latest/x.ts")).toBe(false);
    expect(NO_DEPLOY_PATHS.test("apps/web/src/docs/page.tsx")).toBe(false);
  });
});

describe("RUNNER_UPDATE_PATHS (BOS-1467)", () => {
  it("matches only the runner update script", () => {
    expect(RUNNER_UPDATE_PATHS.test("scripts/update-runner.sh")).toBe(true);
  });

  it("does not match a lookalike path", () => {
    expect(RUNNER_UPDATE_PATHS.test("scripts/update-runner.test.sh")).toBe(false);
    expect(RUNNER_UPDATE_PATHS.test("scripts/update-runner.sh.bak")).toBe(false);
    expect(RUNNER_UPDATE_PATHS.test("apps/server/scripts/update-runner.sh")).toBe(false);
    expect(RUNNER_UPDATE_PATHS.test("scripts/update-runner.SH")).toBe(false);
  });
});
