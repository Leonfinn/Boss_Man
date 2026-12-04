// Row 201 of engineering/untested-pure-helpers-current-list-from-24-nov (BOS-3505): the backup file naming rule
// and the image keep window the swap reads. backup() and pruneAfterSwap() need a daemon; these pin the pure data.
// Test file only: no source change.
import { describe, expect, it } from "vitest";
import { BACKUP_RE, IMAGE_KEEP_HOURS } from "../src/swap.js";

describe("BACKUP_RE (BOS-2925)", () => {
  it("accepts the name the swap makes from a UTC timestamp", () => {
    expect(BACKUP_RE.test("bossman-20261204-031500.sql.gz")).toBe(true);
    expect(BACKUP_RE.test("bossman-20260101-000000.sql.gz")).toBe(true);
    expect(BACKUP_RE.test("bossman-20991231-235959.sql.gz")).toBe(true);
  });

  it("refuses a name outside the backups folder or one the swap would not make", () => {
    expect(BACKUP_RE.test("bossman-2026-12-04-031500.sql.gz")).toBe(false);
    expect(BACKUP_RE.test("bossman-20261204-0315.sql.gz")).toBe(false);
    expect(BACKUP_RE.test("bossman-20261204-031500.sql")).toBe(false);
    expect(BACKUP_RE.test("backup-20261204-031500.sql.gz")).toBe(false);
    expect(BACKUP_RE.test("/backups/bossman-20261204-031500.sql.gz")).toBe(false);
    expect(BACKUP_RE.test("../bossman-20261204-031500.sql.gz")).toBe(false);
    expect(BACKUP_RE.test("bossman-20261204-031500.sql.gz.partial")).toBe(false);
    expect(BACKUP_RE.test("bossman-20261204-031500.SQL.gz")).toBe(false);
    expect(BACKUP_RE.test("")).toBe(false);
  });
});

describe("IMAGE_KEEP_HOURS (BOS-2925)", () => {
  it("keeps untagged images for three days", () => {
    expect(IMAGE_KEEP_HOURS).toBe(72);
    expect(Number.isInteger(IMAGE_KEEP_HOURS)).toBe(true);
    expect(IMAGE_KEEP_HOURS).toBeGreaterThan(0);
  });
});
