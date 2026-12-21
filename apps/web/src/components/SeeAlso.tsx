// The "See also" line on a Settings page (BOS-3725, from BOS-3696 C4): the other pages that share a subject with
// this one (reviews, stalled runs and alerts, money, capacity, updates). The list of subjects lives in shared
// (settings-see-also.ts); this draws it. It links to a page (and a section of it) through the address, so the target
// page scrolls to the section on arrival (Settings.tsx reads a `?at=` on the hash). Moving settings is out of scope.
import { seeAlsoFor, type SettingsPageId } from "@boss-man/shared";
import { settingsPath } from "../pages/settings-redirect";

/** One heading-level label per page, so two links never read the same. */
const subjectWords = (subjects: string[]) => subjects.join(", ");

export function SeeAlso({
  page,
  companyId,
  labelOf,
}: {
  page: SettingsPageId;
  companyId: string | undefined;
  /** A Settings page's current screen name (SETTINGS_PAGES' label), so a rename is one place. */
  labelOf: (id: SettingsPageId) => string;
}) {
  const entries = seeAlsoFor(page);
  if (entries.length === 0) return null;
  return (
    <nav aria-label="See also" className="set-see-also" data-testid="see-also">
      <span className="muted">See also:</span>
      <ul>
        {entries.map((e) => {
          if ("page" in e) {
            const at = e.section ? `?at=${encodeURIComponent(e.section)}` : "";
            const label = e.sectionLabel ? `${labelOf(e.page)} → ${e.sectionLabel}` : labelOf(e.page);
            return (
              <li key={`${e.page}#${e.section ?? ""}`}>
                <a href={`#/${settingsPath(companyId, e.page)}${at}`} title={`Shared: ${subjectWords(e.subjects)}`}>
                  {label}
                </a>
              </li>
            );
          }
          return (
            <li key={e.route}>
              <a href={`#/${e.route}`} title={`Shared: ${subjectWords(e.subjects)}`}>
                {e.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
