// BOS-3499 (row 191): PRIVATE_DETAIL_KINDS is the fixed set of kinds the owner can mark a real private
// detail as (BOS-979). It is plain data, while parsePrivateDetails (beside it) reads "kind: value" lines
// using exactly this vocabulary. The service that stores the list needs the database and a master key and
// is not under test here.
import { describe, expect, it } from "vitest";
import {
  MAX_ENTRIES,
  MAX_ENTRY_LENGTH,
  PRIVATE_DETAIL_KINDS,
  parsePrivateDetails,
  type PrivateDetailKind,
} from "../src/services/private-details.js";

describe("PRIVATE_DETAIL_KINDS", () => {
  it("names the five private-detail kinds in order (row 191)", () => {
    const kinds: readonly PrivateDetailKind[] = PRIVATE_DETAIL_KINDS;
    expect(kinds).toEqual(["ip", "host", "path", "email", "other"]);
  });

  it("has no repeats and every name is a non-empty lowercase word", () => {
    expect(new Set(PRIVATE_DETAIL_KINDS).size).toBe(PRIVATE_DETAIL_KINDS.length);
    for (const kind of PRIVATE_DETAIL_KINDS) {
      expect(kind).toBe(kind.trim().toLowerCase());
      expect(kind).not.toBe("");
    }
  });

  it("is exactly the kind labels parsePrivateDetails accepts", () => {
    const sample: Record<PrivateDetailKind, string> = {
      ip: "10.0.0.1",
      host: "example.com",
      path: "/srv/data",
      email: "owner@example.com",
      other: "a private note",
    };
    for (const kind of PRIVATE_DETAIL_KINDS) {
      const [entry] = parsePrivateDetails(`${kind}: ${sample[kind]}`);
      expect(entry).toEqual({ kind, value: sample[kind] });
    }
    // A label outside the list is read as a plain value and guessed, not taken as a kind.
    const [unknown] = parsePrivateDetails("network: 10.0.0.0/8");
    expect(unknown?.kind).toBe("other");
  });
});

describe("private-detail limits", () => {
  it("keeps whole positive bounds used by parsePrivateDetails", () => {
    expect(MAX_ENTRIES).toBe(200);
    expect(MAX_ENTRY_LENGTH).toBe(200);
    expect(Number.isInteger(MAX_ENTRIES)).toBe(true);
    expect(Number.isInteger(MAX_ENTRY_LENGTH)).toBe(true);
    expect(MAX_ENTRIES).toBeGreaterThan(0);
    expect(MAX_ENTRY_LENGTH).toBeGreaterThan(0);
  });
});
