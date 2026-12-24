// A company's purpose and its toggles (BOS-3256). The preset table and every word about it live in the shared
// module (packages/shared/src/purpose.ts); this file is the small server side: reading the toggles as they are now,
// applying a change to them, and a plain line for the activity log.
import { eq } from "drizzle-orm";
import { DEFAULT_TOGGLES, PURPOSE_TOGGLES, effectiveToggles, effectiveValues, presetToggles, purposeLabel, toggleWords, type Purpose, type PurposeToggles, type PurposeToggle } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies } from "../db/schema.js";

/** The toggles as the company has them now: a company that never picked a purpose reads today's behaviour for every one. */
export const togglesOf = (t: PurposeToggles | null | undefined): PurposeToggles => ({ ...DEFAULT_TOGGLES, ...(t ?? {}) });

/** Apply the owner's changes to the toggles as they are now, so one toggle changed on its own doesn't reset the rest. */
export function mergeToggles(current: PurposeToggles | null | undefined, patch: Partial<Record<PurposeToggle, boolean | string[]>>): PurposeToggles {
  return { ...togglesOf(current), ...patch } as PurposeToggles;
}

/** What a purpose change the owner confirmed would change, in plain words, for the activity log. */
export function presetChangeLine(purpose: Purpose, before: PurposeToggles | null | undefined, beforePurpose: Purpose | null | undefined, mergeTrainOn: boolean): string {
  // BOS-3941: compare with how the company really behaved (a company with no purpose, the merge train switch), not the stored table.
  const from = effectiveValues(effectiveToggles({ purpose: beforePurpose ?? null, stored: before, mergeTrainOn }));
  const to = presetToggles(purpose);
  const changed = PURPOSE_TOGGLES.filter((k) => k !== "mergeTrain" && JSON.stringify(from[k]) !== JSON.stringify(to[k]));
  if (!changed.length) return `Owner picked the purpose ${purposeLabel(purpose)}; no toggle changed`;
  return `Owner picked the purpose ${purposeLabel(purpose)}; toggles changed: ${changed.map((k) => `${k} ${toggleWords(from[k])} → ${toggleWords(to[k])}`).join(", ")}`;
}

/**
 * BOS-3864: what picking a purpose writes, and the activity line to record when it changed the company's purpose.
 * Shared by creating a company with a purpose and picking one later, so both store the preset with the real
 * server-wide merge-train switch (BOS-3941) and leave the same settings record.
 */
export function purposeWrite(purpose: Purpose, mergeTrainOn: boolean, before: { purpose: Purpose | null | undefined; purposeToggles: PurposeToggles | null | undefined } | null) {
  const purposeToggles = { ...presetToggles(purpose), mergeTrain: mergeTrainOn };
  const change = before?.purpose === purpose ? null : { summary: presetChangeLine(purpose, before?.purposeToggles, before?.purpose, mergeTrainOn), detail: { purpose } };
  return { purposeToggles, change };
}

/** One toggle as a company has it now (BOS-3261). A company with no purpose reads false: its three review behaviours stay as they were before purposes existed. */
export async function purposeToggleOn(db: Db, companyId: string, toggle: "documentsCloseWithoutRepo" | "usabilityGateNoCode"): Promise<boolean> {
  const c = await readPurpose(db, companyId);
  return !!c?.purpose && !!togglesOf(c.toggles)[toggle];
}

/** A company's stored purpose and toggles, for a route that has to know what a change would do. */
export async function readPurpose(db: Db, companyId: string) {
  const [c] = await db.select({ purpose: companies.purpose, toggles: companies.purposeToggles }).from(companies).where(eq(companies.id, companyId));
  return c ?? null;
}
