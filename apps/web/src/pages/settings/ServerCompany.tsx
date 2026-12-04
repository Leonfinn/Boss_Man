import type { ReactNode } from "react";
import { api } from "../../api";
import { usePoll } from "../../hooks";
import { MoreAbout } from "../../components/MoreAbout";
import { Section, useAction } from "./shared";

/** GET /api/settings/server-company (BOS-3461). */
export type ServerCompanyView = {
  companies: { id: string; name: string; paused: boolean }[];
  /** The owner's saved choice; null = the default (the oldest company). */
  chosen: string | null;
  oldestId: string | null;
  /** The company server cards go to now. */
  inUse: string | null;
  /** Set when the saved choice is removed or paused, so the cards go elsewhere; `words` says so in the owner's terms. */
  fallback: { why: "removed" | "paused"; usedName: string; words: string } | null;
};

/**
 * Settings → Server and runner → This server → Company that looks after this server (BOS-3461): whose CEO gets the
 * server's own cards and alerts. Saved on change: one choice, nothing else to fill in.
 */
export function ServerCompany() {
  const view = usePoll((signal) => api<ServerCompanyView>("/api/settings/server-company", { signal }), 60_000, "server-company");
  const act = useAction();
  const v = view.data;
  if (!v || !v.companies.length) return null;
  return (
    <ServerCompanyForm
      v={v}
      busy={act.busy}
      note={act.view}
      onPick={(companyId) =>
        void act.run(async () => {
          const next = await api<ServerCompanyView>("/api/settings/server-company", { method: "PUT", body: { companyId } });
          view.reload();
          const name = next.companies.find((c) => c.id === next.inUse)?.name ?? "that company";
          return `Saved. Server cards now go to ${name}'s CEO. Cards already open stay where they are.`;
        })
      }
    />
  );
}

/** The section itself, from the view alone (the browser render test draws it with no server). */
export function ServerCompanyForm({ v, busy, note, onPick }: { v: ServerCompanyView; busy: boolean; note?: ReactNode; onPick: (companyId: string | null) => void }) {
  const oldest = v.companies.find((c) => c.id === v.oldestId)?.name ?? "";
  return (
    <Section id="server-company-h" title="Company that looks after this server">
      <MoreAbout lead="Its CEO gets this server's own cards and alerts, not the cards about each company's work.">
        <li>Update cards for the server and the runners, and the ticket opened when an update fails.</li>
        <li>Warnings about the daily backup, tokens about to end and this host.</li>
        <li>A copy when another company makes no progress because of something on the server.</li>
        <li>Cards already open stay where they are until they are answered. The choice is kept across updates and restarts.</li>
      </MoreAbout>
      <div data-testid="server-company" style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <label htmlFor="server-company-pick">Company</label>
        <select
          id="server-company-pick"
          style={{ maxWidth: "100%" }}
          value={v.chosen && v.chosen !== v.oldestId ? v.chosen : ""}
          disabled={busy}
          onChange={(e) => onPick(e.target.value || null)}
        >
          <option value="">{oldest} (oldest, the default)</option>
          {v.companies
            .filter((c) => c.id !== v.oldestId)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.paused ? " (paused)" : ""}
              </option>
            ))}
        </select>
      </div>
      {v.fallback && (
        <p role="alert" className="error" style={{ fontSize: 14 }} data-testid="server-company-fallback">
          {v.fallback.words}
        </p>
      )}
      {note}
    </Section>
  );
}
