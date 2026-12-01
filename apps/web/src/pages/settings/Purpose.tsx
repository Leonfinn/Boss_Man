// Settings → Company → Purpose and toggles (BOS-3256). The purpose is only a preset: picking one fills the toggle
// list from the spec's B table, and every toggle can then be changed on its own and is kept as the owner left it.
// Changing the purpose shows which toggles will change and changes nothing until it is confirmed.
import { useState } from "react";
import { PURPOSES, PURPOSE_TOGGLES, TOGGLE_INFO, DEFAULT_TOGGLES, presetToggles, purposeLabel, toggleChanges, toggleWords, type Purpose, type PurposeToggle, type PurposeToggles } from "@boss-man/shared";
import { api, type Company } from "../../api";
import { Section, useAction } from "./shared";

const readToggles = (c: Company): PurposeToggles => ({ ...DEFAULT_TOGGLES, ...((c.purpose && c.purposeToggles) || {}) }) as PurposeToggles;
const isBoolToggle = (k: PurposeToggle) => !Array.isArray(DEFAULT_TOGGLES[k]);

/** The change list shown before a purpose is applied: one line per toggle that would change. */
function ChangeList({ changes }: { changes: ReturnType<typeof toggleChanges> }) {
  if (!changes.length) return <p className="muted" style={{ margin: 0 }}>No toggle would change.</p>;
  return (
    <ul className="checklist" aria-label="What picking this purpose changes">
      {changes.map((c) => (
        <li key={c.toggle}>
          {TOGGLE_INFO[c.toggle].label}: {toggleWords(c.from)} → <strong>{toggleWords(c.to)}</strong>
        </li>
      ))}
    </ul>
  );
}

export function PurposeSetting({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const act = useAction();
  const [pending, setPending] = useState<Purpose | null>(null);
  const current = company.purpose ?? null;
  const toggles = readToggles(company);
  const apply = (p: Purpose) =>
    void act.run(async () => {
      await api(`/api/companies/${company.id}`, { method: "PATCH", body: { purpose: p } });
      setPending(null);
      onChanged();
      return `Saved. The purpose is now ${purposeLabel(p)}, and the toggles below are set from it.`;
    });
  const setToggle = (k: PurposeToggle, value: boolean | string[]) =>
    void act.run(async () => {
      await api(`/api/companies/${company.id}`, { method: "PATCH", body: { purposeToggles: { [k]: value } } });
      onChanged();
    });
  return (
    <>
      <Section id="purpose-h" title="Purpose">
        <p className="muted" style={{ fontSize: 14 }}>
          {current ? `Purpose: ${purposeLabel(current)}.` : "Purpose: not set. Every toggle keeps the behaviour this company had before purposes existed."} The purpose is only a preset: it fills the toggles below once, and you can change any of them afterwards.
        </p>
        <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))" }}>
          <legend className="sr-only">Company purpose</legend>
          {PURPOSES.map((p) => (
            <label key={p.id} className="card" style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer", borderColor: current === p.id ? "var(--link)" : undefined }}>
              <input type="radio" name="company-purpose" checked={current === p.id} onChange={() => setPending(p.id)} />
              <span>
                {p.label}
                <br />
                <small className="muted">{p.summary}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {pending && pending !== current && (
          <div className="banner" aria-live="polite" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <strong>
              Pick {purposeLabel(pending)}: this changes these toggles and changes nothing until you confirm.
            </strong>
            <ChangeList changes={toggleChanges(toggles, presetToggles(pending))} />
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn primary" disabled={act.busy} onClick={() => apply(pending)}>
                Use {purposeLabel(pending)}
              </button>
              <button type="button" className="btn" disabled={act.busy} onClick={() => setPending(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {act.view}
      </Section>
      <Section id="purpose-toggles-h" title="Toggles">
        <p className="muted" style={{ fontSize: 14 }}>
          Each toggle can be changed on its own and is kept as you leave it. One set by a purpose can be changed back.
        </p>
        {!current && <p className="muted" style={{ margin: 0 }}>Pick a purpose above to fill these in. Until then every toggle keeps this company's behaviour today.</p>}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {PURPOSE_TOGGLES.filter(isBoolToggle).map((k) => {
            const value = toggles[k] as boolean;
            return (
              <label key={k} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                <input type="checkbox" checked={value} disabled={!current || act.busy} onChange={(e) => setToggle(k, e.target.checked)} />
                <span>
                  {TOGGLE_INFO[k].label}
                  <br />
                  <small className="muted">{TOGGLE_INFO[k].help}</small>
                </span>
              </label>
            );
          })}
          <div className="field" style={{ maxWidth: 480 }}>
            <label htmlFor="purpose-hire-roles">{TOGGLE_INFO.hireRolesFirst.label}</label>
            <input
              id="purpose-hire-roles"
              value={(toggles.hireRolesFirst as string[]).join(", ")}
              disabled={!current || act.busy}
              placeholder="e.g. Developer, QA"
              onChange={(e) => setToggle("hireRolesFirst", e.target.value.split(",").map((s) => s.trim()).filter(Boolean))}
            />
            <small className="muted">{TOGGLE_INFO.hireRolesFirst.help} Separate the titles with commas.</small>
          </div>
        </div>
      </Section>
    </>
  );
}
