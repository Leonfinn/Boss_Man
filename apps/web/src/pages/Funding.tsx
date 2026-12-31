import { useEffect, useRef, useState } from "react";
import { api, usd, type BudgetRow, type Company, type FundingSharesView, type FundingSource, type FundingStatus, type TokenBreakdown as Tokens } from "../api";
import { usePoll } from "../hooks";
import { agyRealResetDate, breakdown, byCompanyBreakdown, compareAgyWindowKeys, fundingKindLabel, fundingTokensBreakdown, GOOGLE_NO_CREDITS, isMadeUpReading, OLLAMA_PRICE_SOURCE, ownerTerm, planShareBreakdown, priceText, providerLabel, shareLending, whoUsedItBreakdown, windowHasReset, windowLabel, WORK_KIND_ORDER, WORK_KINDS, type Breakdown, type CompanyStanding, type ShareStanding, type ShareStep, type WorkKindSpend } from "@boss-man/shared";
import { LeftoverLine } from "../components/Breakdown";
import { ChatgptAccount } from "../components/ChatgptAccount";
import { ageLabel } from "../age";
import { buildCsv, download } from "../csv";
import { Loader } from "../components/Loader";
import { LoadError } from "../components/LoadError";
import { Fold, fundingFoldKey } from "../components/Fold";
import { NumberField, NumberFieldProblem, readNumber } from "../components/NumberField";

const pct = (f: number) => `${Math.round(f * 100)}%`;
/** "1st", "2nd", "3rd": a place in the Claude account switch order (design BOS-4131 4.2). */
const ordinal = (n: number) => {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
};
/** "Thu 29 Oct at 14:04": day, date and time in the same style as the reset line. */
const dayAndTime = (iso: string) => {
  const d = new Date(iso);
  const day = d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return `${day} at ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
};

/** "Fable can use up to 50% of your weekly limit." becomes "Up to 50% of the weekly limit" for the joined reset line (BOS-4131 4.2). */
const shortLimitNote = (note: string) => {
  const m = /use up to (.+)\.?$/.exec(note);
  if (!m) return note;
  return `Up to ${m[1]!.replace(/\byour\b/, "the").replace(/\.$/, "")}`;
};

/**
 * A token count in full, with thousands separators, and a short form (BOS-3425): "1,892,340,551 (1.9B)". The full
 * figure is what can be checked against the plan's usage % and list price, so it is shown, not just the "1.9B".
 */
/** A token count short: "1.9B", "60M", "20k", "1,000". A whole number loses its ".0" (60M, not 60.0M). */
const shortTokens = (n: number) => {
  const unit: [number, string] | null = n >= 1e9 ? [1e9, "B"] : n >= 1e6 ? [1e6, "M"] : n >= 1e3 ? [1e3, "k"] : null;
  if (!unit) return Math.round(n).toLocaleString();
  const v = Number((n / unit[0]).toFixed(1));
  return `${v}${unit[1]}`;
};
const tokensFull = (n: number) => {
  const short = shortTokens(n);
  const full = Math.round(n).toLocaleString();
  return full === short ? full : `${full} (${short})`;
};

/**
 * A breakdown of all four token kinds, biggest first, so the total adds up on the page (BOS-3425):
 * "1.8B cached read · 60M cached write · 4M output · 0.1M input". All four are always shown, a small input too (BOS-3593:
 * the owner could not see it when it was under 0.1% of the total), so every row can be checked against its figure.
 */
const tokenBreakdown = (t: Tokens) => {
  const parts: Array<[string, number]> = [
    ["cached read", t.cacheRead],
    ["cached write", t.cacheWrite],
    ["output", t.output],
    ["input", t.input],
  ];
  return parts.map(([label, n]) => `${shortTokens(n)} ${label}`).join(" · ");
};

/** The split under a figure, on its own line, when the figure has any tokens (BOS-3593). */
function TokenSplit({ t }: { t: Tokens }) {
  if (t.total <= 0) return null;
  return <span className="tk-split muted">{tokenBreakdown(t)}</span>;
}

/** A rate in % an hour: one decimal under 10% (0.3% and 1.5% must not read as 0% and 2%). */
const rateText = (perHour: number) => {
  const p = perHour * 100;
  return `about ${p >= 10 ? Math.round(p) : Number(p.toFixed(1))}% an hour`;
};

/**
 * Whether a limit's forecast is the calm one, so its words can join the reset line (BOS-4144, design BOS-4131 4.2):
 * "Resets Thu 11 Dec, 13:00 · won't run out before then". An amber forecast (running out, held, used up, the week first)
 * keeps its own line, so this is false for it.
 */
function isCalmForecast(f: FundingStatus["forecasts"][string] | undefined, held: boolean, now = new Date()): boolean {
  if (!f) return false;
  if (f.usedUpUntil && new Date(f.usedUpUntil).getTime() > now.getTime()) return false;
  if (f.weekRunsOutAt && new Date(f.weekRunsOutAt).getTime() > now.getTime()) return false;
  if (f.perHour === null) return false;
  if (f.perHour > 0 && f.runsOutAt && new Date(f.runsOutAt).getTime() <= now.getTime()) return false;
  if (f.runsOutAt && f.perHour > 0 && f.beforeReset) return false;
  return true;
}

/** The limit estimate under a quota bar (R78): how fast it's going, and whether it lasts until the reset. */
function Forecast({ f, held, observedAt, window, calm }: { f: FundingStatus["forecasts"][string] | undefined; held?: boolean; observedAt?: string; window?: string; calm?: boolean }) {
  // The account's weekly limit is used up (BOS-3633): no limit of it can run on, so none gets a run-out time. The weekly
  // limit says so itself; the others say the account is held until it resets. Ignored once that reset time has passed.
  if (f?.usedUpUntil && new Date(f.usedUpUntil).getTime() > Date.now()) {
    const text = window === "seven_day" ? `Used up. Work on this account is held until it resets ${dayAndTime(f.usedUpUntil)}` : `No run-out time: this account's weekly limit is used up, so work on it is held until that resets ${dayAndTime(f.usedUpUntil)}`;
    return <span style={{ fontSize: 12, color: "var(--amber-ink)" }}>{text}</span>;
  }
  // The week runs out first (BOS-3633): this limit has no later time of its own.
  if (f?.weekRunsOutAt && new Date(f.weekRunsOutAt).getTime() > Date.now()) {
    return <span style={{ fontSize: 12, color: "var(--amber-ink)" }}>The account's weekly limit runs out first, about {dayAndTime(f.weekRunsOutAt)}; work on it is held from then</span>;
  }
  if (!f || f.perHour === null) return null;
  // A run-out time already in the past is never shown (BOS-2670): at or over the hold level it says since when.
  if (f.perHour > 0 && f.runsOutAt && new Date(f.runsOutAt).getTime() <= Date.now()) {
    if (!held) return null;
    return (
      <span style={{ fontSize: 12, color: "var(--amber-ink)" }}>Held since about {dayAndTime(observedAt ?? f.runsOutAt)}</span>
    );
  }
  // The rate the date was worked out from, so the two always agree (BOS-1012).
  const rate = `at ${rateText(f.runsOutPerHour ?? f.perHour)}`;
  // BOS-4144: the calm forecast is joined to the reset line as just "won't run out before then" (design BOS-4131 4.2).
  if (calm) return <span style={{ fontSize: 12 }}>{f.perHour <= 0 || !f.runsOutAt ? "not rising at the moment" : "won't run out before then"}</span>;
  const [warn, text] = f.perHour <= 0 || !f.runsOutAt ? [false, "Not rising at the moment"] : f.beforeReset ? [true, `Runs out about ${dayAndTime(f.runsOutAt)} ${rate}, if the week so far keeps on as it has`] : [false, `Won't run out before it resets ${rate}, at the week's pace so far`];
  return (
    <span className={warn ? undefined : "muted"} style={{ fontSize: 12, color: warn ? "var(--amber-ink)" : undefined }}>
      {text}
    </span>
  );
}

/**
 * The runs this source paid for whose model has no price, so their cost is not counted (BOS-3377, BOS-3208). Without this
 * an unpriced provider's card reads as a bare $0.00 and a full bar, as if nothing was used. The owner banner names the
 * models; it is never a guess at a price. It applies to every provider, not only Ollama.
 */
// The card's totals are run money; BOS-3377 shows its unpriced runs in the `UnpricedRuns` line just below them (the
// models and their tokens), so the totals are never read as complete. The guard treats that line as this card's coverage.
function UnpricedRuns({ s }: { s: FundingStatus }) {
  const u = s.unpricedRuns;
  if (!u || u.runs <= 0) return null;
  const models = u.models.join(", ");
  const tokens = u.tokens > 0 ? ` (${shortTokens(u.tokens)} tokens)` : "";
  // BOS-3485: while a price lookup is being retried the card says so; "no price known" is only the last resort after the retries.
  const looking = u.models.filter((m) => u.lookingUp?.includes(m));
  const unknown = u.models.filter((m) => !u.lookingUp?.includes(m));
  const runs = `${u.runs} run${u.runs === 1 ? "" : "s"}`;
  const text =
    looking.length === 0
      ? `${runs}, no price known for ${models}: cost not counted${tokens}.`
      : unknown.length === 0
        ? `${runs}, price being looked up for ${models}: cost not counted yet${tokens}. Boss Man keeps trying and adds the cost by itself.`
        : `${runs} on ${models}: cost not counted${tokens}. Price being looked up for ${looking.join(", ")}. No price known for ${unknown.join(", ")}.`;
  return (
    <span role="status" style={{ fontSize: 13, color: "var(--amber-ink)" }}>
      {text}
    </span>
  );
}

const perMillion = (n: number | null) => (n === null ? "none" : priceText(n));

/**
 * BOS-3485: the prices in use for this provider, each with where it came from and when that was last read, so a figure
 * on the card can be checked against the page. Nothing here is typed in by anyone. A price that moved by more than 2x is
 * shown as held, with the figure still in use. Not shown when no price was read for the source.
 */
function PricesUsed({ s }: { s: FundingStatus }) {
  const p = s.prices;
  if (!p || p.prices.length === 0) return null;
  const when = (iso: string | null) => (iso ? dayAndTime(iso) : "not yet");
  return (
    <details className="weeks">
      <summary>Prices used</summary>
      <p className="muted" style={{ fontSize: 13, margin: "8px 0" }}>
        Dollars per million tokens. Each price shows where it came from. Boss Man checks the price lists once a day.
      </p>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Prices used">
        <table className="stack-table">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">In</th>
              <th scope="col">Cached in</th>
              <th scope="col">Out</th>
              <th scope="col">Read from</th>
              <th scope="col">Last checked</th>
            </tr>
          </thead>
          <tbody>
            {p.prices.map((m) => {
              const noPrice = m.status === "pending" || m.status === "failed" || m.input === null;
              return (
                <tr key={`${m.provider}/${m.model}`}>
                  <td data-label="Model">
                    <div>
                      <span className="mono">{m.model}</span>
                      {m.held && (
                        <div className="muted" style={{ fontSize: 12 }}>
                          New price not used yet: {perMillion(m.held.input)} in / {perMillion(m.held.output)} out. It is more than double, or less than half, the price shown here, so the CEO checks it first.
                        </div>
                      )}
                      {!noPrice && m.lastError && (
                        <div className="muted" style={{ fontSize: 12 }}>
                          Not updated at the last check: {m.lastError}. The price shown stays in use.
                        </div>
                      )}
                    </div>
                  </td>
                  {noPrice ? (
                    <td colSpan={5} data-label="Price">
                      {m.status === "failed" ? "No price known" : "Price being looked up"}
                      {m.lastError ? `: ${m.lastError}` : ""}
                      {m.status === "failed" ? "" : ". Boss Man tries again by itself."}
                    </td>
                  ) : (
                    <>
                      <td className="mono" data-label="In">{perMillion(m.input)}</td>
                      <td className="mono" data-label="Cached in">{perMillion(m.cacheRead)}</td>
                      <td className="mono" data-label="Out">{perMillion(m.output)}</td>
                      <td data-label="Read from">
                        {m.source}
                        {m.sourceKind === "community catalogue" ? " (a public price list, not the provider's own page)" : ""}
                      </td>
                      <td data-label="Last checked">{when(m.lastCheckedAt)}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/**
 * Use per day over the last week (R78): tokens on a subscription, money otherwise. BOS-4144: the 7 short bars stay in
 * view (the at-a-glance picture); the per-day list and its note fold under "Tokens per day" (design BOS-4131 4.2).
 */
function Daily({ s }: { s: FundingStatus }) {
  const sub = s.source.kind === "subscription";
  // "Not recorded" is said once, at the top of the card (CardTokens), so it is not repeated here.
  if (!s.daily.some((d) => d.runs > 0 || d.costMicros > 0)) return null;
  const value = (d: FundingStatus["daily"][number]) => (sub ? d.tokens.total : d.costMicros);
  const top = Math.max(1, ...s.daily.map(value));
  const dayRows = s.daily.filter((d) => d.tokens.total > 0);
  return (
    <figure style={{ margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
      <figcaption className="muted" style={{ fontSize: 12 }}>
        Last 7 days, {sub ? "tokens" : "spend"} per day
      </figcaption>
      <ul className="day-bars">
        {s.daily.map((d) => {
          const amount = `${sub ? `${shortTokens(value(d))} tokens (${tokenBreakdown(d.tokens)})` : usd(d.costMicros)}, ${d.runs} run${d.runs === 1 ? "" : "s"}`;
          return (
            <li key={d.day} className="day-bar" title={`${d.day}: ${amount}`}>
              <span className="sr-only">
                {d.day}: {amount}
              </span>
              <span className="fill" aria-hidden="true" style={{ height: `${Math.round((value(d) / top) * 100)}%` }} />
              <span className="lbl" aria-hidden="true">
                {new Date(`${d.day}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short" })}
              </span>
            </li>
          );
        })}
      </ul>
      {dayRows.length > 0 && (
        <Fold stateKey={fundingFoldKey(s.source.id, "tokens-per-day")} label="Tokens per day" meta="by kind, 7 days">
          <ul className="day-split muted" aria-label="Tokens per day, split by kind">
            {dayRows.map((d) => (
              <li key={d.day}>
                <strong>{new Date(`${d.day}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}</strong>: {shortTokens(d.tokens.total)} tokens, {d.runs} run{d.runs === 1 ? "" : "s"}
                <span className="tk-split">{tokenBreakdown(d.tokens)}</span>
              </li>
            ))}
          </ul>
          <span className="muted" style={{ fontSize: 12 }}>
            Counts the runs this account served, cache reads and writes included. Days follow the server's time zone{s.timeZone ? ` (${s.timeZone})` : ""}.
          </span>
        </Fold>
      )}
      {s.notRecorded && s.notRecorded.runs > 0 && <NotRecorded lost={s.notRecorded} sub={sub} />}
    </figure>
  );
}

/** Runs no record ties to an account: kept out of the bars and totals, never counted on the agent's setting (BOS-3385). */
function NotRecorded({ lost, sub }: { lost: { runs: number; tokens: Tokens }; sub: boolean }) {
  return (
    <span className="muted" style={{ fontSize: 12 }}>
      Account not recorded: {lost.runs} run{lost.runs === 1 ? "" : "s"}
      {sub && lost.tokens.total > 0 ? `, ${shortTokens(lost.tokens.total)} tokens` : ""} in the last 7 days, set to pay from this account but not counted above.
    </span>
  );
}

const holdLength = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
};

export const WEEKS_CSV_HEAD = ["week_start", "plan_use_percent", "resets", "spend_usd", "holds", "held_minutes"];

/** One row per week, oldest first (the status lists newest first). Plan use is the highest reading at a reset that week, blank if none. */
export function weeksToCsvRows(weeks: NonNullable<FundingStatus["weeks"]>): Array<Array<string | number>> {
  return [...weeks].reverse().map((w) => [
    w.start.slice(0, 10),
    w.plans.length ? Math.round(Math.max(...w.plans.map((p) => p.peak)) * 100) : "",
    w.plans.reduce((n, p) => n + p.resets, 0),
    (w.spendMicros / 1_000_000).toFixed(2),
    w.holds.length,
    Math.round(w.holds.reduce((n, h) => n + h.ms, 0) / 60_000),
  ]);
}

export function weeksFileName(sourceName: string, now = new Date()): string {
  const slug = sourceName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "source";
  return `funding-${slug}-8-weeks-${now.toISOString().slice(0, 10)}.csv`;
}

/** The last 8 weeks of this source: plan use at each reset, spend, and the times work was held for its quota. */
function Weeks({ s }: { s: FundingStatus }) {
  const weeks = s.weeks ?? [];
  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const hasData = weeks.some((w) => w.plans.length || w.spendMicros > 0 || w.holds.length);
  return (
    <Fold stateKey={fundingFoldKey(s.source.id, "last-8-weeks")} label="Last 8 weeks">
      {!hasData ? (
        <p className="muted" style={{ fontSize: 13 }}>Nothing recorded yet. Each reset, week of spend and hold shows here as it happens.</p>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, margin: "8px 0 0", display: "flex", flexDirection: "column", gap: 10 }}>
          {weeks.map((w) => (
            <li key={w.start} style={{ fontSize: 13 }}>
              <strong>
                {day(w.start)} to {day(w.end)}
              </strong>
              {w.plans.map((p) => (
                <div key={p.window}>
                  {pct(p.peak)}
                  {p.limit ? ` (of ${p.limit.toLocaleString()})` : ""} of {windowLabel(p.window).name}, {p.resets} reset{p.resets === 1 ? "" : "s"}
                </div>
              ))}
              {w.spendMicros > 0 && <div>{usd(w.spendMicros)} spent pay as you go</div>}
              {w.holds.map((h) => (
                <div key={h.startedAt}>
                  Work held for the {windowLabel(h.window).name}: {when(h.startedAt)} to {h.endedAt ? when(h.endedAt) : "now"} ({holdLength(h.ms)})
                </div>
              ))}
              {!w.plans.length && w.spendMicros <= 0 && !w.holds.length && <div className="muted">Nothing recorded</div>}
            </li>
          ))}
        </ul>
      )}
      {hasData && (
        <button type="button" className="btn" style={{ marginTop: 8 }} onClick={() => download(weeksFileName(s.source.name), buildCsv(WEEKS_CSV_HEAD, weeksToCsvRows(weeks)))}>
          Download CSV
        </button>
      )}
    </Fold>
  );
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
/** BOS-4508: the date or bounded range a low-run note is about, so two notes in a week of change never over-claim. */
const lowRange = (since: string, until?: string | null) => {
  const from = when(since);
  const to = until ? when(until) : "";
  return !to || to === from ? `on ${from}` : `from ${from} to ${to}`;
};

/** With no current reading a Google account's allowance is unknown (BOS-3379), so no figure is drawn from an old one. */
const allowanceUnknown = (s: FundingStatus) => s.source.provider === "google" && (s.source.signinState !== "signed_in" || !!s.source.signinStopReason);

const headStyle = { margin: "8px 0 2px", fontSize: 13, fontWeight: 600 } as const;
/** Tenths of a point as the owner reads them: "62%", "4.3%"; a company with a trace of use isn't shown as having none. */
const tenthsText = (n: number) => (n === 0 ? "under 0.1%" : `${n / 10}%`);

/** Each company's part of the plan's own weekly reading (BOS-4674). The parts and the last line add up to the heading. */
function WeekByCompany({ s, w }: { s: FundingStatus; w: NonNullable<FundingStatus["weeklyShares"]>[number] }) {
  const b = planShareBreakdown(w);
  const note =
    w.state === "reset"
      ? "The week has reset since the last reading, so every company starts again. The new figures show after the next run."
      : w.state === "estimated"
        ? `No new reading from ${s.source.provider === "anthropic" ? "Claude" : "the account"} since ${when(w.readAt)}. These figures are estimated from the runs since then.`
        : null;
  return (
    <div data-testid={`funding-week-by-company-${w.window}`}>
      <p style={headStyle}>
        {windowLabel(w.window).name} · {w.total / 10}% used
      </p>
      {note && <p className="muted" style={{ margin: "2px 0", fontSize: 13 }}>{note}</p>}
      <ul className="by-company week-parts">
        {b.parts.map((p) => (
          <li key={p.key}>
            <span>{p.label}</span>
            <span className="mono nowrap">{tenthsText(p.value)}</span>
          </li>
        ))}
        <LeftoverLine id="funding-week-by-company" breakdown={b} format={tenthsText} as="li" />
      </ul>
      {w.learning && w.state !== "reset" && (
        <p className="muted" style={{ margin: "2px 0", fontSize: 13 }}>
          {s.source.provider === "synthetic" ? "Small use outside Boss Man can't be told apart on this plan, so it may be counted under a company." : "Too few readings so far to tell small use outside Boss Man apart, so it may be counted under a company."}
        </p>
      )}
    </div>
  );
}

/**
 * Who used this source. A subscription: each company's part of the plan's week, then the last 7 days' tokens, a different
 * period, so each has its own heading. A paid source: the last 7 days' money.
 */
function ByCompany({ s }: { s: FundingStatus }) {
  const rows = s.byCompany ?? [];
  const weeks = allowanceUnknown(s) ? [] : (s.weeklyShares ?? []).filter((w) => w.total > 0 || w.state === "reset");
  if (!rows.length && !weeks.length) return null;
  const sub = s.source.kind === "subscription";
  // BOS-3472: against the source's 7-day total (the same window and rows as "Who used it"), so a gap shows as "Not itemised".
  const b = byCompanyBreakdown(rows, sub, s.whoUsedIt);
  const boss = b.parts.find((p) => p.key === "bossCalls");
  // Every company listed under either heading, once each; a deleted one has no id.
  const listed = new Set([...rows, ...weeks.flatMap((w) => w.parts)].flatMap((r) => r.companyId ?? [])).size;
  return (
    <Fold stateKey={fundingFoldKey(s.source.id, "by-company")} label="By company" meta={listed ? `${listed} ${listed === 1 ? "company" : "companies"}` : null}>
      {weeks.map((w) => (
        <WeekByCompany key={w.window} s={s} w={w} />
      ))}
      {weeks.length > 0 && rows.length > 0 && <p style={headStyle}>Last 7 days</p>}
      <ul className="by-company">
        {rows.map((r) => (
          <li key={r.companyId}>
            <span>{r.name}</span>
            <span className="mono nowrap">
              {sub ? `${shortTokens(r.tokens.total)} tokens` : usd(r.costMicros)} · {r.runs} run{r.runs === 1 ? "" : "s"}
            </span>
            <TokenSplit t={r.tokens} />
          </li>
        ))}
        {boss && (
          <li data-testid="funding-by-company-boss">
            <span>{boss.label}</span>
            <span className="mono nowrap">{shortTokens(boss.value)} tokens</span>
          </li>
        )}
        <LeftoverLine id="funding-by-company" breakdown={b} format={sub ? (n) => `${shortTokens(n)} tokens` : usd} as="li" />
      </ul>
    </Fold>
  );
}

/** "Who used it, last 7 days": top agents and the split by project, each with tokens, spend and share (BOS-2442). */
function WhoUsedIt({ s }: { s: FundingStatus }) {
  const w = s.whoUsedIt;
  if (!w) return null;
  type Row = { name: string; tokens: Tokens; costMicros: number; share: number; engagement?: boolean; company?: string | null };
  const line = (r: Row, key: string) => (
    <li key={key}>
      {/* BOS-3472: a long name with no break point (seen at 390 px in the render test) wraps instead of pushing the figures off the card. */}
      <span style={{ overflowWrap: "anywhere" }}>
        {r.name}
        {r.company ? <span className="muted"> · {r.company}</span> : null}
        {r.engagement ? <span className="muted"> (engagement work, charged here)</span> : null}
      </span>{" "}
      <span className="mono nowrap">
        {[w.totalTokens.total > 0 ? `${shortTokens(r.tokens.total)} tokens` : null, w.totalMicros > 0 ? usd(r.costMicros) : null, pct(r.share)].filter(Boolean).join(" · ")}
      </span>
      <TokenSplit t={r.tokens} />
    </li>
  );
  // BOS-3472: each split against the source's total through its TOTALS_CARDS builder, so what no agent or project holds
  // (a cost row with no run) shows as "Not itemised" with its share, and the shares on screen add up to 100%.
  const plain = (n: number) => (w.totalMicros > 0 ? usd(n) : `${shortTokens(n)} tokens`);
  const basis = (n: number) => `${plain(n)} · ${pct(n / (w.totalMicros > 0 ? w.totalMicros : w.totalTokens.total))}`;
  const list = (title: string, by: "agents" | "projects", rows: Row[], others: { tokens: Tokens; costMicros: number; share: number; count: number } | null | undefined) => (
    <div>
      <span className="muted">{title}</span>
      <ul className="who-rows">
        {rows.map((r, i) => line(r, `${i}`))}
        {others && line({ name: `Everyone else (${others.count})`, ...others }, "others")}
        <LeftoverLine id={`who-used-${by}`} breakdown={whoUsedItBreakdown(w, by)} format={basis} plainFormat={plain} as="li" />
      </ul>
    </div>
  );
  // A run with tokens and no cost row (an unpriced model) is counted by the card's day bars but not by this cost-row
  // split, so it must not read as "Not used" while the chart above shows runs (BOS-3377): say the cost was not counted.
  const runsThisWeek = s.daily.reduce((n, d) => n + d.runs, 0);
  return (
    <Fold stateKey={fundingFoldKey(s.source.id, "who-used-it")} label="Who used it" meta="last 7 days">
      {w.totalTokens.total <= 0 && w.totalMicros <= 0 ? (
        runsThisWeek > 0 ? (
          <span className="muted">
            {runsThisWeek} run{runsThisWeek === 1 ? "" : "s"} in the last 7 days, but no cost counted for {runsThisWeek === 1 ? "it" : "them"}: Boss Man has no price for the model yet.
          </span>
        ) : (
          <span className="muted">Not used in the last 7 days</span>
        )
      ) : (
        <>
          <span className="muted">Shares are of {w.totalMicros > 0 ? "spend" : "tokens"}.</span>
          {(w.bossCalls?.length ?? 0) > 0 && (
            <div>
              <span className="muted">Boss Man itself (not an agent run)</span>
              <span className="muted" style={{ display: "block", fontSize: 12 }}>
                {ownerTerm("boss-man-itself")?.meaning}
              </span>
              <ul className="who-rows">
                {w.bossCalls!.map((r) => (
                  <li key={r.caller}>
                    <span>{r.label}</span>
                    <span className="mono nowrap">
                      {[w.totalTokens.total > 0 ? `${shortTokens(r.tokens.total)} tokens` : null, w.totalMicros > 0 ? usd(r.costMicros) : null, pct(r.share)].filter(Boolean).join(" · ")}
                    </span>
                    <TokenSplit t={r.tokens} />
                  </li>
                ))}
              </ul>
            </div>
          )}
          {list("Top agents", "agents", w.agents, w.agentsOthers)}
          {list("By project", "projects", w.projects, w.projectsOthers)}
        </>
      )}
    </Fold>
  );
}

/** "3 min ago", "2h ago", "4d ago": how old a cached reading is, in age.ts's words. */
const ago = (seconds: number | null) => (seconds === null ? "" : ageLabel(seconds * 1000));

/** "in 3 days", "in 5 hours": how long until the plan renews. */
const until = (iso: string) => {
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "now";
  if (ms < 3_600_000) return `in ${Math.round(ms / 60_000)} min`;
  if (ms < 86_400_000) return `in ${Math.round(ms / 3_600_000)} hours`;
  return `in ${Math.round(ms / 86_400_000)} days`;
};

/** The readings inside this period (the same renewal), oldest first: used counts over time. */
function Trend({ q }: { q: NonNullable<FundingStatus["providerQuota"]> }) {
  const rows = q.history.filter((h) => (h.renewsAt ?? "") === (q.renewsAt ?? "")).slice().reverse();
  if (rows.length < 2) return null;
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const step = last.used - first.used;
  return (
    <span className="muted" style={{ fontSize: 12 }}>
      This period: {rows.length} readings, {first.used.toLocaleString()} → {last.used.toLocaleString()} ({step >= 0 ? "+" : ""}
      {step.toLocaleString()} since {ago(Math.round((Date.now() - new Date(first.takenAt).getTime()) / 1000))})
    </span>
  );
}

/** The hold controls for a subscription: threshold, extra usage and which windows count (BOS-227). */
function QuotaSettings({ s }: { s: FundingStatus }) {
  // Kept as typed while editing (BOS-3679): the box never snaps, steps or refills on a keystroke. The server takes any
  // whole percent from 80 to 100, checked on Save and said next to the box instead of silently replacing the value.
  const [holdAtText, setHoldAtText] = useState(String(Math.round((s.source.quotaHoldAt ?? 0.95) * 100)));
  const holdAt = Number(holdAtText);
  const holdAtOk = holdAtText.trim() !== "" && Number.isInteger(holdAt) && holdAt >= 80 && holdAt <= 100;
  const holdAtProblem = holdAtText.trim() === "" ? "Type a percentage from 80 to 100." : !Number.isInteger(holdAt) ? "Use a whole number from 80 to 100." : holdAt < 80 || holdAt > 100 ? "Use a whole number from 80 to 100." : null;
  const [overage, setOverage] = useState<"pause" | "urgent" | "all">(s.source.quotaOverage ?? "pause");
  const [off, setOff] = useState<string[]>(s.source.quotaDisabledWindows ?? []);
  const claude = s.source.provider === "anthropic";
  const synthetic = s.source.provider === "synthetic";
  const google = s.source.provider === "google";
  const [rank, setRank] = useState<string>(s.source.fallbackRank ? String(s.source.fallbackRank) : "");
  // Kept as typed and checked on Save (BOS-3679): empty means "keep this account out of the list", a whole number from
  // 1 to 10 is a place in the order, and anything else is said next to the box instead of quietly saving as no rank.
  const rankNum = readNumber(rank);
  const rankOk = rank.trim() === "" || (rankNum !== undefined && Number.isInteger(rankNum) && rankNum >= 1 && rankNum <= 10);
  const rankProblem = rank.trim() === "" || rankOk ? null : "Use a whole number from 1 to 10, or leave it empty to take this account out of the list.";
  const [secretId, setSecretId] = useState<string>(s.source.secretId ?? "");
  const tokens = usePoll((signal) => (claude ? api<Array<{ id: string; name: string; kind: string }>>("/api/secrets", { signal }) : Promise.resolve([])), 60_000, "secrets-for-funding");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The values as last saved (BOS-4144): anything different keeps the Hold settings fold open.
  const [savedValue, setSavedValue] = useState(() => JSON.stringify([String(Math.round((s.source.quotaHoldAt ?? 0.95) * 100)), s.source.quotaOverage ?? "pause", s.source.quotaDisabledWindows ?? [], s.source.fallbackRank ? String(s.source.fallbackRank) : "", s.source.secretId ?? ""]));
  const rawWindows = s.windowsSeen ?? s.quota.map((q) => q.window);
  const windows = google ? [...rawWindows].sort(compareAgyWindowKeys) : rawWindows;
  const save = async () => {
    setError(null);
    if (!holdAtOk || !rankOk) return;
    try {
      await api(`/api/funding-sources/${s.source.id}`, { method: "PATCH", body: { quotaHoldAt: holdAt / 100, quotaOverage: overage, quotaDisabledWindows: off, ...(claude ? { fallbackRank: rank.trim() === "" ? null : Math.round(rankNum as number), secretId: secretId || undefined } : {}) } });
      setSaved(true);
      setSavedValue(JSON.stringify([holdAtText, overage, off, rank, secretId]));
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const toggle = (w: string, on: boolean) => setOff((cur) => (on ? cur.filter((x) => x !== w) : [...cur, w]));
  // The form's own unsaved state, kept only so the fold stays open while it holds a change or a problem (BOS-4144,
  // design BOS-4131 section 5): a keystroke on any control changes what a Save would write.
  const dirty = !holdAtOk || !rankOk || JSON.stringify([holdAtText, overage, off, rank, secretId]) !== savedValue;
  const holdAtShown = holdAtOk ? holdAt : Math.round((s.source.quotaHoldAt ?? 0.95) * 100);
  const rankShown = rankOk ? (rank.trim() === "" ? null : Math.round(rankNum as number)) : (s.source.fallbackRank ?? null);
  return (
    <Fold stateKey={fundingFoldKey(s.source.id, "hold-settings")} label="Hold settings" meta={holdSummary(s, overage, claude, google, holdAtShown, off, rankShown)} forceOpen={dirty || !!error}>
      <span style={{ fontWeight: 600, fontSize: 13 }}>When the subscription is nearly used up</span>
      {/* Each label sits above its control: side by side they crush the label and push the select out of the card. */}
      <label className="field-stack">
        <span>Hold routine work at (80–100)</span>
        <span className="field-inline">
          <NumberField aria-label="Hold routine work at this percentage" value={holdAtText} onChange={setHoldAtText} style={{ width: 96 }} aria-invalid={holdAtProblem ? true : undefined} aria-describedby={holdAtProblem ? "hold-at-error" : undefined} />
          <span>%</span>
        </span>
        {holdAtProblem && (
          <span id="hold-at-error" role="alert" className="error" style={{ fontSize: 12 }}>
            {holdAtProblem}
          </span>
        )}
      </label>
      {/* The same setting as Claude's extra usage (BOS-227): Synthetic spends paid top-up credit once the weekly allowance is used (BOS-934). */}
      {/* BOS-3379: a Google subscription never runs on Google's paid AI credits, so it has no extra-usage choice. */}
      {google ? (
        <span className="muted" style={{ fontSize: 12 }}>
          {GOOGLE_NO_CREDITS}
        </span>
      ) : (
      <label className="field-stack">
        <span>{synthetic ? "I have top-up credit" : "I have extra usage"}</span>
        <select aria-label={synthetic ? "Top-up credit" : "Extra usage"} className="fill" value={overage} onChange={(e) => setOverage(e.target.value as "pause" | "urgent" | "all")}>
          <option value="pause">Hold everything at the limit (urgent tickets run until then)</option>
          <option value="urgent">{synthetic ? "Keep urgent work running on top-up credit" : "Keep urgent work running past the limit"}</option>
          <option value="all">{synthetic ? "Keep all work running on top-up credit" : "Keep all work running"}</option>
        </select>
      </label>
      )}
      {!google && (synthetic || overage !== "pause") && (
      <span className="muted" style={{ fontSize: 12 }}>
        {synthetic
          ? overage === "pause"
            ? `Routine work is held at ${holdAt}% of the weekly allowance and nothing spends top-up credit, except chats and reviews, which always run. Use this if the account has no top-up credit.`
            : overage === "urgent"
              ? `Routine work is held at ${holdAt}%. Urgent tickets, chats and reviews carry on past the weekly allowance, paid from your Synthetic top-up credit.`
              : "Nothing is held: once the weekly allowance is used, Synthetic pays for all work from your top-up credit. You get one note a week when that starts."
          : "Extra usage is billed by Anthropic. Boss Man can't see the balance, so set a spending limit in your Claude account."}
        {synthetic && overage !== "pause" ? " Synthetic doesn't report the balance, so Boss Man can't stop before it runs out; check it at synthetic.new." : null}
      </span>
      )}
      {windows.length > 0 && (
        <fieldset style={{ border: 0, margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4 }}>
          <legend className="muted" style={{ fontSize: 12 }}>
            Which limits can trigger the hold
          </legend>
          {windows.map((w) => {
            const latest = s.quota.find((q) => q.window === w);
            const reset = latest ? (google ? agyRealResetDate(latest.resetsAt) : latest.resetsAt ? new Date(latest.resetsAt) : null) : null;
            return (
              <label key={w} className="window-hold">
                <input type="checkbox" checked={!off.includes(w)} onChange={(e) => toggle(w, e.target.checked)} />
                <span>
                  {windowLabel(w).name} <span className="mono">({w})</span>
                </span>
                {latest && <span className="mono muted pct">{pct(windowHasReset(reset, new Date()) ? 0 : latest.utilization)}</span>}
              </label>
            );
          })}
          <span className="muted" style={{ fontSize: 12 }}>
            {s.source.provider === "synthetic"
              ? "These come from Synthetic's own usage reading, checked every 5 minutes. Infinite-mode agents are never held."
              : google
                ? "These come from Google's own usage report, read on the runner every 10 minutes. An agent is held by its own model's limits. A model Boss Man can't match to a limit in the report is held by all of them."
                : "These names come from Claude Code and aren't documented, so Boss Man doesn't guess what each one means."}
          </span>
        </fieldset>
      )}
      {claude && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span style={{ fontWeight: 600, fontSize: 13 }}>Switch between Claude accounts</span>
          <label className="field-stack">
            <span>Order (1 is used first; leave empty to keep this account out of the list)</span>
            <NumberField aria-label="Claude account order" value={rank} onChange={setRank} style={{ width: 96 }} aria-invalid={rankProblem ? true : undefined} aria-describedby={rankProblem ? "claude-order-error" : undefined} />
            <NumberFieldProblem id="claude-order-error" problem={rankProblem} />
          </label>
          <label className="field-stack">
            <span>Login for this account</span>
            <select aria-label="Claude account login" className="fill" value={secretId} onChange={(e) => setSecretId(e.target.value)}>
              <option value="">The company's own Claude token (Settings, Secrets)</option>
              {(tokens.data ?? []).filter((t) => t.kind === "claude_oauth_token").map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          </label>
          <Fold stateKey={fundingFoldKey(s.source.id, "switching")} label="How switching works">
            <span className="muted" style={{ fontSize: 12 }}>
              When an account in the list reaches its hold level, new runs go to the next one with room, and back again once the first resets. Runs already going finish where they started. Add each plan's token first under Settings, Secrets (Add secret, kind Claude setup-token), then create a Claude subscription source here for it.
            </span>
          </Fold>
        </div>
      )}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" className="btn" onClick={() => void save()} disabled={!holdAtOk || !rankOk}>
          Save
        </button>
        {saved && <span className="muted" style={{ fontSize: 12 }}>Saved.</span>}
        {error && <span className="error" style={{ fontSize: 12 }}>{error}</span>}
      </div>
    </Fold>
  );
}

/** Hold settings, in the words the design note sets (BOS-4131 4.2), so the closed line still says what is set. */
function holdSummary(
  s: FundingStatus,
  overage: "pause" | "urgent" | "all",
  claude: boolean,
  google: boolean,
  holdAtPct: number,
  disabledWindows: string[],
  fallbackRank: number | null,
): string {
  // BOS-4715: with no key to read the quota with, the hold can't act, so the closed line must not say it does.
  const held = !s.providerQuota?.noKey ? `Held at ${holdAtPct}%` : overage === "all" ? "Nothing is held" : `Off until a key is picked, then held at ${holdAtPct}%`;
  // A Google subscription always holds, so it has no extra-usage choice (BOS-3379).
  if (google) return `${held} · everything held at the limit`;
  const extra = overage === "pause" ? "everything held at the limit" : overage === "urgent" ? (s.source.provider === "synthetic" ? "urgent work keeps running on top-up credit" : "urgent work keeps running") : s.source.provider === "synthetic" ? "all work keeps running on top-up credit" : "all work keeps running";
  const windows = s.windowsSeen ?? s.quota.map((q) => q.window);
  const on = windows.filter((w) => !disabledWindows.includes(w)).length;
  const limits = windows.length ? ` · ${on} of ${windows.length} limit${windows.length === 1 ? "" : "s"}` : "";
  const order = claude ? (fallbackRank ? ` · ${ordinal(fallbackRank)} in the switch order` : " · not in the switch order") : "";
  return `${held} · ${extra}${limits}${order}`;
}

/**
 * Synthetic's own reading; an unreadable one is unknown, never an error. The plan spends its weekly
 * credits, so that is what the bar shows when Synthetic reports them (BOS-260); the old request
 * window is shown only when there is nothing weekly, and always labelled as that, never as usage.
 * BOS-4144 (design BOS-4131 4.3): the figure, bar, renewal and checked warning stay in view; the
 * explanations, trend and top-up note live in the card's one bottom "How these figures are counted" fold.
 */
function ProviderQuotaBlock({ q, source }: { q: NonNullable<FundingStatus["providerQuota"]>; source: FundingSource }) {
  // BOS-4715: with no single key to read it with, nobody asked Synthetic. The missing hold is what the owner needs to know.
  if (q.noKey) {
    const holds = source.kind === "subscription" && source.quotaOverage !== "all";
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }} data-testid="quota-no-key">
        <span className="card-warning" role="status">
          <span>
            {holds ? `The ${Math.round((source.quotaHoldAt ?? 0.95) * 100)}% hold and the usage warnings are off until you pick a key.` : "The usage warnings are off until you pick a key."}
          </span>
        </span>
        <span className="muted">Quota unknown: {q.noKey}.</span>
        <span className="muted">
          To pick one: Settings → Funding → Funding sources, press Edit beside {source.name}, choose a key under "Synthetic account key" and press Save.
        </span>
      </div>
    );
  }
  if (q.used === null || q.limit === null)
    return <span className="muted">Quota unknown: Synthetic's quota service couldn't be reached and there's no earlier reading yet.</span>;
  const fraction = q.limit > 0 ? q.used / q.limit : 0;
  const weekly = (q.measure ?? "requests") === "weekly";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
        <span>{weekly ? "Weekly credits" : "Requests this period"}</span>
        <span className="mono" style={{ color: fraction >= 0.8 ? "var(--amber-ink)" : undefined }}>
          {weekly ? `${pct(fraction)} used · ${100 - Math.round(fraction * 100)}% left` : `${q.used.toLocaleString()} of ${q.limit.toLocaleString()} · ${pct(fraction)}`}
        </span>
      </div>
      <div className={`bar${fraction >= 0.8 ? " warn" : ""}`} aria-hidden="true">
        <span style={{ width: pct(Math.min(1, fraction)) }} />
      </div>
      {q.renewsAt && (
        <span className="muted" style={{ fontSize: 12 }}>
          Renews {when(q.renewsAt)} ({until(q.renewsAt)})
        </span>
      )}
      <span className="muted" style={{ fontSize: 12 }}>
        Checked {ago(q.ageSeconds)}{q.warned.length ? ` · you've been warned at ${q.warned.join("% and ")}%` : ""}
      </span>
    </div>
  );
}

/** Synthetic's folded notes (design BOS-4131 4.3): rendered inside the card's single "How these figures are counted" fold. */
function ProviderQuotaNotes({ q }: { q: NonNullable<FundingStatus["providerQuota"]> }) {
  const weekly = (q.measure ?? "requests") === "weekly";
  return (
    <>
      {weekly ? (
        <span className="muted" style={{ fontSize: 12 }}>
          Credits come back 2% at a time. Boss Man started reading weekly credits on 31 Oct; earlier readings in this list were the old request count.
        </span>
      ) : (
        <span className="muted" style={{ fontSize: 12 }}>
          This is Synthetic's request window, which the weekly plan often doesn't use. Synthetic's API doesn't report weekly credits for this account, so this isn't total usage.
        </span>
      )}
      <Trend q={q} />
      {/* api.synthetic.new has no balance field or route (checked 9 Nov 2026, BOS-934), so this can only say so. */}
      <span className="muted" style={{ fontSize: 12 }}>
        Top-up credit: not shown. Synthetic's API doesn't report the balance; see it at synthetic.new. Whether work uses it is your choice under "I have top-up credit" below.
      </span>
    </>
  );
}

/**
 * A Google subscription (BOS-3379): its sign-in to Google's own agy tool on the runner, and the limits Google's terms
 * set. The sign-in happens in agy itself: Boss Man shows Google's link and passes the code Google shows straight to
 * agy, keeping neither. What is left of the allowance shows below as this card's windows.
 */
export function GoogleAccount({ source, startLink = null }: { source: FundingSource; startLink?: { url: string; expiresAt: string } | null }) {
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(startLink);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [state, setState] = useState(source.signinState ?? null);
  // BOS-4616: the runner isn't starting Google's tool, and why. The sign-in state beside it stays what it last was.
  const [stop, setStop] = useState(source.signinStopReason ?? null);
  // The company whose runner gave the link: the code goes back to that same agy (each company's runner signs in on its own).
  const [linkCompany, setLinkCompany] = useState<string | null>(null);
  type Reply = { signedIn?: boolean | "unknown"; stopped?: { reason: string }; url?: string; expiresAt?: string; companyId?: string };
  const call = async (what: string, path: string, body: object, done: (r: Reply) => string | null) => {
    setBusy(what);
    setMessage(null);
    try {
      const r = await api<Reply>(`/api/funding-sources/${source.id}/google/${path}`, { method: "POST", body });
      if (r.signedIn !== undefined) setStop(r.stopped?.reason ?? null);
      if (r.signedIn !== undefined && !r.stopped) setState(r.signedIn === true ? "signed_in" : r.signedIn === false ? "signed_out" : "unknown");
      const text = done(r);
      if (text) setMessage({ ok: true, text });
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };
  const start = () =>
    call("start", "signin", {}, (r) => {
      setLink(r.url && r.expiresAt ? { url: r.url, expiresAt: r.expiresAt } : null);
      setLinkCompany(r.companyId ?? null);
      setCode("");
      return null;
    });
  const send = () =>
    call("code", "code", linkCompany ? { code, companyId: linkCompany } : { code }, (r) => {
      setCode("");
      setLink(null);
      return r.signedIn === true ? "Signed in. Google agents can start now." : r.signedIn === false ? "Google didn't accept that code. Press Get a new link and try again." : "Sent, but the runner couldn't confirm the sign-in yet. Press Check now in a minute.";
    });
  const stateText =
    state === "signed_in"
      ? "Signed in on the runner"
      : state === "signed_out"
        ? "Not signed in: Google agents are waiting"
        : state === "unknown"
          ? stop
            ? "Sign-in not checked"
            : "Sign-in unknown: the runner couldn't read Google's answer"
          : "Not signed in yet";
  return (
    <div className="google-account" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span className="pill" style={{ fontSize: 12, color: state === "signed_in" ? undefined : "var(--amber-ink)" }}>
          {stateText}
        </span>
        {source.signinCheckedAt && <span className="muted" style={{ fontSize: 12 }}>Checked {when(source.signinCheckedAt)}</span>}
      </div>
      {stop && (
        <span className="card-warning" role="status">
          <span>
            {stop} <strong>Signing in again doesn't help.</strong>
          </span>
        </span>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn small" disabled={!!busy} onClick={() => void start()}>
          {busy === "start" ? "Starting…" : link ? "Get a new link" : "Sign in to Google"}
        </button>
        {state === "signed_in" && (
          <button type="button" className="btn small" disabled={!!busy} onClick={() => void call("signout", "signout", {}, () => "Signed out. Google agents wait until you sign in again.")}>
            Sign out of Google
          </button>
        )}
        <button type="button" className="btn small" disabled={!!busy} onClick={() => void call("check", "check", {}, () => null)}>
          Check now
        </button>
      </div>
      {busy === "start" && <span className="muted" style={{ fontSize: 12 }}>The first sign-in downloads Google's agy tool to the runner first (about a minute).</span>}
      {link && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span style={{ fontSize: 13 }}>
            1. Open{" "}
            <a href={link.url} target="_blank" rel="noreferrer">
              Google's sign-in page
            </a>{" "}
            on any device and sign in with your personal Google Account. 2. Paste the code Google shows here. The link works until {when(link.expiresAt)}.
          </span>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}
          >
            <div className="field" style={{ flex: "1 1 220px" }}>
              <label htmlFor={`google-code-${source.id}`}>Code from Google</label>
              <input id={`google-code-${source.id}`} autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} />
            </div>
            <button type="submit" className="btn small primary" disabled={!!busy || !code.trim()}>
              {busy === "code" ? "Sending…" : "Send code"}
            </button>
          </form>
        </div>
      )}
      {message && (
        <span className={message.ok ? "muted" : "error"} role={message.ok ? "status" : "alert"} style={{ fontSize: 12 }}>
          {message.text}
        </span>
      )}
      {/* Security round 1 (B2): agy must read its own sign-in. BOS-4549: with the agent fence on, the runner keeps an agent's
          commands and file tools from it, but for a swapped link at the right moment; with it off, commands can read it. The
          card says both, since each runner may differ. Scopes read from
          agy 1.5.23's own sign-in link on 4 Dec 2026: cloud-platform and offline access, among others. BOS-4144: the
          warning stays one line with the "!" mark; the rest of it and Google's terms fold under "About this sign-in",
          which opens by itself until Google is signed in (design BOS-4131 section 4.1). */}
      <span className="card-warning">
        <span>
          <strong>With the agent fence off, agents on Google models can read this sign-in.</strong> Use a Google Account you keep only for this.
        </span>
      </span>
      <Fold stateKey={fundingFoldKey(source.id, "about-signin")} label="About this sign-in" meta="why, and Google's terms" forceOpen={state !== "signed_in" || !!link}>
        <span style={{ fontSize: 12 }}>
          Google's tool needs it on the runner. With the agent fence on (Settings → Permissions), Boss Man keeps an agent's commands and file tools away from it, though an agent that tried on purpose might still find a way. With the fence off, an agent can read it, and could use it from elsewhere. It reaches more than Gemini: Google's tool asks for access to the account's Google Cloud projects. Sign in with a Google Account you keep only for this, with no Cloud projects or billing on it.
        </span>
        <span className="muted" style={{ fontSize: 12 }}>
          Agents on this subscription run through Google's own Antigravity tool on your runner, as Google's terms allow; the sign-in stays there and never reaches Boss Man's server. Use a personal Google Account (not Workspace), for your own subscription only. Google uses these conversations to improve its products unless you turn that off in Antigravity's settings (where exactly: not yet confirmed). Boss Man's own model calls stay on your other funding sources.
        </span>
      </Fold>
    </div>
  );
}

/**
 * The card's last-7-day token figure and its four kinds through the card's TOTALS_CARDS builder (BOS-3472).
 * A server total the four kinds don't cover shows as "Not itemised"; the breakdown itself folds into "How these
 * figures are counted" (BOS-4144, design BOS-4131 4.2).
 */
function cardTokenFigure(s: FundingStatus) {
  const b = fundingTokensBreakdown(s.daily, s.notRecorded);
  const kind = (k: string) => b.parts.find((p) => p.key === k)?.value ?? 0;
  const total: Tokens = { total: b.total, input: kind("input"), output: kind("output"), cacheRead: kind("cacheRead"), cacheWrite: kind("cacheWrite") };
  return { b, total };
}

/**
 * The card's token figure for the last 7 days: all four kinds added up (BOS-3425), so it can be checked against the
 * plan's usage % and list price. Runs the account served and runs no record ties to it (said apart) are added; the chart
 * and the by-company totals show the same runs, so the figures agree. BOS-4144: the breakdown folds into the card's
 * "How these figures are counted" (design BOS-4131 4.2), so only the total stays in view here.
 */
function CardTokens({ s }: { s: FundingStatus }) {
  const { total } = cardTokenFigure(s);
  const lost = s.notRecorded && s.notRecorded.runs > 0 ? s.notRecorded : null;
  if (total.total <= 0 && !lost) return null;
  const runs = s.daily.reduce((n, d) => n + d.runs, 0);
  return (
    <div className="card-tokens" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: 15 }}>
        <strong>{tokensFull(total.total)}</strong> tokens in the last 7 days{s.source.provider === "google" ? " across all models" : ""}
        {runs > 0 ? <span className="muted"> · {runs.toLocaleString()} run{runs === 1 ? "" : "s"}</span> : null}
      </span>
      {s.source.provider === "google" && s.byGroup && s.byGroup.length > 0 && (
        <span className="muted" style={{ fontSize: 12 }}>
          By model group: {s.byGroup.map((g) => `${g.label}: ${shortTokens(g.tokens.total)} tokens (${g.runs.toLocaleString()} run${g.runs === 1 ? "" : "s"})`).join(" · ")}
        </span>
      )}
      {lost && <NotRecorded lost={lost} sub={s.source.kind === "subscription"} />}
    </div>
  );
}

/** The provider's own name for its usage figure (BOS-3337): "OpenRouter says: $x used". */
const providerName = (p: string) => (p === "openrouter" ? "OpenRouter" : p.charAt(0).toUpperCase() + p.slice(1));

/** "Sat 22:00": a reset time, short, for the shares block (DR-099, BOS-4677). */
const resetShort = (iso: string | null) => {
  if (!iso) return "the reset";
  const d = new Date(iso);
  return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })}`;
};
/** "07:10 today", "07:10 yesterday", else "Wed 23 Dec, 07:10": when a reading was taken (DR-099 state 6). */
const readingWhen = (iso: string) => {
  const d = new Date(iso);
  const now = new Date();
  const day = (x: Date) => x.toLocaleDateString(undefined, { year: "numeric", month: "2-digit", day: "2-digit" });
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  if (day(d) === day(now)) return `${time} today`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day(d) === day(yesterday)) return `${time} yesterday`;
  return when(iso);
};
type SharesWeek = NonNullable<FundingStatus["weeklyShares"]>[number];
type SharesMeter = SharesWeek & { steps: ShareStep[]; weekLeft: number };
type RowStanding = ShareStanding & Partial<Pick<CompanyStanding, "held" | "inside">>;
type ShareRow = { key: string; name: string; companyIds: string[]; together: boolean; percent: number; standing: RowStanding };

/** A weekly meter's hourly stretches, for shareLending (the hold's own rule). */
function sharesMeters(s: FundingStatus): SharesMeter[] {
  return (s.weeklyShares ?? []).filter((w): w is SharesMeter => Array.isArray(w.steps) && typeof w.weekLeft === "number");
}
/** The fullest weekly meter is shown by name; any others fold away (DR-099 question 7). */
function pickSharesMeter(s: FundingStatus): { main: SharesMeter; others: SharesMeter[] } | null {
  const meters = sharesMeters(s);
  if (!meters.length) return null;
  const sorted = [...meters].sort((a, b) => b.total - a.total || (a.window === "seven_day" ? -1 : b.window === "seven_day" ? 1 : a.window.localeCompare(b.window)));
  return { main: sorted[0]!, others: sorted.slice(1) };
}
/**
 * Standings from the shared rule the hold uses: no separate arithmetic on the page. For saved shares the server's
 * `standing` already holds used, kept and whether work is held (BOS-4676), so the card takes them as they are.
 * Only while the saved view matches the server's: after a Save the server's `standing` is for the old shares until
 * the status reloads, so the card works the new shares out with shareLending just as the hold does.
 */
function shareStandings(
  s: FundingStatus,
  view: FundingSharesView,
  lending: boolean,
  percents: Record<string, number>,
  meter: SharesMeter,
  useServerStanding = false,
): { companies: Record<string, RowStanding>; spare: number } {
  if (useServerStanding && meter.standing) return { companies: meter.standing, spare: 0 };
  return shareLending({
    holdAt: Math.round((s.source.quotaHoldAt ?? 0.95) * 100),
    lending,
    shares: percents,
    companies: [...view.shares, ...view.noShare].map((c) => c.companyId),
    steps: meter.steps,
    weekLeft: meter.weekLeft,
  });
}
const savedPercents = (view: FundingSharesView) => Object.fromEntries(view.shares.map((c) => [c.companyId, c.percent]));
function shareRows(view: FundingSharesView, result: { companies: Record<string, RowStanding> }): ShareRow[] {
  const rows: ShareRow[] = [];
  for (const c of view.shares) {
    const standing = result.companies[c.companyId];
    if (standing) rows.push({ key: c.companyId, name: c.name, companyIds: [c.companyId], together: false, percent: c.percent, standing });
  }
  if (view.noShare.length) {
    const standing = result.companies[view.noShare[0]!.companyId];
    if (standing) {
      rows.push({
        key: "no-share",
        name: `Companies with no share (${view.noShare.length})`,
        companyIds: view.noShare.map((c) => c.companyId),
        together: true,
        percent: Math.max(0, 100 - view.total),
        standing,
      });
    }
  }
  return rows;
}
/** Borrowing or held companies come first; with more than five companies the rest fold (DR-099 question 7). */
function orderShareRows(rows: ShareRow[]): ShareRow[] {
  const priority = (r: ShareRow) => (r.standing.why === "borrowing" || !r.standing.mayStart ? 0 : 1);
  return rows.map((r, i) => ({ r, i })).sort((a, b) => priority(a.r) - priority(b.r) || a.i - b.i).map((x) => x.r);
}

/**
 * "Shares between companies" on a subscription's card (DR-099, BOS-4677; design BOS-4672): saved shares per company,
 * the lending switch, and the week's figures from shareLending - the same rule the hold uses. Shown for a Claude
 * subscription (weekly reset, known prices) with two or more companies, or one company that still holds a saved share
 * (the hold still applies to it; other plans wait for BOS-4678).
 */
function SharesBlock({ s, onSaved }: { s: FundingStatus; onSaved?: () => void }) {
  const saved = s.shares ?? null;
  const serverKey = JSON.stringify(saved);
  const [override, setOverride] = useState<FundingSharesView | null>(null);
  const savedKeyRef = useRef<string>("");
  useEffect(() => {
    if (!override) return;
    // Drop the local Save answer once the server has it, or when a newer server answer arrives (another tab's save).
    if (JSON.stringify(override) === serverKey || serverKey !== savedKeyRef.current) setOverride(null);
  }, [override, serverKey]);
  const view = override ?? saved;
  const useServerStanding = view === saved;
  const [mode, setMode] = useState<"view" | "edit">("view");
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [lend, setLend] = useState(saved?.lending ?? true);
  const [foldOpen, setFoldOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const actionRef = useRef<HTMLButtonElement>(null);
  const refocusRef = useRef(false);
  useEffect(() => {
    if (mode === "view" && refocusRef.current) {
      refocusRef.current = false;
      actionRef.current?.focus();
    }
  }, [mode, view]);

  if (!view || s.source.kind !== "subscription" || s.source.provider !== "anthropic") return null;
  const all = [
    ...view.shares.map((c) => ({ companyId: c.companyId, name: c.name, saved: c.percent })),
    ...view.noShare.map((c) => ({ companyId: c.companyId, name: c.name, saved: 0 })),
  ];
  if (all.length < 2 && view.shares.length === 0) return null;

  const meter = pickSharesMeter(s);
  const main = meter?.main ?? null;
  const reset = resetShort(main ? (main.weekEndsAt ?? main.resetsAt) : null);
  const windowOff = (window: string) => (s.source.quotaDisabledWindows ?? []).includes(window);
  const disabledWindow = !!main && windowOff(main.window);

  const startEdit = () => {
    const next: Record<string, string> = {};
    for (const c of all) next[c.companyId] = c.saved > 0 ? String(c.saved) : "";
    setRaw(next);
    setLend(view.lending);
    setFoldOpen(false);
    setError(null);
    setMode("edit");
  };
  const cancelEdit = () => {
    setError(null);
    refocusRef.current = true;
    setMode("view");
  };

  /* ---------- editing ---------- */
  const parsed: Record<string, { percent?: number; problem?: string }> = {};
  const proposed: Record<string, number> = {};
  let total = 0;
  let anyProblem = false;
  if (mode === "edit") {
    for (const c of all) {
      const text = (raw[c.companyId] ?? "").trim();
      if (text === "") continue;
      const n = readNumber(text);
      if (n === undefined || !Number.isInteger(n) || n < 0 || n > 100) {
        parsed[c.companyId] = { problem: "Use a whole number from 0 to 100." };
        anyProblem = true;
      } else if (n > 0) {
        parsed[c.companyId] = { percent: n };
        proposed[c.companyId] = n;
        total += n;
      }
    }
  }
  const over = mode === "edit" && total > 100 ? `Shares add up to ${total}%. Take off ${total - 100}% to save.` : null;
  const noShareEdit = mode === "edit" ? all.filter((c) => !(proposed[c.companyId]! > 0)) : [];
  const remainder = Math.max(0, 100 - total);
  const canSave = mode === "edit" && !anyProblem && !over && total > 0 && !saving;
  const enabledMeters = sharesMeters(s).filter((w) => !windowOff(w.window));
  const previewMeters = mode === "edit" && !anyProblem && !over && Object.keys(proposed).length ? enabledMeters : [];
  const warningLines: string[] = [];
  if (previewMeters.length) {
    const seen = new Set<string>();
    const namedLimit = previewMeters.length > 1;
    for (const m of previewMeters) {
      const res = shareStandings(s, view, lend, proposed, m);
      const mReset = resetShort(m.weekEndsAt ?? m.resetsAt);
      const lead = namedLimit ? `${windowLabel(m.window).name}: ` : "";
      const thisWeek = namedLimit ? "" : " this week";
      const entries: Array<{ key: string; name: string; id: string; plural: boolean }> = [];
      for (const c of all) if (proposed[c.companyId]! > 0) entries.push({ key: c.companyId, name: c.name, id: c.companyId, plural: false });
      const noShareNow = all.filter((c) => !(proposed[c.companyId]! > 0));
      if (noShareNow.length && total < 100) entries.push({ key: "no-share", name: "Companies with no share", id: noShareNow[0]!.companyId, plural: true });
      for (const e of entries) {
        const st = res.companies[e.id];
        if (!st || !(st.used > st.line + 1e-9)) continue;
        const waiting = st.mayStart === false;
        const dedup = `${m.window}:${e.key}:${waiting ? `wait:${mReset}` : "borrow"}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        const its = e.plural ? "their" : "its";
        if (waiting) {
          warningLines.push(
            lend
              ? `${lead}${e.name} already used more than ${its} new share${thisWeek}, so ${e.plural ? "their" : "its"} routine work will wait for spare allowance, or until ${mReset}.`
              : `${lead}${e.name} already used more than ${its} new share${thisWeek}, so routine work will wait until ${mReset}.`,
          );
        } else {
          warningLines.push(
            `${lead}${e.name} already used more than ${its} new share${thisWeek} and ${e.plural ? "are" : "is"} borrowing from the others.`,
          );
        }
      }
    }
  }
  const totalLine =
    noShareEdit.length > 0
      ? total === 100
        ? lend
          ? "Shares add up to 100%. Companies with no share can only borrow."
          : "Shares add up to 100%. Companies with no share can't start routine work on this plan."
        : `Shares add up to ${total}%. The other ${100 - total}% goes to companies with no share.`
      : total < 100
        ? lend
          ? `Shares add up to ${total}%. The other ${100 - total}% can be borrowed by any company.`
          : `Shares add up to ${total}%. Routine work won't use the other ${100 - total}%, because nothing is lent.`
        : total === 100 && !lend
          ? "Shares add up to 100%. A company you add later can't start routine work on this plan until you give it a share."
          : `Shares add up to ${total}%.`;

  const saveShares = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const next = await api<FundingSharesView>(`/api/funding-sources/${s.source.id}/shares`, {
        method: "PUT",
        body: { shares: Object.entries(proposed).map(([companyId, percent]) => ({ companyId, percent })), lending: lend },
      });
      savedKeyRef.current = serverKey;
      setOverride(next);
      onSaved?.();
      refocusRef.current = true;
      setMode("view");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const removeAll = async () => {
    if (!window.confirm("Remove all shares for this subscription? Every company will use the plan as it needs to.")) return;
    setSaving(true);
    setError(null);
    try {
      const next = await api<FundingSharesView>(`/api/funding-sources/${s.source.id}/shares`, { method: "PUT", body: { shares: [] } });
      savedKeyRef.current = serverKey;
      setOverride(next);
      onSaved?.();
      refocusRef.current = true;
      setMode("view");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const boxRow = (c: { companyId: string; name: string }) => {
    const p = parsed[c.companyId] ?? {};
    const id = `share-${s.source.id}-${c.companyId}`;
    return (
      <div key={c.companyId} className="share-edit-row">
        <label htmlFor={id}>{c.name}</label>
        <span className="share-edit-box">
          <NumberField
            id={id}
            aria-label={c.name}
            className="share-input"
            value={raw[c.companyId] ?? ""}
            onChange={(v) => setRaw((cur) => ({ ...cur, [c.companyId]: v }))}
            aria-invalid={p.problem ? true : undefined}
            aria-describedby={p.problem ? `${id}-err` : undefined}
          />
          <span aria-hidden="true">%</span>
        </span>
        {p.problem && (
          <span id={`${id}-err`} role="alert" className="error share-box-error">
            {p.problem}
          </span>
        )}
      </div>
    );
  };
  const mainCompanies = view.shares.length > 0 ? all.filter((c) => view.shares.some((x) => x.companyId === c.companyId)) : all;
  const foldCompanies = view.shares.length > 0 ? all.filter((c) => view.noShare.some((x) => x.companyId === c.companyId)) : [];
  const foldProblem = mode === "edit" && foldCompanies.some((c) => parsed[c.companyId]?.problem);

  /* ---------- in use ---------- */
  const savedResult = main ? shareStandings(s, view, view.lending, savedPercents(view), main, useServerStanding) : null;
  const rows = main && savedResult ? orderShareRows(shareRows(view, savedResult)) : [];
  const visibleRows: ShareRow[] = [];
  const hiddenRows: ShareRow[] = [];
  let shownCompanies = 0;
  for (const row of rows) {
    const count = row.companyIds.length;
    if (hiddenRows.length === 0 && (visibleRows.length === 0 || shownCompanies + count <= 5)) {
      visibleRows.push(row);
      shownCompanies += count;
    } else hiddenRows.push(row);
  }
  const hiddenCompanyCount = hiddenRows.reduce((n, r) => n + r.companyIds.length, 0);

  const renderRow = (row: ShareRow, prefix = "", disabled = disabledWindow) => {
    const st = row.standing;
    const line = st.line;
    const usedPct = line > 0 ? Math.round((st.used / line) * 100) : 0;
    const keptPct = line > 0 ? Math.max(0, Math.round((st.kept / line) * 100)) : 0;
    const noOwnShare = row.percent <= 0;
    const isOver = st.used > line + 1e-9;
    const bluePct = Math.max(0, Math.min(100, isOver ? (st.used > 0 ? (line / st.used) * 100 : 0) : line > 0 ? (st.used / line) * 100 : 0));
    const borrowedPct = isOver ? Math.max(0, Math.min(100, st.used > 0 ? ((st.used - line) / st.used) * 100 : 0)) : 0;
    // The pill follows the hold's own answer (BOS-4676), which counts runs going and doubt; the bar is what the meter saw.
    const wholePlan = st.why === "plan_full";
    const held = !disabled && (wholePlan || (st.held !== undefined ? st.held !== null : !st.mayStart));
    const borrowing = st.why === "borrowing" && !(noOwnShare && st.used <= 0);
    const pill = held ? "Routine work held" : borrowing ? "Borrowing" : null;
    const their = row.together ? "their" : "its";
    const them = row.together ? "them" : "it";
    const detail = held
      ? st.why === "plan_full"
        ? `Whole plan at its hold line. Routine work waits until ${reset}.`
        : row.together
          ? noOwnShare
            ? view.lending
              ? "Waiting for spare allowance. Starts by itself when there is some."
              : "No share left for them. Routine work can't start on this plan."
            : view.lending
              ? `Waiting for spare allowance. Starts by itself, or at ${reset}.`
              : `None left. Routine work waits until ${reset}.`
          : noOwnShare
            ? view.lending
              ? "Waiting for spare allowance. Starts by itself when there is some."
              : "Its share is 0%. Routine work can't start on this plan."
            : view.lending
              ? `Waiting for spare allowance. Starts by itself, or at ${reset}.`
              : `None left. Routine work waits until ${reset}.`
      : borrowing
        ? noOwnShare
          ? "Borrowing from the others"
          : `Used all of ${their} share, and borrowing from the others`
        : noOwnShare
          ? "Can borrow what is spare"
          : view.lending
            ? `${keptPct}% still kept for ${them}`
            : `${keptPct}% left`;
    const own = row.together ? (row.percent > 0 ? `${row.percent}% between them` : view.lending ? "can only borrow" : "no share") : `Share ${row.percent}%`;
    return (
      <div key={`${prefix}-${row.key}`} className="share-row" data-testid={`share-row-${prefix ? `${prefix}-` : ""}${row.key}`}>
        <div className="share-row-top">
          <span className="share-name">
            {row.name}
            {pill && <span className="pill amber">{pill}</span>}
          </span>
          <span className="mono share-used">{noOwnShare ? `${Math.round(st.used)}% of plan used` : `${usedPct}% used`}</span>
        </div>
        <div className="share-bar" aria-hidden="true">
          {bluePct > 0 && <span className="share-bar-used" style={{ width: `${bluePct}%` }} />}
          {borrowedPct > 0 && <span className="share-bar-borrowed" style={{ width: `${borrowedPct}%` }} />}
        </div>
        <div className="share-row-foot">
          <span className="muted share-detail">{detail}</span>
          <span className="muted share-own">{own}</span>
        </div>
      </div>
    );
  };

  const wholePlan = main ? Math.round(main.total / 10) : 0;
  const otherMeters = meter ? meter.others.filter((w) => !windowOff(w.window)) : [];

  return (
    <section className="shares-block" data-testid="funding-shares" aria-labelledby={`shares-h-${s.source.id}`}>
      <div className="shares-head">
        <h3 id={`shares-h-${s.source.id}`} className="shares-title">
          Shares between companies
          {mode === "view" && view.shares.length === 0 ? <span className="muted">: none set</span> : null}
        </h3>
        {mode === "view" && (
          <button ref={actionRef} type="button" className="btn small" onClick={startEdit}>
            {view.shares.length === 0 ? "Set shares" : "Change shares"}
          </button>
        )}
      </div>

      {mode === "view" && view.shares.length === 0 ? (
        <>
          <p className="muted shares-line">Every company uses this plan as it needs to.</p>
          {!main && <p className="muted shares-line">Waiting for this plan's first reading. Shares start to apply once it arrives; nothing is held by them until then.</p>}
        </>
      ) : mode === "edit" ? (
        <>
          <div className="share-edit-list">{mainCompanies.map((c) => boxRow(c))}</div>
          {foldCompanies.length > 0 && (
            <details
              className="share-noshares"
              open={foldOpen || foldProblem}
              onToggle={(e) => {
                if (foldProblem && !e.currentTarget.open) {
                  e.currentTarget.open = true;
                  return;
                }
                setFoldOpen(e.currentTarget.open);
              }}
            >
              <summary>
                <span className="share-noshares-label">
                  Companies with no share ({noShareEdit.length})
                  {noShareEdit.length > 0 && (
                    <span className="muted">{remainder > 0 ? `${remainder}% between them` : "nothing left"}</span>
                  )}
                </span>
              </summary>
              <div className="share-noshares-body">{foldCompanies.map((c) => boxRow(c))}</div>
            </details>
          )}
          {over ? (
            <p className="error share-total" role="alert">
              {over}
            </p>
          ) : (
            <p className="muted share-total" role="status" aria-live="polite">
              {totalLine}
            </p>
          )}
          {warningLines.map((line) => (
            <p key={line} className="card-warning share-warning" role="status">
              <span>{line}</span>
            </p>
          ))}
          <fieldset className="share-choice">
            <legend className="share-choice-legend">When a company isn't using its share</legend>
            <label className="share-option">
              <input type="radio" name={`share-lend-${s.source.id}`} checked={lend} onChange={() => setLend(true)} />
              <span className="share-option-main">
                Lend it to the others as the week goes by (recommended).
                <span className="muted">What a company doesn't use each day can be borrowed; its share of the days still to come is kept for it.</span>
              </span>
            </label>
            <label className="share-option">
              <input type="radio" name={`share-lend-${s.source.id}`} checked={!lend} onChange={() => setLend(false)} />
              <span className="share-option-main">
                Keep it until the reset.
                <span className="muted">Others stop at their own share, even if some of the plan goes unused.</span>
              </span>
            </label>
          </fieldset>
          <div className="share-actions">
            <button type="button" className="btn primary" disabled={!canSave} onClick={() => void saveShares()}>
              Save shares
            </button>
            <button type="button" className="btn" disabled={saving} onClick={cancelEdit}>
              Cancel
            </button>
            {view.shares.length > 0 && (
              <button type="button" className="linkish share-remove" disabled={saving} onClick={() => void removeAll()}>
                Remove all shares
              </button>
            )}
          </div>
          {error && (
            <p className="error share-error" role="alert">
              {error}
            </p>
          )}
        </>
      ) : (
        <>
          {main?.state === "estimated" && (
            <p className="shares-estimated" role="status">
              No new reading from {s.source.provider === "anthropic" ? "Claude" : "the account"} since {readingWhen(main.readAt)}. These figures are estimated from the runs since then.
            </p>
          )}
          {!main ? (
            <p className="muted shares-line">Waiting for this plan's first reading. Shares start to apply once it arrives; nothing is held by them until then.</p>
          ) : (
            <>
              <p className="muted shares-line">
                {windowLabel(main.window).name}, resets {reset}. Whole plan {wholePlan}% used.
              </p>
              {disabledWindow && <p className="muted shares-line">This limit is switched off in Hold settings, so shares don't hold routine work on it.</p>}
              <div className="share-rows">
                {visibleRows.map((r) => renderRow(r))}
                {hiddenRows.length > 0 && (
                  <Fold stateKey={fundingFoldKey(s.source.id, "shares-more")} label={`${hiddenCompanyCount} more ${hiddenCompanyCount === 1 ? "company" : "companies"}`}>
                    {hiddenRows.map((r) => renderRow(r))}
                  </Fold>
                )}
              </div>
              {main.outside > 0 && (
                <p className="muted shares-outside">
                  Outside Boss Man or not itemised: {tenthsText(main.outside)} of the plan.
                </p>
              )}
              <p className="muted shares-note">Each bar is that company's own share. Worked out from each company's runs, so these are close estimates.</p>
              {meter && otherMeters.length > 0 && (
                <Fold stateKey={fundingFoldKey(s.source.id, "shares-other")} label={`Other weekly limits (${otherMeters.length})`}>
                  {otherMeters.map((w) => {
                    const res = shareStandings(s, view, view.lending, savedPercents(view), w, useServerStanding);
                    return (
                      <div key={w.window} className="share-other">
                        <span className="share-other-title">
                          {windowLabel(w.window).name} · Whole plan {Math.round(w.total / 10)}% used
                        </span>
                        <div className="share-rows">{shareRows(view, res).map((r) => renderRow(r, w.window, windowOff(w.window)))}</div>
                      </div>
                    );
                  })}
                </Fold>
              )}
            </>
          )}
          <NotCovered s={s} />
        </>
      )}
    </section>
  );
}

/**
 * The agents a plan's shares don't hold because no account is chosen for them (BOS-4727), by company, with the way to
 * bring them under a share. Nothing when there are none, or when the server is too old to say.
 */
function NotCovered({ s }: { s: FundingStatus }) {
  const outside = s.outside;
  if (outside === undefined || outside?.length === 0) return null;
  const plan = s.source.name;
  const company = (c: NonNullable<FundingStatus["outside"]>[number]) => (
    <li key={c.companyId}>
      <strong>{c.name}:</strong>{" "}
      {c.agents.map((a, i) => (
        <span key={a.id}>
          {i > 0 && ", "}
          <a href={`#/agents/${a.id}`}>{a.name}</a>
        </span>
      ))}
      {!c.canChoose && (
        <span className="muted share-uncovered-first">
          {plan} can't be chosen for {c.name} yet. To allow it, give {c.name} the login {plan} uses. {c.name}'s agents then use {plan} in place of the Claude login they have now. Open <a href={`#/settings/${c.companyId}/secrets`}>{c.name}'s variables</a>. If CLAUDE_CODE_OAUTH_TOKEN is listed, press <strong>Remove</strong> beside it. Under <strong>Add</strong> choose <strong>Claude setup-token</strong>, under <strong>Value</strong> choose the saved login {plan} uses, choose <strong>Every agent in this company</strong>, then press <strong>Save</strong>.
        </span>
      )}
    </li>
  );
  const shown = outside?.slice(0, 3) ?? [];
  const more = outside?.slice(3) ?? [];
  return (
    <div className="share-uncovered" data-testid="shares-not-covered">
      <h4>Not covered by a share</h4>
      {!outside ? (
        <p className="muted">Boss Man couldn't check which agents the shares miss. It tries again when this page next updates.</p>
      ) : (
        <>
          <p>An agent with no account saved runs on its company's own Claude login or API key, so shares don't count or hold its work. If that login is this plan's, the work still uses up this plan.</p>
          <ul>{shown.map(company)}</ul>
          {more.length > 0 && (
            <Fold stateKey={fundingFoldKey(s.source.id, "shares-not-covered")} label={`${more.length} more ${more.length === 1 ? "company" : "companies"}`}>
              <ul>{more.map(company)}</ul>
            </Fold>
          )}
          <p>
            To bring an agent under the shares, open it, choose <strong>{plan}</strong> under <strong>Paid from</strong> (it may already be showing), then press <strong>Save</strong>.
          </p>
        </>
      )}
    </div>
  );
}

/**
 * The provider's own read-only figure beside Boss Man's count (BOS-3337). It is never the same period:
 * a key endpoint reports the key's all-time usage and a credits endpoint the account's, so the line says
 * which, and the card never reads it as this cycle's spend. A key with a spending limit says how much is
 * left of it.
 */
function ProviderUsageLine({ s }: { s: FundingStatus }) {
  const u = s.providerUsage;
  if (!u) return null;
  const name = providerName(s.source.provider);
  const what = u.scope === "account" ? "your whole account, all time" : "this API key, all time";
  return (
    <span className="muted" style={{ fontSize: 12 }} data-testid="provider-usage-line">
      {name} says: {usd(u.usedMicros)} used ({what}
      {u.limitMicros !== null ? `, of a ${usd(u.limitMicros)} limit on the key` : ""}; as of {ago(u.ageSeconds) || "now"}).
    </span>
  );
}

/**
 * The daily readback (BOS-3545): what Boss Man compares this source's use with each day, and the newest result with both
 * figures; or, for a provider that publishes nothing, that there is no outside figure, so it is never silently unchecked.
 */
function ReadbackLine({ s }: { s: FundingStatus }) {
  const r = s.readback;
  if (!r) return null;
  if (r.none) {
    return (
      <span className="muted" style={{ fontSize: 12 }} data-testid="readback-line">
        {r.none}
      </span>
    );
  }
  return (
    <span className="muted" style={{ fontSize: 12, ...(r.last?.verdict === "gap" ? { color: "var(--amber-ink)" } : {}) }} data-testid="readback-line">
      Checked daily against {r.against}. {r.last ? `Last check: ${r.last.words}` : "No check has run yet."}
    </span>
  );
}

/** Boss Man's own credit balance for an API-credit source (one month's grant). */
function CreditHeadline({ credit }: { credit: NonNullable<FundingStatus["credit"]> }) {
  return (
    <>
      <span className="big">
        {usd(credit.remainingMicros)} <small>of {usd(credit.grantMicros)} left</small>
      </span>
      <div className={`bar${credit.fractionUsed >= 0.9 ? " warn" : ""}`} aria-hidden="true">
        <span style={{ width: pct(Math.min(1, credit.fractionUsed)) }} />
      </div>
      <span className="muted" style={{ fontSize: 13 }}>
        Resets {when(credit.cycleEnd)} · {usd(credit.spentMicros)} spent this cycle
      </span>
    </>
  );
}

/**
 * Ollama Cloud's own figure as the headline (BOS-4260): of the plan's included allowance, what is left and what
 * is spent this period, read from ollama.com with the same key the runs use (BOS-3540 makes clear why Boss Man's
 * per-run estimate reads low: OpenCode 1.x counts only the last model call). Boss Man's own estimate becomes the
 * secondary line; with no reading the card shows the estimate alone and says it can't compare. An API-credit
 * source with no reading and no OpenCode 1.x runs keeps its own credit figure (BOS-4260 review).
 */
function OllamaAccount({ s }: { s: FundingStatus }) {
  const a = s.providerAccount;
  const lowReads = !!(s.incompleteSince || s.fallbackLowSince);
  const weekMicros = s.daily.reduce((n, d) => n + d.costMicros, 0);
  const usageLink = (
    <a href="https://ollama.com/settings/usage" target="_blank" rel="noreferrer">
      ollama.com
    </a>
  );
  const unreadable = (
    <span className="muted" style={{ fontSize: 12 }}>
      Ollama's own figure can't be read here: this card needs an Ollama API key it can use. Add{" "}
      <code>OLLAMA_API_KEY</code> in Settings → Secrets, or attach a key to this funding source in Settings → Funding
      (if companies hold different <code>OLLAMA_API_KEY</code> keys, attach the one this source uses). If a key is
      already set, ollama.com may be unreachable right now.
      {lowReads ? " Boss Man counts low while OpenCode 1.x is in use, so the estimate above is a lower bound." : ""} See Ollama's
      usage page at {usageLink}.
    </span>
  );
  if (!a) {
    if (!lowReads && s.credit) {
      return (
        <>
          <CreditHeadline credit={s.credit} />
          {unreadable}
        </>
      );
    }
    return (
      <>
        {lowReads ? (
          <span className="big">
            at least {usd(s.totalSpentMicros)} <small>spent (Boss Man counts low)</small>
          </span>
        ) : (
          <span className="big">
            {usd(s.totalSpentMicros)} <small>spent through Boss Man on Ollama Cloud</small>
          </span>
        )}
        {unreadable}
      </>
    );
  }
  const left =
    a.remainingMicros !== null && a.allowanceMicros !== null ? (
      <span className="big">
        {usd(a.remainingMicros)} <small>of {usd(a.allowanceMicros)} left</small>
      </span>
    ) : a.windowSpentMicros !== null ? (
      <span className="big">
        {usd(a.windowSpentMicros)} <small>spent this week at Ollama, per Ollama</small>
      </span>
    ) : a.spentMicros !== null ? (
      <span className="big">
        {usd(a.spentMicros)} <small>spent this period at Ollama, per Ollama</small>
      </span>
    ) : null;
  const estimate = (
    <span className="muted" style={{ fontSize: 12 }} data-testid="ollama-estimate">
      Boss Man counts its own runs at {usd(weekMicros)} in the last 7 days, a list-price estimate
      {lowReads ? `; it reads low while OpenCode 1.x is in use (see the note below), so the real spend is at least ${usd(weekMicros)}` : ""}.
      {left ? " The figure above is Ollama's own." : ""}
    </span>
  );
  return (
    <>
      {left}
      <div className="muted" style={{ fontSize: 13 }} data-testid="ollama-account-line">
        {a.spentMicros !== null && a.allowanceMicros !== null ? `${usd(a.spentMicros)} spent this period` : null}
        {a.periodEnd ? `${a.spentMicros !== null && a.allowanceMicros !== null ? " · " : ""}resets ${when(a.periodEnd)}` : null}
        {a.purchasedMicros !== null && a.purchasedMicros > 0 ? ` · ${usd(a.purchasedMicros)} in purchased credit` : null}
        {` · read from Ollama ${ago(a.ageSeconds) || "now"}`}
      </div>
      {a.windowSpentMicros !== null && (
        <span className="muted" style={{ fontSize: 12 }}>
          Ollama says the account spent {usd(a.windowSpentMicros)} in these 7 days{a.windowRequests !== null ? ` over ${a.windowRequests.toLocaleString()} requests` : ""}, from{" "}
          {usageLink}.
        </span>
      )}
      {estimate}
    </>
  );
}

/** BOS-3590: the agents set to be paid from this account, named with a link even before any run has been charged. */
function AssignedAgents({ s }: { s: FundingStatus }) {
  const list = s.assignedAgents ?? [];
  const manyCompanies = new Set(list.map((a) => a.companyId)).size > 1;
  return (
    <div className="muted" style={{ fontSize: 13, overflowWrap: "anywhere" }} data-testid={`funding-agents-${s.source.id}`}>
      {list.length ? (
        <>
          Agents set to this account:{" "}
          {list.map((a, i) => (
            <span key={a.id}>
              {i > 0 ? ", " : ""}
              <a href={`#/agents/${a.id}`}>{a.name}</a>
              {manyCompanies ? ` (${a.companyName})` : ""}
            </span>
          ))}
        </>
      ) : (
        "No agents are set to be paid from this account yet."
      )}
    </div>
  );
}

export function SourceCard({ s, onFundingChanged }: { s: FundingStatus; onFundingChanged?: () => void }) {
  return (
    <section className="card source-card" aria-labelledby={`fs-${s.source.id}`}>
      <div className="source-head">
        <h2 id={`fs-${s.source.id}`}>
          {s.source.name}
          {s.source.fallbackRank ? <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}> · account {s.source.fallbackRank}</span> : null}
          {s.claudeActive ? <span className="pill" style={{ marginLeft: 8, fontSize: 12 }}>In use now</span> : null}
        </h2>
        <span className="muted">
          {fundingKindLabel(s.source.kind)} · {providerLabel(s.source.provider)}
        </span>
      </div>
      <AssignedAgents s={s} />
      {s.source.provider === "google" && <GoogleAccount source={s.source} />}
      {s.source.provider === "openai" && s.source.kind === "subscription" && <ChatgptAccount source={s.source} />}
      <CardTokens s={s} />
      {allowanceUnknown(s) ? (
        // BOS-3379: with no current reading the allowance is unknown; an old figure or $0.00 would mislead.
        <span className="muted">Allowance unknown{s.source.signinCheckedAt ? ` since ${when(s.source.signinCheckedAt)}` : ""}: it shows here once the runner reads it while signed in.</span>
      ) : s.source.provider === "ollama" ? (
        // BOS-4260: Ollama's own figure is the headline for every Ollama source kind (subscription, API credit,
        // pay as you go), ahead of Boss Man's own undercounted credit figure.
        <OllamaAccount s={s} />
      ) : s.credit ? (
        <CreditHeadline credit={s.credit} />
      ) : s.providerQuota ? (
        <ProviderQuotaBlock q={s.providerQuota} source={s.source} />
      ) : s.quota.length ? (
        (s.source.provider === "google" ? [...s.quota].sort((a, b) => compareAgyWindowKeys(a.window, b.window)) : s.quota).map((q, _i, all) => {
          const isGoogle = s.source.provider === "google";
          const asReading = (x: { observedAt: string; resetsAt?: string | null }) => ({ observedAt: new Date(x.observedAt), resetsAt: x.resetsAt ? new Date(x.resetsAt) : null });
          const newestReport = all.reduce((m, x) => (!isMadeUpReading(asReading(x)) && x.observedAt > m ? x.observedAt : m), "");
          const label = windowLabel(q.window);
          // A reading whose window has already reset says nothing about the window now (BOS-1409):
          // every limit reads as empty, the same rule the hold uses, so Fable and This week never show last week's figure.
          // BOS-4098: Google reports 1970-01-01 (normalized to null) when a model group has no window started yet;
          // treat that as "Not used yet", never as a 1970 date or a reset window.
          const resetDate = isGoogle ? agyRealResetDate(q.resetsAt) : q.resetsAt ? new Date(q.resetsAt) : null;
          const beforeReset = windowHasReset(resetDate, new Date());
          const utilization = beforeReset ? 0 : q.utilization;
          const notUsedYet = isGoogle && !resetDate && utilization === 0;
          const held = !beforeReset && utilization >= (s.source.quotaHoldAt ?? 0.95);
          const f = s.forecasts[q.window];
          // BOS-4144 (design BOS-4131 4.2): the limit note and a calm forecast join the reset line as one line:
          // "Up to 50% of the weekly limit · resets Thu 11 Dec, 13:00 · won't run out before then". An amber forecast
          // (running out, held, used up, the week first) keeps its own line below.
          const calm = isCalmForecast(f, held);
          const resetJoined = !beforeReset && !!resetDate;
          const calmJoined = calm && resetJoined;
          return (
          <div key={q.window} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
              <span>{label.name}</span>
              <span className="mono" style={{ color: utilization >= 0.9 ? "var(--amber-ink)" : undefined }}>
                {pct(utilization)}
              </span>
            </div>
            <div className={`bar${utilization >= 0.9 ? " warn" : ""}`} aria-hidden="true">
              <span style={{ width: pct(Math.min(1, utilization)) }} />
            </div>
            {notUsedYet ? (
              <span className="muted" style={{ fontSize: 12 }}>
                Not used yet
              </span>
            ) : resetDate || label.note ? (
              <span className="muted" style={{ fontSize: 12 }}>
                {label.note ? shortLimitNote(label.note) : null}
                {label.note && resetDate ? " · " : null}
                {/* BOS-4144: when the limit note leads the line, "resets" is lowercase to read as one sentence (4.2). */}
                {beforeReset ? "No reading since its reset; updates on the next run" : resetDate ? `${label.note ? "resets" : "Resets"} ${when(resetDate.toISOString())}` : null}
                {q.overageInUse ? " · using usage credits" : ""}
                {calmJoined ? " · " : null}
                {calmJoined ? <Forecast window={q.window} f={f} held={held} observedAt={q.observedAt} calm /> : null}
              </span>
            ) : null}
            {q.observedAt < newestReport && !isMadeUpReading(asReading(q)) && (
              <span className="muted" style={{ fontSize: 12 }}>
                Not in the latest report; last reported by {s.source.provider === "anthropic" ? "Claude" : "the account"} {when(q.observedAt)}
              </span>
            )}
            {!notUsedYet && !calmJoined && <Forecast window={q.window} f={f} held={held} observedAt={q.observedAt} />}
          </div>
          );
        })
      ) : s.source.kind === "subscription" ? (
        // A subscription isn't paid per run, so a plan without a reported quota has no dollar figure of its own
        // (tokens below, quota when it reports). Ollama's plan was handled above.
        <span className="muted">No quota reported yet. It shows here after the first run on this subscription.</span>
      ) : (
        <span className="big">
          {usd(s.totalSpentMicros)} <small>spent through Boss Man</small>
        </span>
      )}
      <ProviderUsageLine s={s} />
      <ReadbackLine s={s} />
      <SharesBlock s={s} onSaved={onFundingChanged} />
      {s.source.kind === "subscription" && s.source.provider !== "ollama" && <QuotaSettings s={s} />}
      <UnpricedRuns s={s} />
      <Daily s={s} />
      <ByCompany s={s} />
      <WhoUsedIt s={s} />
      <PricesUsed s={s} />
      <Weeks s={s} />
      {/* BOS-4144 (design BOS-4131 4.2/4.4): the token breakdown, the footnotes and the API-credit same-period note all
          fold under one "How these figures are counted", always last on the card. Only drawn when there is at least one
          footnote or the breakdown to hold (5: an empty fold is not drawn). */}
      {(() => {
        const { b, total } = cardTokenFigure(s);
        const providerQuota = s.providerQuota && s.providerQuota.used !== null && s.providerQuota.limit !== null ? s.providerQuota : null;
        return (s.coverage === "boss_man_runs_only" && s.source.kind !== "subscription") || (s.whoUsedIt?.bossCalls?.length ?? 0) > 0 || s.source.provider === "ollama" || s.providerUsage || providerQuota || b.total > 0 ? (
          <Fold stateKey={fundingFoldKey(s.source.id, "counted")} label="How these figures are counted">
            {providerQuota && <ProviderQuotaNotes q={providerQuota} />}
            {b.total > 0 && (
              <span className="token-breakdown muted" style={{ fontSize: 12 }}>
                {tokenBreakdown(total)}
                <LeftoverLine id="funding-tokens" breakdown={b} format={shortTokens} /> (cache reads and writes are most of a run's tokens and most of what the plan is charged for)
              </span>
            )}
            {s.coverage === "boss_man_runs_only" && s.source.kind !== "subscription" && (
              <span className="muted" style={{ fontSize: 12 }}>
                Counted from what Boss Man spent: its agents' runs, and its own calls for wiki and meaning search and the permission second opinion. Spend outside Boss Man isn't included
                {s.source.provider === "anthropic" ? (
                  <>
                    : see the{" "}
                    <a href="https://console.anthropic.com/settings/cost" target="_blank" rel="noreferrer">
                      Console cost page
                    </a>
                    .
                  </>
                ) : (
                  "."
                )}
              </span>
            )}
            {s.providerUsage && (
              <span className="muted" style={{ fontSize: 12 }}>
                It isn't the same period as Boss Man's figure above.
              </span>
            )}
            {(s.whoUsedIt?.bossCalls?.length ?? 0) > 0 && (
              <span className="muted" style={{ fontSize: 12 }}>
                {ownerTerm("wiki-search-embeddings")?.meaning} {ownerTerm("permission-second-opinion")?.meaning}
              </span>
            )}
            {s.source.provider === "ollama" && (
              <span className="muted" style={{ fontSize: 12 }}>
                Cost is the runs' tokens at Ollama Cloud's published prices ({s.prices?.prices.length ? "read from Ollama's own price list, each with its date under Prices used" : OLLAMA_PRICE_SOURCE}), a list-price estimate, not a
                bill. The estimate prices every token, including any your plan's included credit covers. Cached input has its
                own per-model price, and there is no separate cache-write price. Spend outside Boss Man, and Ollama's off-peak
                rates, aren't included; see the usage page at{" "}
                <a href="https://ollama.com/settings" target="_blank" rel="noreferrer">
                  ollama.com
                </a>
                .
              </span>
            )}
          </Fold>
        ) : null;
      })()}
      {s.incompleteSince && (
        <span className="muted" style={{ fontSize: 12 }}>
          Some OpenCode 1.x runs {lowRange(s.incompleteSince, s.incompleteUntil)} recorded only the last model call of
          each run, not every call in it, so this card's tokens and cost for those runs read low by more than the one
          title call and can't be corrected after the fact. A runner built with OpenCode 2.x counts every call, and a
          runner counting from OpenCode's own store counts every call except the title call (the small call OpenCode
          makes to name a new session); runs where that store couldn't be read are noted separately. This note stays
          only while some last-call-only runs remain in the week shown.
        </span>
      )}
      {s.fallbackLowSince && (
        <span className="muted" style={{ fontSize: 12 }}>
          Some OpenCode 1.x runs {lowRange(s.fallbackLowSince, s.fallbackLowUntil)} read low by more than the one title
          call: OpenCode's session store couldn't be read, or a reopened session had no starting reading, so they fell
          back to the last model call for some of their work, or the run was cut off before its last turn was counted.
          Their tokens and cost read low and can't be corrected after the fact. A runner built with OpenCode 2.x counts
          every call, title call included; this note stays only while such runs remain in the week shown.
        </span>
      )}
      {s.titleCallLowSince && (
        <span className="muted" style={{ fontSize: 12 }}>
          Some OpenCode 1.x runs {lowRange(s.titleCallLowSince, s.titleCallLowUntil)} were counted from OpenCode's own
          session store, which holds every model call of a run except the one small title call OpenCode makes for each
          new session, so their tokens and cost normally read low only by that one small title call per session (that
          gap can't be corrected after the fact). Runs where the store couldn't be read, or a reopened session had no
          starting reading, are noted separately. A runner built with OpenCode 2.x counts every call, title call
          included; this note stays only while such runs remain in the week shown.
        </span>
      )}
    </section>
  );
}

/** One status card per funding source (usage, resets, forecast, quota holds, spend), shown on Settings → Funding. */
export function FundingCards() {
  const sources = usePoll(
    async (signal) => {
      const list = await api<FundingSource[]>("/api/funding-sources", { signal });
      // No zone sent: the server cuts the days in its own zone and says which (BOS-3385).
      return Promise.all(list.map((s) => api<FundingStatus>(`/api/funding-sources/${s.id}/status`, { signal })));
    },
    30_000,
    "sources-status",
  );
  return (
    <>
      {sources.error ? <LoadError what="funding sources" message={sources.error.message} onRetry={sources.reload} /> : null}
      {sources.data === null ? (
        sources.error ? null :
        <Loader label="Loading funding sources" />
      ) : sources.data.length === 0 ? (
        <p className="muted">No funding sources yet.</p>
      ) : (
        <div className="grid-cards">{sources.data.map((s) => <SourceCard key={s.source.id} s={s} onFundingChanged={sources.reload} />)}</div>
      )}
    </>
  );
}

/**
 * BOS-3536: what each kind of work cost over the last 14 days, per funding source. Kinds come from the one shared list
 * (packages/shared/src/work-kinds.ts); the server reads the same records as runs history. The kinds plus "Not itemised"
 * equal the total, which the server reads on its own (the BOS-3472 rule). Checks and chasers that ran on a ticket are shown
 * apart, kept out of that total.
 */
export function WorkOutsideTickets({ company }: { company: Company }) {
  const spend = usePoll((signal) => api<WorkKindSpend>(`/api/companies/${company.id}/work-kinds?days=14`, { signal }), 60_000, `work-kinds-${company.id}`);
  // "" is every funding source; else one source's id (NO_SOURCE for runs with no account on record).
  const [source, setSource] = useState("");
  // A reply of another shape (an older server mid-update, a proxy's error page) must not take the whole Funding page down
  // with it: it shows the "couldn't load" line instead.
  const shapeOk = spend.data == null || isWorkKindSpend(spend.data);
  const w = shapeOk ? spend.data : null;
  const sel = w && w.sources.some((s) => s.id === source) ? source : "";
  const empty = !!w && w.outsideTickets.total.runs === 0 && w.outsideTickets.total.costMicros === 0 && w.checksOnTickets.kinds.length === 0;
  const outside = w && view(w.outsideTickets, sel);
  const base = w ? (sel ? (w.allSpend.bySource[sel] ?? 0) : w.allSpend.costMicros) : 0;
  // With one source picked, every share is of that source's spend, so the words say so.
  const shareHead = sel ? "Share of this source's spend" : "Share of all spend";
  return (
    <section aria-labelledby="work-kinds-h" className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }} data-testid="work-kinds">
      <h2 id="work-kinds-h" style={{ fontSize: 18, fontWeight: 600 }}>
        Work outside tickets, last 14 days
      </h2>
      {spend.error || !shapeOk ? (
        <p role="alert">Couldn&apos;t load the figures for work outside tickets. They will show when the server answers; reload the page to try now.</p>
      ) : w === null ? (
        <Loader label="Loading work outside tickets" />
      ) : empty ? (
        <>
          <p style={{ margin: 0, fontWeight: 600 }}>No work outside tickets in these 14 days.</p>
          <p className="muted" style={{ fontSize: 14, margin: 0 }}>
            Chat with you, alerts, wiki upkeep and reports show here, by kind, once they have run.
          </p>
        </>
      ) : (
        <>
          <p className="muted" style={{ fontSize: 14, margin: 0 }} data-testid="work-kinds-intro">
            {sel ? "For the funding source picked below, " : ""}Boss Man spent {costText(outside!.money.total)} on work that belongs to no ticket, such as chat with you, alerts, wiki
            upkeep and reports.{base > 0 ? ` That is ${shareText(outside!.money.total, base)} of ${sel ? "its" : "all"} spend in these 14 days.` : ""} Costs are estimates at list
            prices, not a bill: on a subscription they show allowance used, not money paid.
          </p>
          {w.sources.length > 1 ? (
            <label className="field-stack" style={{ maxWidth: 360 }}>
              <span>Funding source</span>
              <select className="fill" value={sel} onChange={(e) => setSource(e.target.value)}>
                <option value="">All funding sources</option>
                {w.sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="muted" style={{ fontSize: 14, margin: 0 }}>
              Funding source: {w.sources[0]?.name ?? "Not recorded"}.
            </p>
          )}
          <KindTable id="work-kinds-outside" v={outside!} base={base} shareHead={shareHead} firstHead="Kind of work" totalLabel="Work outside tickets" showNotItemised />
          {zeroLine(outside!, view(w.checksOnTickets, sel), !!sel)}
          <p className="muted" style={{ fontSize: 14, margin: 0 }} data-testid="work-kinds-settings-link">
            <a href={`#/settings/${company.id}/work-outside`}>Turn any of these down in Settings → Work outside tickets</a>{" "}
            (chat with you is always on)
          </p>
          {w.checksOnTickets.kinds.length > 0 && (
            <>
              <h3 style={{ fontSize: 16, fontWeight: 600, margin: "8px 0 0" }}>Checks and chasers on tickets, last 14 days</h3>
              <p className="muted" style={{ fontSize: 14, margin: 0 }}>
                These runs belong to a ticket, so they are not in the total above. A check looks again at work or a card. A chaser is a run Boss Man starts because work on a ticket has
                stopped or is late.
              </p>
              <KindTable id="work-kinds-checks" v={view(w.checksOnTickets, sel)} base={base} shareHead={shareHead}firstHead="Started by" totalLabel="Checks and chasers on tickets" showNotItemised={false} />
            </>
          )}
        </>
      )}
    </section>
  );
}

/** "4.0%" (one decimal under 10%), the line's share of the spend in the window. A real share is never shown as zero. */
const shareText = (micros: number, base: number) => {
  if (micros === 0) return "0%";
  const p = (micros / base) * 100;
  if (p >= 10) return `${Math.round(p)}%`;
  const text = p.toFixed(1);
  return text === "0.0" ? "under 0.1%" : `${text}%`;
};

/** A cost, never "$0.00" for something that did cost a little. */
const costText = (micros: number) => (micros > 0 && usd(micros) === usd(0) ? "under $0.01" : usd(micros));

type KindView = {
  rows: Array<{ kind: string; label: string; bossOwn: boolean; runs: number; costMicros: number }>;
  money: Breakdown;
  /** Runs in the total, Boss Man's own calls left out (they are counted in calls). */
  totalRuns: number;
  /** Runs (and calls) "Not itemised": the total less every kind's count. */
  notItemisedRuns: number;
};

/** One group's figures for all funding sources ("") or one: the kinds, then the shared breakdown, so kinds + Not itemised = total. */
function view(group: WorkKindSpend["outsideTickets"], sel: string): KindView {
  const fig = (f: { runs: number; costMicros: number; bySource: Record<string, { runs: number; costMicros: number }> }) => (sel ? (f.bySource[sel] ?? { runs: 0, costMicros: 0 }) : f);
  const rows = group.kinds
    .map((k) => ({ kind: k.kind, label: k.label, bossOwn: k.bossOwn, ...fig(k) }))
    .filter((r) => r.runs > 0 || r.costMicros > 0)
    .sort((a, b) => b.costMicros - a.costMicros || b.runs - a.runs);
  const total = fig(group.total);
  const calls = sel ? (group.calls.bySource[sel] ?? 0) : group.calls.total;
  return {
    rows,
    money: breakdown(total.costMicros, rows.map((r) => ({ key: r.kind, label: r.label, value: r.costMicros }))),
    totalRuns: total.runs - calls,
    notItemisedRuns: total.runs - rows.reduce((a, r) => a + r.runs, 0),
  };
}

/** True when a reply has the fields the section reads; anything else is shown as "couldn't load", never thrown. */
function isWorkKindSpend(x: unknown): x is WorkKindSpend {
  if (!x || typeof x !== "object") return false;
  const o = x as Partial<WorkKindSpend>;
  const group = (g: unknown) => {
    const v = g as Partial<WorkKindSpend["outsideTickets"]> | undefined;
    return !!v && Array.isArray(v.kinds) && !!v.total && typeof v.total.runs === "number" && !!v.total.bySource && !!v.calls;
  };
  return Array.isArray(o.sources) && !!o.allSpend && typeof o.allSpend.costMicros === "number" && group(o.outsideTickets) && group(o.checksOnTickets);
}

/**
 * The kinds with nothing spent outside tickets, for the same funding source. A kind that spent on tickets is left out: its
 * figure is in the table just below, and naming it here would read as "it cost nothing". Ticket work and restarts are never
 * outside-ticket kinds worth naming; requests between companies only show once they happen.
 */
function zeroLine(outside: KindView, checks: KindView, oneSource: boolean) {
  const names = WORK_KIND_ORDER.filter(
    (k) => k !== "ticket_work" && k !== "restart" && k !== "engagements" && ![...outside.rows, ...checks.rows].some((r) => r.kind === k),
  ).map((k) => WORK_KINDS[k].label);
  return names.length ? (
    <p className="muted" style={{ fontSize: 13, margin: 0 }} data-testid="work-kinds-zero">
      Nothing spent {oneSource ? "from this funding source " : ""}outside tickets in these 14 days: {names.join("; ")}.
    </p>
  ) : null;
}

function KindTable({ id, v, base, shareHead, firstHead, totalLabel, showNotItemised }: { id: string; v: KindView; base: number; shareHead: string; firstHead: string; totalLabel: string; showNotItemised: boolean }) {
  // The side padding is the table's own; a stacked table drops it on a phone, which put the figures against the border.
  const num = { textAlign: "right" as const, whiteSpace: "nowrap" as const, paddingLeft: 16, paddingRight: 16 };
  const max = Math.max(1, ...v.rows.map((r) => r.costMicros));
  const share = (micros: number) => (base > 0 ? shareText(micros, base) : "–");
  const cells = (runs: string, micros: number) => (
    <>
      <td className="mono" style={num} data-label="Runs">
        {runs}
      </td>
      <td className="mono" style={num} data-label="Cost">
        {costText(micros)}
      </td>
      <td className="mono" style={num} data-label={shareHead}>
        {share(micros)}
      </td>
    </>
  );
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={totalLabel} data-testid={id}>
      <table className="stack-table">
        <thead>
          <tr>
            <th scope="col">{firstHead}</th>
            <th scope="col" style={num}>
              Runs
            </th>
            <th scope="col" style={num}>
              Cost
            </th>
            <th scope="col" style={num}>
              {shareHead}
            </th>
          </tr>
        </thead>
        <tbody>
          {v.rows.map((r) => (
            <tr key={r.kind} data-testid={`${id}-kind-${r.kind}`}>
              <th scope="row" style={{ fontWeight: 500 }}>
                {r.label}
                {r.bossOwn && (
                  <>
                    {" "}
                    <span className="pill">Boss Man itself</span>
                    <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>
                      Model calls Boss Man makes itself. They are not agent runs, so the runs total leaves them out.
                    </div>
                  </>
                )}
                {/* Decoration only: the figure is the number. A fixed track, so the bars compare with each other: on a phone the
                    row heading shrinks to its label, so a track of "100%" would be as long as each label. */}
                <div aria-hidden="true" data-bar style={{ width: 160, maxWidth: "100%", marginTop: 4 }}>
                  <div style={{ height: 4, borderRadius: 2, background: "var(--accent)", opacity: 0.6, width: `${Math.max(1, (r.costMicros / max) * 100)}%` }} />
                </div>
              </th>
              {cells(r.bossOwn ? `${r.runs.toLocaleString()} ${r.runs === 1 ? "call" : "calls"}` : r.runs.toLocaleString(), r.costMicros)}
            </tr>
          ))}
          {showNotItemised && v.money.overlap === 0 && (
            <tr data-testid={`${id}-not-itemised`} className="muted">
              <th scope="row" style={{ fontWeight: 500 }}>
                {v.money.remainderLabel}
              </th>
              {cells(v.notItemisedRuns.toLocaleString(), v.money.remainder)}
            </tr>
          )}
          <tr data-testid={`${id}-total`} style={{ fontWeight: 600 }}>
            <th scope="row">{totalLabel}</th>
            {cells(v.totalRuns.toLocaleString(), v.money.total)}
          </tr>
        </tbody>
      </table>
      {showNotItemised && v.money.mostlyNotItemised && v.money.overlap === 0 && (
        <p className="muted" style={{ margin: "4px 0", fontSize: 13 }}>
          {costText(v.money.remainder)} of the {costText(v.money.total)} is not itemised: Boss Man has no kind of work on record for it.
        </p>
      )}
      {v.money.overlap > 0 && (
        <p className="muted" style={{ margin: "4px 0", fontSize: 13, color: "var(--amber-ink)" }}>
          The kinds above add up to {costText(v.money.overlap)} more than the total, so some work may be counted twice. Reload the page. If this line stays, treat the figure for
          each kind as a rough guide.
        </p>
      )}
    </div>
  );
}

/** The budget policies (scope, window, used, what happens at the limit), shown on Settings → Funding. */
export function BudgetLimits({ companies }: { companies: Company[] }) {
  const budgets = usePoll((signal) => api<BudgetRow[]>("/api/budgets", { signal }), 30_000, "budgets");
  const scopeName = (b: BudgetRow) => (b.policy.scopeKind === "instance" ? "All companies" : b.policy.scopeKind === "company" ? (companies.find((c) => c.id === b.policy.scopeId)?.name ?? "A company") : `A ${b.policy.scopeKind}`);

  return (
    <>
      {(budgets.data?.length ?? 0) > 0 && (
        <section aria-labelledby="budget-limits-h" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <h2 id="budget-limits-h" style={{ fontSize: 18, fontWeight: 600 }}>
            Caps for companies
          </h2>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Caps for companies">
            <table>
              <thead>
                <tr>
                  <th scope="col">Scope</th>
                  <th scope="col">Window</th>
                  <th scope="col">Used</th>
                  <th scope="col">At the limit</th>
                </tr>
              </thead>
              <tbody>
                {budgets.data!.map((b) => (
                  <tr key={b.policy.id}>
                    <th scope="row" style={{ fontWeight: 500 }}>
                      {scopeName(b)}
                    </th>
                    <td>{b.policy.windowKind.replace(/_/g, " ")}</td>
                    <td className="mono" style={{ color: b.status.state === "ok" ? undefined : "var(--amber-ink)" }}>
                      {usd(b.status.usedMicros)} / {usd(b.status.limitMicros)} · {pct(b.status.fractionUsed)}
                      {b.status.unpriced && b.status.unpriced.runs > 0 && (
                        <div className="muted" style={{ fontSize: 12, color: "var(--amber-ink)", marginTop: 2 }}>
                          Not measurable for {b.status.unpriced.runs} {b.status.unpriced.runs === 1 ? "run" : "runs"}: Boss Man has no price for {b.status.unpriced.models.join(", ") || "a model"} yet, so the cost isn't counted.
                        </div>
                      )}
                    </td>
                    <td>{b.policy.onLimit === "pause" ? "Pause" : "Ask me"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
