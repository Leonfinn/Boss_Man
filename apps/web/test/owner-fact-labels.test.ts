import { describe, expect, it } from "vitest";
import { OWNER_FACT_LABELS } from "../src/host-facts-display";

const OWNER_FACT_KEYS = ["network.publicAddress", "repo.deployKeyAdded"] as const;

describe("OWNER_FACT_LABELS (row 129)", () => {
  it("has exactly the two facts only the owner gives", () => {
    expect(Object.keys(OWNER_FACT_LABELS).sort()).toEqual([...OWNER_FACT_KEYS].sort());
  });

  it("labels each fact in plain words, not the raw dotted key", () => {
    for (const key of OWNER_FACT_KEYS) {
      const label = OWNER_FACT_LABELS[key]!;
      expect(label, key).toBeTruthy();
      expect(label.trim(), key).not.toBe("");
      expect(label, key).not.toBe(key);
      expect(label, key).not.toMatch(/\./);
      expect(label, key).not.toMatch(/_/);
      expect(label, key).toMatch(/^[A-Z]/);
    }
  });

  it("gives each fact its own label", () => {
    expect(OWNER_FACT_LABELS["network.publicAddress"]).not.toBe(OWNER_FACT_LABELS["repo.deployKeyAdded"]);
  });
});
