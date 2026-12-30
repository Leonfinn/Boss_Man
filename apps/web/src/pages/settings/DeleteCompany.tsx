import { useState } from "react";
import { api, type Company } from "../../api";
import { usePoll } from "../../hooks";
import { Section, useAction } from "./shared";

/** A delete that started and stopped before the end (BOS-3869): the server keeps where it stopped and why. */
type PendingDelete = { companyId: string; name: string; startedAt: string; step: string; error: string | null; running: boolean };
type DeleteResult = { name: string; freedBytes: number; folderLeft: boolean; leftOnHost?: boolean };

const size = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} MB` : `${Math.round(bytes / 1024)} KB`);
/** A sentence from the server's reason, ending with a full stop so it doesn't run into the next sentence. */
const sentence = (text: string) => (/[.!?]["')\]]?$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

function done(r: DeleteResult) {
  const freed = r.freedBytes > 0 ? ` ${size(r.freedBytes)} of disk was freed.` : "";
  const left = r.folderLeft
    ? " Its folder on the server is removed when the launcher is next updated (Settings → Server and runner → Updates)."
    : r.leftOnHost
      ? " Its runner container and folder on the server aren't managed by Boss Man, so they are still there."
      : "";
  return `${r.name} is deleted.${freed}${left}`;
}

/**
 * BOS-3869: Settings → Delete a company. Offers only the other companies (never the one you're in, never the last one);
 * the server checks the typed name and the last company again. It says what goes and what stays before anything happens.
 */
export function DeleteCompany({ companies, current, onChanged, initialPick = "", initialPending = [] }: { companies: Company[]; current: Company | undefined; onChanged: () => void; /** The company chosen when the page opens and deletes the render test seeds (before polling answers). */ initialPick?: string; initialPending?: PendingDelete[] }) {
  const others = companies.filter((c) => c.id !== current?.id);
  const [pickedId, setPickedId] = useState(initialPick);
  const [typed, setTyped] = useState("");
  const [working, setWorking] = useState<string | null>(null);
  const del = useAction();
  const keep = useAction();
  const pending = usePoll((signal) => api<{ pending: PendingDelete[] }>("/api/company-deletes", { signal }), 10_000, "company-deletes");
  const picked = others.find((c) => c.id === pickedId);
  const ready = !!picked && typed.trim() === picked.name;
  const blocked = !ready || del.busy || keep.busy;
  const why = del.busy ? `Deleting ${picked?.name ?? "the company"}…` : keep.busy ? "Keeping the company…" : !picked ? "Choose a company first." : !ready ? `Type ${picked.name} exactly to confirm.` : "";
  // Only deletes whose company is still listed: one whose company is gone has nothing left for the owner to do.
  const mine = (pending.data?.pending ?? initialPending).filter((p) => others.some((c) => c.id === p.companyId));
  const running = mine.filter((p) => p.running || p.companyId === working);
  const stuck = mine.filter((p) => !p.running && p.companyId !== working);

  const remove = (id: string, name: string) => {
    setWorking(id);
    return del.run(async () => {
      try {
        const r = await api<DeleteResult>(`/api/companies/${id}`, { method: "DELETE", body: { name } });
        setPickedId("");
        setTyped("");
        return done(r);
      } finally {
        setWorking(null);
        pending.reload();
        onChanged();
      }
    });
  };

  const keepCompany = (id: string, name: string) =>
    keep.run(async () => {
      try {
        await api(`/api/companies/${id}/pause`, { method: "POST", body: { paused: false } });
        return `${name} is kept and resumed. Its delete was cancelled.`;
      } finally {
        pending.reload();
        onChanged();
      }
    });

  return (
    <>
      {running.map((p) => (
        <Section key={p.companyId} id={`delete-running-${p.companyId}-h`} title={`Deleting ${p.name}…`}>
          <p style={{ fontSize: 14 }}>
            It is at: {p.step}. This can take a few minutes for a large company. You can leave this page; Boss Man carries on in the background.
          </p>
        </Section>
      ))}
      {stuck.map((p) => (
        <Section key={p.companyId} id={`delete-stuck-${p.companyId}-h`} title={`Deleting ${p.name} didn't finish`}>
          <p style={{ fontSize: 14 }}>
            It stopped at {p.step}
            {p.error ? `: ${sentence(p.error)}` : "."} The company is paused meanwhile. Boss Man tries again by itself every few minutes, and tells you if it is still stuck after 15 minutes.
          </p>
          <p className="muted" style={{ fontSize: 14 }}>
            Changed your mind? Keep this company (or resume it on Settings → Team and CEO). If its runner was already removed, it is made again with empty folders.
          </p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <button type="button" className="btn" disabled={del.busy || keep.busy} onClick={() => void remove(p.companyId, p.name)}>
              Try again
            </button>
            <button type="button" className="btn" disabled={del.busy || keep.busy} onClick={() => void keepCompany(p.companyId, p.name)}>
              Keep this company
            </button>
          </div>
        </Section>
      ))}
      {keep.view}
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
              if (del.busy || keep.busy) return;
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
