import { useEffect, useRef, useState } from "react";
import {
  WORK_KINDS,
  WORK_KIND_ORDER,
  WORK_KIND_SWITCHES,
  type KindPosition,
  type WorkKind,
  type WorkKindSpend,
} from "@boss-man/shared";
import { api, usd, type Company } from "../../api";
import { GuideLink } from "../../guide-links";
import { usePoll } from "../../hooks";
import { Loader } from "../../components/Loader";

type KindView = {
  kind: WorkKind;
  label: string;
  position: string | null;
  live: boolean;
  note?: string;
  warning?: string;
  ceoHandled14d?: number;
};

type PositionsReply = { kinds: KindView[] };

const GROUPS: ReadonlyArray<{ label: string; kinds: readonly WorkKind[] }> = [
  { label: "Talking", kinds: ["chat", "colleagues"] },
  { label: "Cards and alerts", kinds: ["engagements", "manager_cards", "update_alerts", "security", "idle"] },
  { label: "Upkeep and reports", kinds: ["stuck_watch", "old_cards", "plan_at_risk", "wiki_upkeep", "workflow_report"] },
  { label: "Boss Man's own model calls", kinds: ["meaning_search", "second_opinion"] },
];

const LOAD_ERROR = "Couldn't load the switches and figures for work outside tickets. They will show when the server answers; reload the page to try now.";

const isPositionsReply = (x: unknown): x is PositionsReply => {
  const r = x as Partial<PositionsReply> | null;
  return !!r && Array.isArray(r.kinds) && r.kinds.every((k) => !!k && typeof k.kind === "string" && typeof k.label === "string");
};

const isSpend = (x: unknown): x is WorkKindSpend => {
  const s = x as Partial<WorkKindSpend> | null;
  return !!s && !!s.outsideTickets && Array.isArray(s.outsideTickets.kinds);
};

const shownKind = (k: KindView): boolean => {
  if (!k.live || !Object.hasOwn(WORK_KIND_SWITCHES, k.kind)) return false;
  return k.kind === "chat" || WORK_KIND_SWITCHES[k.kind].store !== "none";
};

const figuresFor = (kind: WorkKind, spend: WorkKindSpend | null): string => {
  const line = spend?.outsideTickets.kinds.find((x) => x.kind === kind);
  const bossOwn = WORK_KINDS[kind]?.bossOwn === true;
  const runs = line?.runs ?? 0;
  const unit = bossOwn ? "call" : "run";
  if (runs === 0) return `Last 14 days: no ${bossOwn ? "calls" : "runs"} yet`;
  const unpricedAll = (line?.unpricedRuns ?? 0) >= runs;
  const cost = unpricedAll ? "cost not known (no price for the model)" : usd(line?.costMicros ?? 0);
  let text = `Last 14 days: ${runs.toLocaleString()} ${unit}${runs === 1 ? "" : "s"} · ${cost}`;
  if (bossOwn) return `${text} · not an agent run`;
  if (line && line.changedRecorded > 0) {
    text += ` · ${line.changedNothing.toLocaleString()} of ${line.changedRecorded.toLocaleString()} recorded run${line.changedRecorded === 1 ? "" : "s"} changed nothing`;
  }
  if (line && line.unpricedRuns > 0 && !unpricedAll) text += ` · ${line.unpricedRuns.toLocaleString()} without a known price`;
  return text;
};

function KindRow({
  companyId,
  view,
  spend,
  onKinds,
}: {
  companyId: string;
  view: KindView;
  spend: WorkKindSpend | null;
  onKinds: (kinds: KindView[]) => void;
}) {
  const def = WORK_KIND_SWITCHES[view.kind];
  const currentId = view.position ?? def.default ?? "";
  const currentPos = def.positions.find((p) => p.id === currentId);
  const [pending, setPending] = useState<KindPosition | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (pending) keepRef.current?.focus();
  }, [pending]);
  useEffect(() => () => {
    if (savedTimer.current) clearTimeout(savedTimer.current);
  }, []);

  const save = async (position: KindPosition, oldLabel: string) => {
    setSaving(true);
    setError(null);
    try {
      const reply = await api<PositionsReply>(`/api/companies/${companyId}/work-kind-positions`, {
        method: "PUT",
        body: { kind: view.kind, position: position.id },
      });
      onKinds(reply.kinds);
      setPending(null);
      setSaved(true);
      if (savedTimer.current) clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), 4000);
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, "");
      setError(`Not saved: ${reason}. Your setting is still ${oldLabel}.`);
    } finally {
      setSaving(false);
    }
  };

  const pick = (p: KindPosition) => {
    if (saving || p.id === currentId) return;
    setError(null);
    setSaved(false);
    const chosen = def.positions.findIndex((x) => x.id === p.id);
    const now = def.positions.findIndex((x) => x.id === currentId);
    if (now < 0 || chosen < now) {
      setPending(null);
      void save(p, currentPos?.label ?? currentId);
    } else {
      setPending(p);
    }
  };

  const keep = () => setPending(null);
  const warningId = `work-outside-warn-${view.kind}`;
  const warningHeading = pending ? (pending.id === "off" ? `Turn ${view.label.toLowerCase()} off?` : `Turn ${view.label.toLowerCase()} down to “${pending.label}”?`) : "";
  const noteAmber = !!view.note && /paused|no agent looks after|nobody has/i.test(view.note);

  return (
    <article className="card work-outside-row" data-testid={`work-outside-row-${view.kind}`}>
      <div className="work-outside-row-head">
        <div className="work-outside-name">
          <h3>{view.label}</h3>
          {WORK_KINDS[view.kind]?.bossOwn && <span className="pill work-outside-boss">Boss Man itself</span>}
        </div>
        <div className="work-outside-meta">
          <span className="work-outside-figures" data-testid={`work-outside-figures-${view.kind}`}>
            {figuresFor(view.kind, spend)}
          </span>
          {saved && (
            <span className="work-outside-saved" role="status">
              Saved
            </span>
          )}
        </div>
      </div>
      {view.note && (
        <p className={noteAmber ? "work-outside-kind-note is-amber" : "work-outside-kind-note"}>{view.note}</p>
      )}
      {view.kind === "chat" ? (
        <div className="work-outside-always">
          <span className="pill green">Always on</span>
          <span>{def.noSwitch}</span>
        </div>
      ) : (
        <fieldset className="work-outside-choice" disabled={saving}>
          <legend className="visually-hidden">{view.label}</legend>
          <div className="work-outside-options">
            {def.positions.map((p) => {
              const checked = p.id === currentId;
              return (
                <label key={p.id} className={checked ? "work-outside-option is-checked" : "work-outside-option"}>
                  <input type="radio" name={`work-outside-${view.kind}`} value={p.id} checked={checked} onChange={() => pick(p)} disabled={saving} />
                  <span className="work-outside-option-main">
                    <span className="work-outside-option-label">
                      {p.label}
                      {p.id === def.default ? " (default)" : ""}
                    </span>
                    {p.id === "straight" && view.warning && !checked && (
                      <span className="work-outside-straight-warning">{view.warning}</span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      {view.kind !== "chat" && currentPos && (
        <dl className="work-outside-dl">
          <div>
            <dt>You lose</dt>
            <dd>{currentPos.lose}</dd>
          </div>
          <div>
            <dt>Boss Man still</dt>
            <dd>{currentPos.still}</dd>
          </div>
        </dl>
      )}
      {def.noOff && <p className="muted work-outside-nooff">{def.noOff}</p>}
      {pending && (
        <div
          className="work-outside-warning"
          role="alertdialog"
          aria-labelledby={warningId}
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              keep();
            }
          }}
        >
          <h4 id={warningId}>{warningHeading}</h4>
          <p>
            <strong>You lose:</strong> {pending.lose}
          </p>
          <p>
            <strong>Boss Man still:</strong> {pending.still}
          </p>
          {pending.id === "straight" && view.warning && <p className="work-outside-straight-warning">{view.warning}</p>}
          <p className="muted">You can turn this back up here at any time.</p>
          <div className="work-outside-warning-actions">
            <button
              type="button"
              className="btn primary"
              disabled={saving}
              onClick={() => void save(pending, currentPos?.label ?? currentId)}
            >
              {pending.id === "off" ? "Turn off" : `Switch to ${pending.label}`}
            </button>
            <button ref={keepRef} type="button" className="btn" disabled={saving} onClick={keep}>
              Keep as it is
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="error work-outside-error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

export function WorkOutsideTicketsSettings({ company }: { company: Company }) {
  const positions = usePoll(
    (signal) => api<PositionsReply>(`/api/companies/${company.id}/work-kind-positions`, { signal }),
    60_000,
    `work-kind-positions-${company.id}`,
  );
  const spendPoll = usePoll(
    (signal) => api<WorkKindSpend>(`/api/companies/${company.id}/work-kinds?days=14`, { signal }),
    60_000,
    `work-kinds-settings-${company.id}`,
  );
  const [kinds, setKinds] = useState<KindView[] | null>(null);

  useEffect(() => {
    if (positions.data && isPositionsReply(positions.data)) setKinds(positions.data.kinds);
  }, [positions.data]);

  const positionsOk = positions.data == null || isPositionsReply(positions.data);
  const spendOk = spendPoll.data == null || isSpend(spendPoll.data);
  const failed = !!positions.error || !!spendPoll.error || !positionsOk || !spendOk;
  const loading = !failed && (kinds === null || spendPoll.data == null);
  const shown = (kinds ?? []).filter(shownKind);
  const spend = spendPoll.data && isSpend(spendPoll.data) ? spendPoll.data : null;
  const groups = GROUPS.map((g) => ({ ...g, kinds: g.kinds.filter((kind) => shown.some((k) => k.kind === kind)) })).filter((g) => g.kinds.length > 0);
  const order = new Map(WORK_KIND_ORDER.map((k, i) => [k, i]));
  for (const g of groups) (g.kinds as WorkKind[]).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

  if (failed) {
    return (
      <div className="work-outside" data-testid="work-outside">
        <p role="alert">{LOAD_ERROR}</p>
      </div>
    );
  }
  if (loading) {
    return (
      <div className="work-outside" data-testid="work-outside">
        <Loader label="Loading work outside tickets" />
      </div>
    );
  }
  return (
    <div className="work-outside" data-testid="work-outside">
      <p className="work-outside-lead">
        Routine work that belongs to no ticket: alerts, upkeep and reports. Turn each kind down to a simpler version Boss Man does by itself, with no agent and no cost, or off where that is safe. A change is saved at once and stays until you change it.
      </p>
      <p className="muted work-outside-note">
        Figures: last 14 days at list price. See them by funding source on the{" "}
        <a href={`#/settings/${company.id}/funding`}>Funding page</a>. “Changed nothing” counts runs that ended without moving a ticket, replying, sending a message or card, committing, writing to the wiki or asking for a check.
      </p>
      <p className="work-outside-guide">
        <GuideLink slug="work-outside-tickets">How turning work down works</GuideLink>
      </p>
      <section className="card work-outside-keep" aria-labelledby="work-outside-keep-h">
        <h2 id="work-outside-keep-h">Always kept, whatever you set here</h2>
        <ul>
          <li>Chat with you.</li>
          <li>Every card meant for you (a failed update, a host warning, a security alert) is raised, and pushed to your phone as usual.</li>
          <li>No message between agents and none of your answers is dropped.</li>
        </ul>
        <p className="muted">If you turn the agents&apos; first steps down and you are away, stuck work and cards wait until you are back.</p>
      </section>
      {groups.map((g) => (
        <section key={g.label} className="work-outside-group" aria-labelledby={`work-outside-group-${g.label.replace(/\W+/g, "-").toLowerCase()}`}>
          <h2 id={`work-outside-group-${g.label.replace(/\W+/g, "-").toLowerCase()}`} className="work-outside-group-title">
            {g.label}
          </h2>
          <div className="work-outside-rows">
            {g.kinds.map((kind) => {
              const view = shown.find((k) => k.kind === kind)!;
              return <KindRow key={kind} companyId={company.id} view={view} spend={spend} onKinds={setKinds} />;
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
