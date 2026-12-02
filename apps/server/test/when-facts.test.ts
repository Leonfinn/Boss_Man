// BOS-3300 (row 146 of the untested-helpers page): pin WHEN_FACTS, the facts a `[when <fact>]` step may name, and the
// wording that tells the owner what each one means. A silent change to a key would stop matching steps Boss Man already
// settled; a change to the wording would rewrite what the author reads in the R20 refusal and in the CEO's card. Every
// value here is fixed text from the source, no clock, database or network.
import { describe, expect, it } from "vitest";
import { WHEN_FACTS, WHEN_FACT_KEYS, WHEN_MARKER, whenKey } from "../src/services/owner-setup-when.js";

describe("WHEN_FACTS", () => {
  it("knows exactly one fact: the network guard allow line", () => {
    expect(Object.keys(WHEN_FACTS)).toEqual(["network guard allow line can go"]);
  });

  it("keeps the fact key exactly as a marker writes it", () => {
    expect(WHEN_FACTS["network guard allow line can go"]).toBe(
      "every address on the owner's network-guard allow line in .env is already allowed by Boss Man itself (server_status netguardAllow lineCanGo)",
    );
  });

  it("wording names the record it comes from, so the author knows why Boss Man can settle it", () => {
    const wording = WHEN_FACTS["network guard allow line can go"];
    expect(wording).toContain("server_status netguardAllow lineCanGo");
    expect(wording).toContain("already allowed by Boss Man itself");
  });
});

describe("WHEN_FACT_KEYS", () => {
  it("lists the known facts in the same order as WHEN_FACTS", () => {
    expect(WHEN_FACT_KEYS).toEqual(Object.keys(WHEN_FACTS));
  });

  it("already out in the one form a marker is compared as, so any case or spacing matches it", () => {
    for (const key of WHEN_FACT_KEYS) expect(whenKey(key)).toBe(key);
  });

  it("every key fits the marker's own pattern, so a step can name it", () => {
    for (const key of WHEN_FACT_KEYS) {
      const m = WHEN_MARKER.exec(`[when ${key}] Press Save.`);
      expect(m?.[1]).toBe(key);
    }
  });
});
