// BOS-3517: the owner's list of company-wide lessons, with a Remove control on each row. Shown on the
// Decisions page and at the reserved wiki address (#/wiki/<company>/company-lessons); only the owner can
// change or remove the list.
import { useEffect, useState } from "react";
import { api } from "../api";
import { usePoll } from "../hooks";
import { away } from "../server-watch";
import { LoadError } from "./LoadError";

export type CompanyLesson = { text: string; approvedAt: string };

export function approvedDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** The list itself, without the read, so screens and render tests can show a filled, empty or error state directly. */
export function CompanyLessonsCard({
  lessons,
  busyText = null,
  error = null,
  onRemove,
}: {
  lessons: CompanyLesson[];
  busyText?: string | null;
  error?: string | null;
  onRemove?: (lesson: CompanyLesson) => void;
}) {
  return (
    <section className="card company-lessons" aria-label="Company-wide lessons" data-testid="company-lessons" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <h3 style={{ fontSize: 17, fontWeight: 600, margin: 0 }}>Company-wide lessons</h3>
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>
        Lessons you approved for the whole company. Agents read them in all projects, including new ones. Remove one to stop it applying from the next run.
      </p>
      {lessons.length === 0 ? (
        <p className="muted" data-testid="company-lessons-empty" style={{ margin: 0 }}>
          No company-wide lessons yet. Approve a lesson for the whole company and it appears here, so you can remove it later.
        </p>
      ) : (
        <ul className="company-lessons-list">
          {lessons.map((l, i) => (
            <li key={`${l.text}\n${i}`} className="company-lessons-row" data-testid="company-lesson-row">
              <div className="company-lessons-text">
                <span className="company-lessons-line">{l.text}</span>
                <div className="company-lessons-meta muted">Approved {approvedDate(l.approvedAt)}</div>
              </div>
              {onRemove && (
                <button
                  type="button"
                  className="btn small"
                  disabled={busyText === l.text}
                  aria-busy={busyText === l.text || undefined}
                  onClick={() => onRemove(l)}
                  aria-label={`Remove company-wide lesson: ${l.text}`}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function CompanyLessonsError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <section className="card company-lessons" aria-label="Company-wide lessons" data-testid="company-lessons" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <h3 style={{ fontSize: 17, fontWeight: 600, margin: 0 }}>Company-wide lessons</h3>
      <LoadError what="company-wide lessons" message={message} onRetry={onRetry} />
    </section>
  );
}

export function CompanyLessons({ companyId }: { companyId: string }) {
  // Keyed on the company so switching companies drops the old list, busy text and error instead of
  // showing them under the new company (or keeping them for good if the new read fails).
  return <CompanyLessonsForCompany key={companyId} companyId={companyId} />;
}

function CompanyLessonsForCompany({ companyId }: { companyId: string }) {
  const read = usePoll((signal) => api<{ lessons: CompanyLesson[] }>(`/api/companies/${companyId}/company-lessons`, { signal }), 30_000, `company-lessons-${companyId}`);
  const [lessons, setLessons] = useState<CompanyLesson[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (Array.isArray(read.data?.lessons)) setLessons(read.data.lessons);
  }, [read.data]);
  const remove = async (l: CompanyLesson) => {
    if (!window.confirm(`Remove this company-wide lesson?\n\n"${l.text}"\n\nAgents in all projects stop seeing it from their next run.`)) return;
    setBusy(l.text);
    setError(null);
    try {
      const r = await api<{ lessons: CompanyLesson[] }>(`/api/companies/${companyId}/company-lessons`, { method: "DELETE", body: { text: l.text } });
      if (Array.isArray(r.lessons)) setLessons(r.lessons);
      read.reload();
    } catch (err) {
      setError((err as Error).message);
      read.reload();
    } finally {
      setBusy(null);
    }
  };
  if (lessons === null) {
    if (read.error && !away(read.error)) return <CompanyLessonsError message={read.error.message} onRetry={read.reload} />;
    if (read.error && away(read.error)) return null;
    return (
      <section className="card company-lessons" aria-label="Company-wide lessons" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <h3 style={{ fontSize: 17, fontWeight: 600, margin: 0 }}>Company-wide lessons</h3>
        <p className="muted" style={{ margin: 0 }}>Loading company-wide lessons…</p>
      </section>
    );
  }
  return <CompanyLessonsCard lessons={lessons} busyText={busy} error={error} onRemove={remove} />;
}
