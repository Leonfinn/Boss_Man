// BOS-3561 (row 211 of the untested-helpers page): pin the settings keys that remember which company looks
// after this server, and the one sentence the owner reads when their chosen company is gone or paused. A silent
// key change would orphan the saved choice; a wording change would misdescribe where server cards went. Every
// value here is fixed text from the source, no clock, database or network.
import { describe, expect, it } from "vitest";
import {
  SERVER_COMPANY_FALLBACK_KEY,
  SERVER_COMPANY_KEY,
  fallbackWords,
  type ServerCompanyFallback,
} from "../src/services/server-company.js";

const fallback = (over: Partial<ServerCompanyFallback> = {}): ServerCompanyFallback => ({
  chosenId: "chosen-id",
  chosenName: "Holiday Hours",
  why: "removed",
  usedId: "used-id",
  usedName: "Boss Man Co",
  ...over,
});

describe("server-company settings keys", () => {
  it("saves the owner's choice under server_company", () => {
    expect(SERVER_COMPANY_KEY).toBe("server_company");
  });

  it("remembers the last fallback told to the owner under server_company_fallback", () => {
    expect(SERVER_COMPANY_FALLBACK_KEY).toBe("server_company_fallback");
  });

  it("keeps the two keys distinct, so a notice never overwrites the choice", () => {
    expect(SERVER_COMPANY_KEY).not.toBe(SERVER_COMPANY_FALLBACK_KEY);
  });
});

describe("fallbackWords", () => {
  it("says the chosen company no longer exists and names who gets the cards", () => {
    expect(fallbackWords(fallback({ why: "removed" }))).toBe(
      "Holiday Hours no longer exists, so server cards and alerts go to Boss Man Co's CEO. Choose again in Settings → Server and runner → This server.",
    );
  });

  it("says the chosen company is paused", () => {
    expect(fallbackWords(fallback({ why: "paused" }))).toBe(
      "Holiday Hours is paused, so server cards and alerts go to Boss Man Co's CEO. Choose again in Settings → Server and runner → This server.",
    );
  });

  it("falls back to plain words when the chosen company's name is unknown", () => {
    const words = fallbackWords(fallback({ chosenName: null, why: "removed" }));
    expect(words).toContain("The company you chose to look after this server no longer exists");
  });

  it("names the company that actually gets the cards, not the one that was chosen", () => {
    const words = fallbackWords(fallback({ chosenName: "Chosen Co", usedName: "Fallback Co" }));
    expect(words).toContain("go to Fallback Co's CEO");
    expect(words).not.toContain("Chosen Co's CEO");
  });
});
