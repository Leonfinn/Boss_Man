// BOS-3275: the two key builders in spend-reconcile.ts. reconcileKey is the alert's dedupe key (one alert per company and month);
// reconcileMarkKey is the `settings` row that remembers the day a company's alerts were raised, so a restart does not raise them again.
// A change to either string would silently re-raise or merge alerts, so the exact shapes are pinned here (made-up ids).
import { describe, expect, it } from "vitest";
import { reconcileKey, reconcileMarkKey } from "../src/services/spend-reconcile.js";

describe("reconcileKey", () => {
  it("joins a fixed prefix, the company id and the month with colons", () => {
    expect(reconcileKey("co-aaa", "2026-11")).toBe("spend-reconcile:co-aaa:2026-11");
  });

  it("is the same for the same company and month", () => {
    expect(reconcileKey("co-aaa", "2026-11")).toBe(reconcileKey("co-aaa", "2026-11"));
  });

  it("differs by month for one company, so each month has its own alert", () => {
    expect(reconcileKey("co-aaa", "2026-10")).not.toBe(reconcileKey("co-aaa", "2026-11"));
  });

  it("differs by company for one month, so companies never share an alert", () => {
    expect(reconcileKey("co-aaa", "2026-11")).not.toBe(reconcileKey("co-bbb", "2026-11"));
  });

  it("does not trim or rewrite its inputs", () => {
    expect(reconcileKey(" co-aaa ", "2026-11 ")).toBe("spend-reconcile: co-aaa :2026-11 ");
  });

  it("with an empty company id still carries the prefix and the month", () => {
    expect(reconcileKey("", "2026-11")).toBe("spend-reconcile::2026-11");
  });
});

describe("reconcileMarkKey", () => {
  it("is the settings key with an underscore prefix and the company id", () => {
    expect(reconcileMarkKey("co-aaa")).toBe("spend_reconcile_raised:co-aaa");
  });

  it("differs by company, so each company has its own row", () => {
    expect(reconcileMarkKey("co-aaa")).not.toBe(reconcileMarkKey("co-bbb"));
  });

  it("never equals an alert dedupe key (underscores against hyphen in the prefix)", () => {
    expect(reconcileMarkKey("co-aaa")).not.toBe(reconcileKey("co-aaa", "2026-11"));
    expect(reconcileMarkKey("co-aaa").startsWith("spend-reconcile")).toBe(false);
  });
});
