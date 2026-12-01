// BOS-3188: the three fixed patterns that decide what a failing host check is, pinned directly.
// isFailingCheck (tested in host-facts.test.ts) trims the value and slices the key's last segment before
// asking these; here we pin the patterns themselves so a loosened anchor or flag is caught.
import { describe, expect, it } from "vitest";
import { CHECK_OK, CHECK_OK_VALUE, CHECK_TROUBLE } from "../src/index.js";

const matches = (re: RegExp, value: string) => re.test(value);

describe("CHECK_TROUBLE", () => {
  it("matches exactly the five trouble-count keys", () => {
    for (const key of ["unhealthy", "notRunning", "stale", "ageSeconds", "lastExitCode"]) {
      expect(matches(CHECK_TROUBLE, key)).toBe(true);
    }
  });
  it("matches the whole key only, not the last segment of a dotted key", () => {
    // isFailingCheck passes the last segment; the pattern itself is anchored, so the full key must not match.
    expect(matches(CHECK_TROUBLE, "check.container_status.notRunning")).toBe(false);
    expect(matches(CHECK_TROUBLE, "check.stale")).toBe(false);
  });
  it("rejects near misses and keys that merely contain a trouble word", () => {
    for (const key of ["notRunningCount", "staleCheck", "ageSecondsAgo", "unhealthy ", " notRunning", "notrunning", ""]) {
      expect(matches(CHECK_TROUBLE, key)).toBe(false);
    }
  });
  it("rejects a non-check key that uses a trouble word", () => {
    expect(matches(CHECK_TROUBLE, "deployer.notRunning")).toBe(false);
  });
});

describe("CHECK_OK", () => {
  it("matches a whole probe or health key and a dotted key ending in .probe or .health", () => {
    for (const key of ["probe", "health", "check.repo.probe", "check.server.health", "a.b.c.probe"]) {
      expect(matches(CHECK_OK, key)).toBe(true);
    }
  });
  it("rejects keys where the word is not the final whole segment", () => {
    for (const key of ["check.repo.probeX", "check.probe.x", "check.repo.healthCheck", "xprobe", "check.repo.unhealthy", "check.repo.probes"]) {
      expect(matches(CHECK_OK, key)).toBe(false);
    }
  });
  it("needs a start or a dot before the word, not just any character", () => {
    expect(matches(CHECK_OK, "myprobe")).toBe(false);
    expect(matches(CHECK_OK, "xhealth")).toBe(false);
    expect(matches(CHECK_OK, "check.repo.health")).toBe(true);
  });
  it("rejects a non-check key that is a near miss", () => {
    expect(matches(CHECK_OK, "check.repo.probe-count")).toBe(false);
  });
});

describe("CHECK_OK_VALUE", () => {
  it("accepts the four fine values in any case", () => {
    for (const value of ["ok", "OK", "Ok", "pass", "PASS", "passed", "Passed", "healthy", "Healthy", "HEALTHY"]) {
      expect(matches(CHECK_OK_VALUE, value)).toBe(true);
    }
  });
  it("rejects anything else, including near misses and untrimmed values", () => {
    for (const value of ["fail", "failed", "0", "okay", "ok!", " ok", "ok ", "healthy!", ""]) {
      expect(matches(CHECK_OK_VALUE, value)).toBe(false);
    }
  });
});
