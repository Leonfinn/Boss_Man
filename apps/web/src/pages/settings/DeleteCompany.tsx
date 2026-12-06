import { useState } from "react";
import { api, type Company } from "../../api";
import { usePoll } from "../../hooks";
import { Section, useAction } from "./shared";

/** A delete that started and stopped before the end (BOS-3869): the server keeps where it stopped and why. */
type PendingDelete = { companyId: string; name: string; startedAt: string; step: string; error: string | null };
type DeleteResult = { name: string; freedBytes: number; folderLeft: boolean };

const size = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} MB` : `${Math.round(bytes / 1024)} KB`);

function done(r: DeleteResult) {
  const freed = r.freedBytes > 0 ? ` ${size(r.freedBytes)} of disk was freed.` : "";
  const left = r.folderLeft ? " Its folder on the server is removed when the launcher is next updated (Settings → Server and runner → Updates)." : "";
  return `${r.name} is deleted.${freed}${left}`;
}

/**
 * BOS-3869: Settings → Delete a company. Offers only the other companies (never the one you're in, never the last one);
 * the server checks the typed name and the last company again. It says what goes and what stays before anything happens.
 */
export function DeleteCompany({ companies, current, onChanged, initialPick = "" }: { companies: Company[]; current: Company | undefined; onChanged: () => void; /** The company chosen when the page opens (the render test shows the confirmation with it). */ initialPick?: string }) {
  const others = companies.filter((c) => c.id !== current?.id);
  const [pickedId, setPickedId] = useState(initialPick);
  const [typed, setTyped] = useState("");
  const del = useAction();
  const pending = usePoll((signal) => api<{ pending: PendingDelete[] }>("/api/company-deletes", { signal }), 10_000, "company-deletes");
  const picked = others.find((c) => c.id === pickedId);
  const ready = !!picked && typed.trim() === picked.name;
  const blocked = !ready || del.busy;
  const why = del.busy ? `Deleting ${picked?.name ?? "the company"}…` : !picked ? "Choose a company first." : !ready ? `Type ${picked.name} exactly to confirm.` : "";
  // Only deletes whose company is still listed: one whose company is gone has nothing left for the owner to do.
  const stuck = (pending.data?.pending ?? []).filter((p) => others.some((c) => c.id === p.companyId));

  const remove = (id: string, name: string) =>
    del.run(async () => {
      try {
        const r = await api<DeleteResult>(`/api/companies/${id}`, { method: "DELETE", body: { name } });
        setPickedId("");
        setTyped("");
        return done(r);
      } finally {
        pending.reload();
        onChanged();
      }
    });

  return (
    <>
      {stuck.map((p) => (
        <Section key={p.companyId} id={`delete-stuck-${p.companyId}-h`} title={`Deleting ${p.name} didn't finish`}>
          <p style={{ fontSize: 14 }}>
            It stopped at {p.step}
            {p.error ? `: ${p.error}` : "."} The company is paused meanwhile, and Boss Man tries again when the server next starts.
          </p>
          <p className="muted" style={{ fontSize: 14 }}>
            Changed your mind? Resume it on Settings → Team and CEO. If its runner was already removed, it is made again with empty folders.
          </p>
          <div>
            <button type="button" className="btn" disabled={del.busy} onClick={() => void remove(p.companyId, p.name)}>
              Try again
            </button>
          </div>
        </Section>
      ))}
      <Section id="delete-company-h" title="Delete a company">
        {others.length === 0 ? (
          <p className="muted" style={{ fontSize: 14 }}>
            {companies.length <= 1 ? "This is the only company, so there is nothing to delete." : "The only other company is the one you're in. Switch to another company to delete this one."}
          </p>
        ) : (
          <form
            style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 560 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (del.busy) return;
              if (!ready) {
                document.getElementById(picked ? "delete-company-name" : "delete-company-pick")?.focus();
                return;
              }
              void remove(picked.id, typed.trim());
            }}
          >
            <p className="muted" style={{ fontSize: 14 }}>
              You can delete any company except the one you're in. To delete {current?.name ?? "this one"}, switch to another company first.
            </p>
            <label htmlFor="delete-company-pick">Company to delete</label>
            <select
              id="delete-company-pick"
              value={pickedId}
              onChange={(e) => {
                setPickedId(e.target.value);
                setTyped("");
              }}
            >
              <option value="">Choose a company</option>
              {others.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {picked && (
              <div className="delete-company-what" style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 14 }}>
                <p>
                  <strong>Deleting {picked.name} removes, for good:</strong>
                </p>
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                  <li>its tickets, wiki pages, runs, agents, projects and settings;</li>
                  <li>the secrets granted to it (the grants; the secrets stay for your other companies);</li>
                  <li>its runner and network guard containers, and its folder on the server (workspaces, sessions, guard rules).</li>
                </ul>
                <p>
                  <strong>It does not touch:</strong>
                </p>
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                  <li>your other companies;</li>
                  <li>shared funding sources and secrets, and the money it already spent, which still counts against their limits;</li>
                  <li>database backups made before now, and its GitHub repositories.</li>
                </ul>
                <p>Work it is doing now is stopped and lost. There is no undo except restoring a database backup.</p>
              </div>
            )}
            {picked && (
              <>
                <label htmlFor="delete-company-name">Type the company's name to confirm</label>
                <input id="delete-company-name" type="text" autoComplete="off" spellCheck={false} placeholder={picked.name} value={typed} onChange={(e) => setTyped(e.target.value)} />
              </>
            )}
            <div>
              <button
                type="submit"
                className="btn danger"
                aria-disabled={blocked || undefined}
                aria-describedby={why ? "delete-company-why" : undefined}
                style={blocked ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
              >
                {del.busy ? "Deleting…" : picked ? `Delete ${picked.name}` : "Delete"}
              </button>
              {why && (
                <span id="delete-company-why" className="sr-only">
                  {why}
                </span>
              )}
            </div>
          </form>
        )}
        {del.view}
      </Section>
    </>
  );
}
