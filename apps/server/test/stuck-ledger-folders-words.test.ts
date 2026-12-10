import { describe, expect, it } from "vitest";
import { FOLDER_CEILINGS, OVER_CEILING_HOURS } from "@boss-man/shared";
import { folderLabel } from "../src/services/disk-breakdown.js";
import { folderFaultWords } from "../src/services/stuck-ledger-folders.js";

const GB = 1024 ** 3;
const keys = Object.keys(FOLDER_CEILINGS) as (keyof typeof FOLDER_CEILINGS)[];
const withCleanUp = keys.find((k) => FOLDER_CEILINGS[k].cleanUp);
const withoutCleanUp = keys.find((k) => !FOLDER_CEILINGS[k].cleanUp);

const over = (key: string) => ({ key, mode: "over" as const, bytes: 20.26 * GB, ceiling: 17 * GB, since: "2026-12-08T03:45:12.000Z", hours: 30 });
const growing = (key: string) => ({ key, mode: "growing" as const, bytes: 12.04 * GB, days: 7, growthBytes: 2.5 * GB });

describe("folderFaultWords", () => {
  it("has a folder with a clean-up and one without in the table to test with", () => {
    expect(withCleanUp).toBeDefined();
    expect(withoutCleanUp).toBeDefined();
  });

  it("over: size and ceiling in GB to one decimal, the since time in UTC, the hours, and that it closes by itself", () => {
    const key = withCleanUp!;
    const words = folderFaultWords(over(key));
    expect(words).toContain(`The "${folderLabel(key)}" folder`);
    expect(words).toContain("is 20.3 GB, over its ceiling of 17.0 GB");
    expect(words).toContain("since 2026-12-08 03:45 UTC (30 hours;");
    expect(words).toContain(`the fault waits ${OVER_CEILING_HOURS})`);
    expect(words).toContain("closes by itself when the folder is back under its ceiling");
    expect(words).not.toContain("has no ceiling");
  });

  it("growing: days, growth, the size now and that it has no ceiling", () => {
    const key = withCleanUp!;
    const words = folderFaultWords(growing(key));
    expect(words).toContain(`The "${folderLabel(key)}" folder`);
    expect(words).toContain("grown on each of the last 7 days in a row, by 2.5 GB in all (now 12.0 GB)");
    expect(words).toContain("has no ceiling");
    expect(words).toContain("closes by itself once the folder stops growing");
    expect(words).not.toContain("over its ceiling of");
  });

  for (const mode of ["over", "growing"] as const) {
    const flag = (k: string) => (mode === "over" ? over(k) : growing(k));
    it(`${mode}: a folder with a clean-up names it`, () => {
      const key = withCleanUp!;
      const words = folderFaultWords(flag(key));
      expect(words).toContain(` Its clean-up: ${FOLDER_CEILINGS[key].cleanUp}.`);
      expect(words).not.toContain("Nothing cleans this folder up yet.");
    });
    it(`${mode}: a folder without a clean-up says nothing cleans it`, () => {
      const key = withoutCleanUp!;
      const words = folderFaultWords(flag(key));
      expect(words).toContain(" Nothing cleans this folder up yet.");
      expect(words).not.toContain("Its clean-up:");
    });
    it(`${mode}: a key not in the table still reads as words with no clean-up`, () => {
      const words = folderFaultWords(flag("not-a-known-folder"));
      expect(words).toContain("Nothing cleans this folder up yet.");
    });
  }
});
