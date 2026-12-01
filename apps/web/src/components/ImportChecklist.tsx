// BOS-3269: "Finish moving in", the one ordered list an import leaves the owner instead of a handful of separate
// cards. Each step shows its button path and ticks itself the next time the page loads, reading live facts from the
// server. It stays on the dashboard until every step is done, so the owner can see what is left and in what order.
import { api } from "../api";
import { usePoll } from "../hooks";

type ImportStepId = "secrets" | "funding" | "unpause" | "network" | "tickets";
type ImportStep = { id: ImportStepId; title: string; path: string; done: boolean; lines: string[] };
export type ImportChecklistView = { name: string; steps: ImportStep[]; done: number; total: number };

/** Reads the list, or null when the company wasn't imported (an older company never grows one). */
export function useImportChecklist(companyId: string | undefined) {
  return usePoll((signal) => (companyId ? api<ImportChecklistView>(`/api/companies/${companyId}/import-checklist`, { signal }).catch(() => null) : Promise.resolve(null)), 15_000, `import-checklist-${companyId ?? "none"}`);
}

/** The block: null when there is no list or every step is done (so it leaves the dashboard once moving in is finished). */
export function ImportChecklist({ companyId }: { companyId: string | undefined }) {
  const list = useImportChecklist(companyId);
  const c = list.data;
  // A response from an older server, or a stub that answers something else, has no steps; leave the dashboard as it was.
  if (!c || !Array.isArray(c.steps) || c.done >= c.total) return null;
  return <ImportChecklistBody list={c} />;
}

/** The rendered list on its own, so a real-browser render test can measure it without a live read. */
export function ImportChecklistBody({ list: c }: { list: ImportChecklistView }) {
  return (
    <section aria-labelledby="import-checklist-h" data-testid="import-checklist" className="card" style={{ marginBlock: 16 }}>
      <h2 id="import-checklist-h" className="section-label">
        Finish moving in: {c.name}
      </h2>
      <p className="muted" style={{ fontSize: 14 }}>
        {c.done} of {c.total} done. Work through these in order; each ticks itself once Boss Man can see it is done.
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
            <span className="muted" aria-label={step.done ? "Done" : "Not done yet"} style={{ fontSize: 13 }}>
              {step.done ? "Done" : "Left"}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
