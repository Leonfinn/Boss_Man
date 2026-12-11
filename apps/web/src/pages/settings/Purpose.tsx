// Settings → Company → Purpose and toggles (BOS-3256). The purpose is only a preset: picking one fills the toggle
// list from the spec's B table, and every toggle can then be changed on its own and is kept as the owner left it.
// Changing the purpose shows which toggles will change and changes nothing until it is confirmed.
import { useState } from "react";
import { PURPOSES, PURPOSE_TOGGLES, TOGGLE_INFO, DEFAULT_TOGGLES, effectiveToggles, presetToggles, purposeChangesFrom, purposeLabel, toggleWords, ownerTerm, type Purpose, type PurposeToggle, type ToggleState } from "@boss-man/shared";
import { api, type Company } from "../../api";
import { Section, useAction } from "./shared";

// BOS-3941: every box shows what Boss Man really does for this company (see effectiveToggles), not a fixed table.
const statesOf = (c: Company): Record<PurposeToggle, ToggleState> => effectiveToggles({ purpose: c.purpose ?? null, stored: c.purposeToggles as never, mergeTrainOn: c.mergeTrainOn });
const isBoolToggle = (k: PurposeToggle) => !Array.isArray(DEFAULT_TOGGLES[k]);

/** The change list shown before a purpose is applied: one line per toggle that would change, from how the company behaves now. */
function ChangeList({ changes, kept }: ReturnType<typeof purposeChangesFrom>) {
  return (
    <>
      {changes.length ? (
        <ul className="checklist" aria-label="What picking this purpose changes">
          {changes.map((c) => (
            <li key={c.toggle}>
              {TOGGLE_INFO[c.toggle].label}: {toggleWords(c.from)} → <strong>{toggleWords(c.to)}</strong>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted" style={{ margin: 0 }}>No toggle would change.</p>
      )}
      {kept.map((k) => (
        <p key={k.toggle} className="muted" style={{ margin: 0, fontSize: 14 }}>
          {TOGGLE_INFO[k.toggle].label} stays {toggleWords(k.value)}. {k.where}
        </p>
      ))}
    </>
  );
}

/** The roles as one comma-separated line; an empty, blank or trailing comma is dropped when the field is saved. */
const rolesLine = (v: string[]) => v.join(", ");
const rolesFromLine = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

export function PurposeSetting({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const act = useAction();
  const [pending, setPending] = useState<Purpose | null>(null);
  const current = company.purpose ?? null;
  const states = statesOf(company);
  // The roles field is kept as typed and saved when it loses focus, so a comma typed mid-word isn't eaten.
  const [roles, setRoles] = useState<string | null>(null);
  const savedRoles = rolesLine(states.hireRolesFirst.value as string[]);
  const rolesText = roles ?? savedRoles;
  const saveRoles = () => setToggle("hireRolesFirst", rolesFromLine(rolesText));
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
          {current ? `Purpose: ${purposeLabel(current)}.` : "Purpose: not set. Every toggle keeps the behaviour this company had before purposes existed."}{" "}
          {ownerTerm("purpose")?.meaning}
        </p>
        <p className="muted" style={{ fontSize: 14 }}>
          {ownerTerm("preset")?.meaning}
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
            <ChangeList {...purposeChangesFrom(states, presetToggles(pending))} />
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
          {ownerTerm("toggle")?.meaning}
        </p>
        {!current && <p className="muted" style={{ margin: 0 }}>Purpose is not set, so each box shows what Boss Man does for this company now, and says where that comes from. Pick a purpose above to change them.</p>}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {PURPOSE_TOGGLES.filter(isBoolToggle).map((k) => {
            const s = states[k];
            return (
              <label key={k} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                <input type="checkbox" checked={s.value as boolean} disabled={!s.editable || act.busy} onChange={(e) => setToggle(k, e.target.checked)} />
                <span>
                  {TOGGLE_INFO[k].label}
                  <br />
                  <small className="muted">{TOGGLE_INFO[k].help}</small>
                  <br />
                  <small className="muted" data-testid={`toggle-source-${k}`}>{s.where}</small>
                </span>
              </label>
            );
          })}
          <div className="field" style={{ maxWidth: 480 }}>
            <label htmlFor="purpose-hire-roles">{TOGGLE_INFO.hireRolesFirst.label}</label>
            <input
              id="purpose-hire-roles"
              value={rolesText}
              disabled={!states.hireRolesFirst.editable || act.busy}
              placeholder="e.g. Senior Developer, QA"
              onChange={(e) => setRoles(e.target.value)}
              onBlur={() => {
                setRoles(null);
                if (rolesText !== savedRoles) saveRoles();
              }}
            />
            <small className="muted">{TOGGLE_INFO.hireRolesFirst.help} Separate the titles with commas. {states.hireRolesFirst.where}</small>
          </div>
        </div>
      </Section>
    </>
  );
}
