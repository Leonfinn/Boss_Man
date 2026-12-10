// Merge history (BOS-2379): the merges of the last 14 days, newest first, with how long each waited, how long its
// check ran, any wait for GitHub CI and, for a bounce, the first failing line. Read-only.
import { useRef, useState } from "react";
import type { Company } from "../api";
import { api } from "../api";
import { hashQuery, usePoll } from "../hooks";
import { buildCsv, download } from "../csv";
import { Loader } from "../components/Loader";

type Result = "landed" | "bounced" | "cancelled";
type Row = {
  ticketId: string; ref: string | null; title: string; result: Result; queuedAt: string; endedAt: string;
  totalMs: number | null; slotWaitMs: number | null; checkMs: number | null; ranOn: string | null; ciWaitMs: number | null;
  bounceReason: string | null; firstFailingLine: string | null; bounces: number;
};
type Day = { day: string; landed: number; bounced: number; medianMs: number | null };
type Data = { days: number; rows: Row[]; perDay: Day[] };

/** "45s", "12m", "1h 20m". */
export function duration(ms: number | null): string {
  if (ms === null) return "-";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

const RESULT_LABEL: Record<Result, string> = { landed: "Landed", bounced: "Bounced", cancelled: "Cancelled" };
const when = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export const PERIODS = [7, 14, 30];
const mins = (ms: number | null) => (ms === null ? "" : Math.round(ms / 60_000));

/** The period, search and filter controls. They sit above the loading state, so a period press keeps its focus (BOS-3840). */
export function FilterBar({ days, search, onDays, onSearch, result, onResult, repeat, onRepeat, canDownload, onDownload }: {
  days: number; search: string; onDays: (d: number) => void; onSearch: (q: string) => void;
  result: "all" | Result; onResult: (r: "all" | Result) => void; repeat: boolean; onRepeat: (v: boolean) => void;
  canDownload: boolean; onDownload: () => void;
}) {
  return (
    <div className="filters">
      <div className="segmented" role="group" aria-label="Period">
        {PERIODS.map((p) => (
          <button key={p} type="button" className="chip" aria-pressed={days === p} onClick={() => onDays(p)}>{p} days</button>
        ))}
      </div>{" "}
      <input type="search" aria-label="Search by ticket ref or title" placeholder="Search by ticket ref or title" value={search} onChange={(e) => onSearch(e.target.value)} />{" "}
      <button type="button" disabled={!canDownload} onClick={onDownload}>Download CSV</button>{" "}
      <span>Result{" "}
        <select aria-label="Result" value={result} onChange={(e) => onResult(e.target.value as "all" | Result)}>
          <option value="all">All</option>
          <option value="landed">Landed</option>
          <option value="bounced">Bounced</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </span>{" "}
      <span><input type="checkbox" aria-label="Only tickets that bounced more than once" checked={repeat} onChange={(e) => onRepeat(e.target.checked)} /> Only tickets that bounced more than once</span>
    </div>
  );
}

/** Rows whose ticket ref or title holds every word typed (case-insensitive). */
export function matchesSearch(r: Pick<Row, "ref" | "title">, text: string): boolean {
  const hay = `${r.ref ?? ""} ${r.title}`.toLowerCase();
  return text.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/** The rows shown, one per merge attempt, same columns as the table, durations in minutes. */
export function toCsv(rows: Row[]): string {
  return buildCsv(
    ["Ticket", "Title", "Result", "Queued", "Ended", "Total minutes", "Waited for a slot (minutes)", "Check (minutes)", "Check ran on", "Waited for GitHub CI (minutes)", "Why it bounced"],
    rows.map((r) => [r.ref ?? "", r.title, RESULT_LABEL[r.result], r.queuedAt, r.endedAt, mins(r.totalMs), mins(r.slotWaitMs), mins(r.checkMs), r.ranOn ?? "", mins(r.ciWaitMs), r.result === "bounced" ? (r.firstFailingLine ?? r.bounceReason ?? "") : ""]),
  );
}

export function MergeHistory({ companies, companyId }: { companies: Company[]; companyId: string | undefined }) {
  const company = companies.find((c) => c.id === companyId);
  const [result, setResult] = useState<"all" | Result>("all");
  const [repeat, setRepeat] = useState(false);
  const [days, setDaysState] = useState<number>(() => {
    const d = Number(hashQuery().get("days"));
    return PERIODS.includes(d) ? d : 14;
  });
  const [search, setSearchState] = useState(() => hashQuery().get("q") ?? "");
  // Keep the choices in the page link without adding history entries or re-routing.
  const keep = (d: number, q: string) => {
    const p = new URLSearchParams();
    if (d !== 14) p.set("days", String(d));
    if (q) p.set("q", q);
    const base = window.location.hash.split("?")[0] || "#/merge-history";
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${base}${p.size ? `?${p}` : ""}`);
  };
  const setDays = (d: number) => { setDaysState(d); keep(d, search); };
  const setSearch = (q: string) => { setSearchState(q); keep(days, q); };
  const pollKey = `merge-history-${companyId}-${days}`;
  const poll = usePoll((signal) => (companyId ? api<Data>(`/api/companies/${companyId}/merge-history?days=${days}`, { signal }) : Promise.resolve(null)), 60_000, pollKey);
  // BOS-3840: show the last figures until the new period's arrive. When the period changes the fetch key
  // does too, so the hook drops the figures; keeping the last set here means the results stay put and the
  // person doesn't lose what they were reading (or the controls above it) while the request is out.
  // BOS-3840 (Rex): keep the company id with the saved figures and reuse them only when it matches, so a
  // company switch never shows another company's merges as current. The hook clears its data in an effect
  // (after the switch's first render), so `poll.data` is the previous company's for one render; remember the
  // key each fetched answer came under and show it only for the current company.
  const lastData = useRef<{ companyId: string | undefined; data: Data } | null>(null);
  const dataCompany = useRef<{ data: Data; companyId: string | undefined } | null>(null);
  if (poll.data && dataCompany.current?.data !== poll.data) dataCompany.current = { data: poll.data, companyId };
  const fresh = poll.data && dataCompany.current?.companyId === companyId ? poll.data : null;
  if (fresh) lastData.current = { companyId, data: fresh };
  if (!companyId) return <p className="muted">Pick a company to see its merge history.</p>;
  const kept = lastData.current;
  const data = fresh ?? (kept && kept.companyId === companyId ? kept.data : null);
  const rows = data ? data.rows.filter((r) => (result === "all" || r.result === result) && (!repeat || r.bounces > 1) && matchesSearch(r, search)) : [];
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Merge history</h1>
          {company && <p className="sub">{company.name}: every merge of the last {data?.days ?? 14} days.</p>}
          <p><a href={`#/merge-queue/${companyId}`}>Back to the Merge queue</a></p>
        </div>
      </header>
      {/* BOS-3840: the controls stay on screen while new figures load, so a keyboard press on a period keeps its focus. */}
      <FilterBar
        days={days} search={search} onDays={setDays} onSearch={setSearch}
        result={result} onResult={setResult} repeat={repeat} onRepeat={setRepeat}
        canDownload={!!data && rows.length > 0}
        onDownload={() => download(`merge-history-last-${days}-days.csv`, toCsv(rows))}
      />
      {poll.error && !data ? <p className="banner" role="alert">Couldn't load the merge history. It will try again shortly.</p> : !poll.data ? (data ? (
        // BOS-3840: the last figures stay on screen while the new period's load, with a quiet mark above them.
        <>
          <p className="muted" role="status" aria-live="polite">Updating to the last {days} days…</p>
          <Results data={data} rows={rows} />
        </>
      ) : <Loader label="Loading the merge history" />) : <Results data={poll.data} rows={rows} />}
    </>
  );
}

/** The per-day line and the table of the rows shown, below the filter bar and the loading state (BOS-3840). */
function Results({ data, rows }: { data: Data; rows: Row[] }) {
  return (
    <>
      {data.perDay.length > 0 && (
        <ul aria-label="Per day">
          {data.perDay.map((d) => (
            <li key={d.day}>{d.day}: {d.landed} landed, {d.bounced} bounced{d.medianMs !== null ? `, median ${duration(d.medianMs)} from queued to landed` : ""}</li>
          ))}
        </ul>
      )}
      {rows.length === 0 ? <p className="muted">No merges match.</p> : (
        <table>
          <thead>
            <tr><th>Ticket</th><th>Result</th><th>Queued</th><th>Waited for a slot</th><th>Check</th><th>Waited for GitHub CI</th><th>Why it bounced</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.ticketId}-${r.queuedAt}`}>
                <td><a href={`#/tickets/${r.ticketId}`}>{r.ref ? `${r.ref}: ` : ""}{r.title}</a></td>
                <td>{RESULT_LABEL[r.result]}{r.result === "landed" && r.totalMs !== null ? ` (${duration(r.totalMs)} in all)` : ""}</td>
                <td>{when(r.queuedAt)}</td>
                <td>{duration(r.slotWaitMs)}</td>
                <td>{r.checkMs !== null ? `${duration(r.checkMs)}${r.ranOn ? ` on ${r.ranOn}` : ""}` : "-"}</td>
                <td>{r.ciWaitMs !== null ? duration(r.ciWaitMs) : "-"}</td>
                <td>{r.result === "bounced" ? (r.firstFailingLine ?? r.bounceReason ?? "-") : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
