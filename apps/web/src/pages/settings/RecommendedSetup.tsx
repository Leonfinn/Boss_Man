// Settings → Company → Recommended setup (BOS-3265). An existing company is never changed silently: this lists each part
// of the recommended setup that differs from the company today, in plain words, and a part changes only when its Apply is
// pressed. An applied part stays on the list with an Undo. Nothing here turns on an extra model or provider.
import { useEffect, useState } from "react";
import type { RecommendedItem, RecommendedSetup as Setup } from "@boss-man/shared";
import { api, type Company } from "../../api";
import { Loader } from "../../components/Loader";
import { Section, useAction } from "./shared";

const applyLabel = (i: RecommendedItem) => (i.kind === "rule" ? "Remove" : "Apply");
const undoLabel = (i: RecommendedItem) => (i.kind === "rule" ? "Put back" : "Undo");

/** The rows, with no loading or buttons wired up: what the owner reads, kept apart so a browser test can render it. */
export function RecommendedRows({ setup, busy, working, onPress }: { setup: Setup; busy: boolean; working: string | null; onPress: (item: RecommendedItem, verb: "apply" | "undo") => void }) {
  const todo = setup.items.filter((i) => i.status === "todo");
  const done = setup.items.filter((i) => i.status === "applied");
  const row = (i: RecommendedItem) => (
    <li key={i.key} className="rec-row">
      <div className="rec-text">
        <strong>{i.title}</strong>
        <small className="muted">{i.what}</small>
        {i.lines.length > 0 && (
          <details>
            <summary>{i.kind === "team" ? "Show the roles" : i.kind === "rule" ? "Show the line" : "Show the lines"}</summary>
            <ul className="rec-lines">
              {i.lines.map((l, n) => (
                <li key={n}>{l}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div className="rec-action">
        {i.kind === "purpose" ? (
          <a className="btn" href="#purpose-h">
            Choose a purpose
          </a>
        ) : i.status === "todo" ? (
          <button type="button" className="btn primary" disabled={busy || !i.canApply} aria-label={`${working === i.key ? "Working" : applyLabel(i)}: ${i.title}`} onClick={() => onPress(i, "apply")}>
            {working === i.key ? "Working" : applyLabel(i)}
          </button>
        ) : (
          <button type="button" className="btn" disabled={busy} aria-label={`${working === i.key ? "Working" : undoLabel(i)}: ${i.title}`} onClick={() => onPress(i, "undo")}>
            {working === i.key ? "Working" : undoLabel(i)}
          </button>
        )}
        {/* BOS-3864: why a disabled button can't be pressed sits right beside it, not only at the bottom of the row. */}
        {i.kind !== "purpose" && i.status === "todo" && !i.canApply && i.blockedBy && <small className="rec-blocked">{i.blockedBy}</small>}
      </div>
    </li>
  );
  return (
    <>
      {todo.length === 0 && <p className="muted" style={{ margin: 0 }}>Matches the recommended setup. There is nothing to apply.</p>}
      {todo.length > 0 && <ul className="rec-list" aria-label="Parts of the recommended setup to apply">{todo.map(row)}</ul>}
      {done.length > 0 && (
        <>
          <h3 style={{ fontSize: 15, fontWeight: 600 }}>Applied from this list</h3>
          <ul className="rec-list" aria-label="Parts you applied">{done.map(row)}</ul>
        </>
      )}
    </>
  );
}

export function RecommendedSetup({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const act = useAction();
  const load = async () => setSetup(await api<Setup>(`/api/companies/${company.id}/recommended-setup`));
  useEffect(() => {
    setLoadError(null);
    void load().catch((e: unknown) => {
      setSetup(null);
      setLoadError(e instanceof Error ? e.message : "Could not load the recommended setup.");
    });
  }, [company.id]);

  const press = (item: RecommendedItem, verb: "apply" | "undo") =>
    void act.run(async () => {
      setWorking(item.key);
      try {
        setSetup(await api<Setup>(`/api/companies/${company.id}/recommended-setup/${verb}`, { method: "POST", body: { key: item.key } }));
        onChanged();
        return verb === "apply" ? `Done: ${item.title}.` : `Undone: ${item.title}.`;
      } finally {
        setWorking(null);
      }
    });

  return (
    <Section id="recommended-setup-h" title="Recommended setup">
      <p className="muted" style={{ fontSize: 14 }}>
        Each part of Boss Man's recommended setup that this company doesn't have yet. Nothing changes until you press its button, and a part you applied can be undone here.
      </p>
      {!setup ? (
        loadError ? (
          <p className="error" role="alert">{loadError}</p>
        ) : (
          <Loader label="Loading the recommended setup" />
        )
      ) : (
        <RecommendedRows setup={setup} busy={act.busy} working={working} onPress={press} />
      )}
      {act.view}
    </Section>
  );
}
