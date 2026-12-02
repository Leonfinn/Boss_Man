// BOS-3269: "Finish moving in", the one ordered list an import leaves the owner instead of a handful of separate
// cards. Each step shows its button path and ticks itself the next time the page loads, reading live facts from the
// server. It stays on the dashboard until every step is done, so the owner can see what is left and in what order.
// The owner can also skip a step they've chosen not to do, or hide the list once they've done what they want.
import { useState } from "react";
import { api } from "../api";
import { usePoll } from "../hooks";

type ImportStepId = "secrets" | "funding" | "unpause" | "network" | "tickets";
type ImportStep = { id: ImportStepId; title: string; path: string; done: boolean; lines: string[] };
export type ImportChecklistView = { name: string; steps: ImportStep[]; done: number; total: number };

/** Reads the list, or null when the company wasn't imported (an older company never grows one). */
export function useImportChecklist(companyId: string | undefined) {
  return usePoll((signal) => (companyId ? api<ImportChecklistView>(`/api/companies/${companyId}/import-checklist`, { signal }).catch(() => null) : Promise.resolve(null)), 15_000, `import-checklist-${companyId ?? "none"}`);
}

/** Hides the list for good, or skips one step; `after` runs once the server has the change. */
function useChecklistActions(companyId: string | undefined, after: () => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (what: "dismiss" | "skip", step?: ImportStepId) => {
    if (!companyId) return;
    setBusy(what === "skip" ? step! : "dismiss");
    try {
      await api(`/api/companies/${companyId}/import-checklist/${what}`, { method: "POST", body: what === "skip" ? { step } : {} });
      after();
    } finally {
      setBusy(null);
    }
  };
  return { busy, dismiss: () => act("dismiss"), skip: (step: ImportStepId) => act("skip", step) };
}

/** The block: null when there is no list or every step is done (so it leaves the dashboard once moving in is finished). */
export function ImportChecklist({ companyId }: { companyId: string | undefined }) {
  const list = useImportChecklist(companyId);
  const actions = useChecklistActions(companyId, () => list.reload());
  const c = list.data;
  // A response from an older server, or a stub that answers something else, has no steps; leave the dashboard as it was.
  if (!c || !Array.isArray(c.steps) || c.done >= c.total) return null;
  return <ImportChecklistBody list={c} onSkip={actions.skip} onDismiss={actions.dismiss} busy={actions.busy} />;
}

type BodyProps = {
  list: ImportChecklistView;
  /** Skip one step (the owner chose not to do it); absent in the render test, which measures the list only. */
  onSkip?: (step: ImportStepId) => void;
  /** Hide the whole list once the owner has done what they want. */
  onDismiss?: () => void;
  busy?: string | null;
};

/** The rendered list on its own, so a real-browser render test can measure it without a live read. */
export function ImportChecklistBody({ list: c, onSkip, onDismiss, busy }: BodyProps) {
  return (
    <section aria-labelledby="import-checklist-h" data-testid="import-checklist" className="card" style={{ marginBlock: 16 }}>
      <h2 id="import-checklist-h" className="section-label">
        Finish moving in: {c.name}
      </h2>
      <p className="muted" style={{ fontSize: 14 }}>
        {c.done} of {c.total} done. Work through these in order; each ticks itself once Boss Man can see it is done. Choose
        not to do a step? Skip it. Done with what you want? Hide the list.
      </p>
      <ol style={{ listStyle: "none", padding: 0, margin: "8px 0 0", display: "flex", flexDirection: "column", gap: 10 }}>
        {c.steps.map((step, i) => (
          <li key={step.id} data-testid={`import-step-${step.id}`} data-done={step.done ? "true" : "false"} style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
            <span aria-hidden="true" style={{ width: 20, textAlign: "center", color: step.done ? "var(--ok, #2e7d32)" : "var(--muted, #777)" }}>
              {step.done ? "✓" : `${i + 1}.`}
            </span>
            <div style={{ flex: 1 }}>
              <p style={{ margin: 0, fontWeight: step.done ? 400 : 600, textDecoration: step.done ? "line-through" : "none" }}>
                {step.title}
                <span className="muted" style={{ fontWeight: 400, textDecoration: "none" }}>
                  {" "}
                  · {step.path}
                </span>
              </p>
              {step.lines.length > 0 && (
                <ul className="muted" style={{ margin: "2px 0 0", paddingInlineStart: 18, fontSize: 13 }}>
                  {step.lines.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
            </div>
            {!step.done && onSkip && (
              <button type="button" className="link" disabled={busy === step.id} onClick={() => onSkip(step.id)} data-testid={`import-step-skip-${step.id}`} style={{ fontSize: 13, background: "none", border: "none", padding: 0, cursor: "pointer" }}>
                Skip
              </button>
            )}
            <span className="muted" aria-label={step.done ? "Done" : "Not done yet"} style={{ fontSize: 13 }}>
              {step.done ? "Done" : "Left"}
            </span>
          </li>
        ))}
      </ol>
      {onDismiss && (
        <div style={{ marginTop: 10 }}>
          <button type="button" className="ghost" disabled={busy === "dismiss"} onClick={onDismiss} data-testid="import-checklist-hide" style={{ fontSize: 13 }}>
            Hide this list
          </button>
        </div>
      )}
    </section>
  );
}
