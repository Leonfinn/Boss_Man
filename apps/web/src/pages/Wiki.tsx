// The company wiki (R69): Markdown pages the owner and agents share. Pages written for a
// ticket link back to it, and every save is kept, so an older version can be put back.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Link as LinkIcon, Menu as MenuIcon } from "lucide-react";
import { NoCompany } from "../components/NoCompany";
import { api, type Company } from "../api";
import { useFormDraft } from "../drafts";
import { DraftTextarea } from "../components/DraftTextarea";
import { Markdown, headingId } from "../components/Markdown";
import { useMediaQuery, usePoll } from "../hooks";
import { away } from "../server-watch";
import { when } from "./Runs";
import { SaveButton, useSaveState } from "../components/SaveButton";
import { NotFoundBlock } from "../components/NotFoundBlock";
import { Loader } from "../components/Loader";
import { LoadError } from "../components/LoadError";
import { DeletedNotice, DeletedPages } from "../components/DeletedPages";
import { WikiCompare } from "../components/WikiCompare";
import { CompanyLessons } from "../components/CompanyLessons";
import { download } from "../csv";
import { COPIED_MS, CopyLinkButton } from "../components/CopyLinkButton";
import { copyText } from "../clipboard";
import { OUTLINE_MIN, headingAt, readOutline, sectionHash, sectionLink, type OutlineEntry } from "../wiki-outline";

// snippet is only on a search row (BOS-3998): a short piece of the page around the words typed.
type PageRow = { id: string; slug: string; folder: string; title: string; ticketId: string | null; updatedAt: string; updatedBy: string | null; snippet?: string };
type Revision = { id: string; createdAt: string; agent: string | null; runId: string | null; size?: number };
// revisionCount is every version, which can be more than the first page the page carries (BOS-496).
/** BOS-3684: a ticket named in the page header, from the saved versions. */
type TicketRef = { id: string; ref: string | null; title: string };
type PageDetail = { id: string; slug: string; folder: string; title: string; body: string; updatedAt: string; updatedBy: string | null; createdAt?: string; createdBy?: string | null; createdByTicket?: TicketRef | null; createdIn?: { kind: "chat" | "outside_ticket" | "owner"; by: string | null } | null; updatedByTickets?: TicketRef[]; updatedByMore?: number; editors?: number; revisions: Revision[]; revisionCount?: number; tickets: Array<{ id: string; title: string }>; links?: string[]; missingLinks?: string[]; linkedFrom?: string[]; /** BOS-3517: present on the reserved company-lessons screen. */ companyLessons?: Array<{ text: string; approvedAt: string }> };

/** Under the page body: the pages it links to, its [[slug]]s to no page, and the pages that link to it (BOS-2366). */
/** "12 versions, 4 people"; just the count when the server did not say how many people edited. */
function historyLabel(versions: number, editors?: number): string {
  if (!editors) return String(versions);
  return `${versions} ${versions === 1 ? "version" : "versions"}, ${editors} ${editors === 1 ? "person" : "people"}`;
}

/**
 * BOS-3684: the page header's "Created by BOS-n Title" and "Updated by BOS-x, BOS-y" line, read from the saved versions
 * by the server, so a page names its ticket without the writer typing it. A page with nothing on record shows nothing.
 */
export function Provenance({ p }: { p: Pick<PageDetail, "createdByTicket" | "createdIn" | "updatedByTickets" | "updatedByMore"> }) {
  const made = p.createdByTicket;
  const where = p.createdIn;
  const updated = p.updatedByTickets ?? [];
  const link = (t: TicketRef, text: string) => (
    <a href={`#/tickets/${t.id}`} title={t.title}>
      {text}
    </a>
  );
  const createdLine = made ? (
    <>Created by {link(made, `${made.ref ? `${made.ref} ` : ""}${made.title}`)}</>
  ) : where?.kind === "chat" ? (
    <>Created in chat by {where.by}</>
  ) : where?.kind === "outside_ticket" ? (
    <>Created by {where.by}, not on a ticket</>
  ) : where?.kind === "owner" ? (
    <>Created by you, not on a ticket</>
  ) : null;
  if (!createdLine && updated.length === 0) return null;
  return (
    <p className="muted" style={{ fontSize: 13 }} aria-label="Which tickets made this page">
      {createdLine}
      {createdLine && updated.length > 0 && " · "}
      {updated.length > 0 && (
        <>
          Updated by{" "}
          {updated.map((t, i) => (
            <span key={t.id}>
              {i > 0 && ", "}
              {link(t, t.ref ?? t.title)}
            </span>
          ))}
          {(p.updatedByMore ?? 0) > 0 && ` and ${p.updatedByMore} more`}
        </>
      )}
    </p>
  );
}

function PageLinks({ companyId, p }: { companyId: string; p: PageDetail }) {
  const rows: Array<[string, string[], boolean]> = [
    ["Links to", p.links ?? [], true],
    ["Missing pages", p.missingLinks ?? [], false],
    ["Linked from", p.linkedFrom ?? [], true],
  ];
  if (rows.every(([, slugs]) => !slugs.length)) return null;
  return (
    <section aria-label="Links" style={{ borderTop: "1px solid var(--line)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 6, fontSize: 14 }}>
      <h3 style={{ fontSize: 15, fontWeight: 600 }}>Links</h3>
      {rows.map(([label, slugs, live]) =>
        slugs.length ? (
          <p key={label}>
            <span className="muted">{label}: </span>
            {slugs.map((s, i) => (
              <span key={s}>
                {i > 0 && ", "}
                {live ? <a href={`#/wiki/${companyId}/${s}`}>{s}</a> : <span title="No page has this address yet">{s} (no such page)</span>}
              </span>
            ))}
          </p>
        ) : null,
      )}
    </section>
  );
}
type OldVersion = { id: string; title: string; body: string; createdAt: string; agent: string | null };

type Draft = { title: string; body: string; folder: string };

function Editor({ draftKey, initial, folders, onSave, onCancel, saveLabel }: { draftKey: string; initial: Draft; folders: string[]; onSave: (v: Draft) => Promise<void>; onCancel: () => void; saveLabel: string }) {
  // The page being written is kept in this browser (BOS-773), so a reload or an update swap doesn't
  // take it; it goes once the page is saved or the owner cancels on purpose.
  const [fields, setFields, resetDraft, restored] = useFormDraft<Draft>(draftKey, initial);
  // The editor replaces the button that opened it, so focus would fall to the page top (BOS-3803):
  // put it in the title box when the editor opens, and Escape cancels like the Cancel button.
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  const { title, folder, body } = fields;
  const setTitle = (v: string) => setFields({ ...fields, title: v });
  const setFolder = (v: string) => setFields({ ...fields, folder: v });
  const setBody = (v: string) => setFields({ ...fields, body: v });
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    onSave({ title: title.trim(), body, folder })
      .then(() => resetDraft())
      .catch((err: Error) => setError(err.message));
  };
  return (
    <form className="card wiki-editor" onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && !e.defaultPrevented && onCancel()} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {restored && (
        <p className="muted" role="status" style={{ margin: 0, fontSize: 13 }}>
          Draft restored. It stays in this browser until you save the page or discard it.{" "}
          <button type="button" className="link" style={{ padding: 0 }} onClick={resetDraft}>
            Discard draft
          </button>
        </p>
      )}
      <div className="field">
        <label htmlFor="wiki-title">Title</label>
        <input ref={titleRef} id="wiki-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="wiki-folder">Folder</label>
        <input id="wiki-folder" value={folder} maxLength={400} list="wiki-folders" placeholder="Top level. Use / for folders inside folders, e.g. Research/Competitors" onChange={(e) => setFolder(e.target.value)} />
        <datalist id="wiki-folders">
          {folders.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </div>
      <div style={{ display: "flex", gap: 8 }} role="group" aria-label="Editor view">
        <button type="button" className={`btn${preview ? "" : " primary"}`} aria-pressed={!preview} onClick={() => setPreview(false)}>
          Write
        </button>
        <button type="button" className={`btn${preview ? " primary" : ""}`} aria-pressed={preview} onClick={() => setPreview(true)}>
          Preview
        </button>
      </div>
      {preview ? (
        <Markdown text={body || "_Nothing yet._"} />
      ) : (
        <>
          <label htmlFor="wiki-body" className="sr-only">
            Page text, in Markdown
          </label>
          {/* The whole page (title, folder and body) is kept by the form draft above, so this box must not
              write a second, clashing entry under the same key: it only displays the form's body. */}
          <DraftTextarea draftKey={null} noDraft="the editor keeps the whole page, body included, with useFormDraft under the same key" id="wiki-body" value={body} onChange={setBody} placeholder="Write in Markdown: # headings, - lists, | tables |, **bold**, [links](#/tickets/…)." />
        </>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" className="btn primary" disabled={!title.trim()}>
          {saveLabel}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** An address whose page doesn't exist: say so plainly and offer a search, rather than an empty wiki (BOS-356). */
function NotFound({ companyId, slug }: { companyId: string; slug: string }) {
  const [q, setQ] = useState("");
  const hits = usePoll(
    (signal) => (q.trim() ? api<PageRow[]>(`/api/companies/${companyId}/wiki?q=${encodeURIComponent(q.trim())}`, { signal }) : Promise.resolve([])),
    30_000,
    `not-found/${companyId}/${q}`,
  );
  const found = hits.data ?? [];
  const name = decodeURIComponent(slug) || slug;
  return (
    <NotFoundBlock
      title="Page not found"
      backHref={`#/wiki/${companyId}`}
      backLabel="Back to Wiki"
      extra={
        <>
          <div className="field" style={{ alignSelf: "stretch" }}>
            <label htmlFor="wiki-missing-q">Search the wiki</label>
            <input id="wiki-missing-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Titles and text" />
          </div>
          {q.trim() &&
            (found.length ? (
              <ul>
                {found.map((p) => (
                  <li key={p.id} style={{ fontSize: 14 }}>
                    <a href={`#/wiki/${companyId}/${p.slug}`}>{p.title}</a> <small className="muted">{p.slug}</small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No page matches "{q.trim()}".</p>
            ))}
        </>
      }
    >
      There's no wiki page at <code>{name}</code>. It may have been deleted or renamed, or the link may be from another company.
    </NotFoundBlock>
  );
}

function PageView({ companyId, slug, section, folders, go, onChanged, onNewHere }: { companyId: string; slug: string; section?: string; folders: string[]; go: (to: string) => void; onChanged: () => void; onNewHere: (folder: string) => void }) {
  const page = usePoll((signal) => api<PageDetail>(`/api/companies/${companyId}/wiki/${slug}`, { signal }), 30_000, `${companyId}/${slug}`);
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState(false);
  // Versions opened from "Show older versions", older than the first page the page carries (BOS-496).
  const [older, setOlder] = useState<{ rows: Revision[]; busy: boolean; error: string | null }>({ rows: [], busy: false, error: null });
  const [old, setOld] = useState<OldVersion | null>(null);
  const [cmp, setCmp] = useState<{ from: string; to: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => (setCmp(null), setEditing(false),setHistory(false), setOlder({ rows: [], busy: false, error: null }), setOld(null), setCopied(null)), [slug]);
  const p = page.data;
  const versions = [...(p?.revisions ?? []), ...older.rows];
  const hasMore = !!p && versions.length < (p.revisionCount ?? p.revisions.length);
  const showMore = async () => {
    if (!p) return;
    setOlder((o) => ({ ...o, busy: true, error: null }));
    try {
      const rows = await api<Revision[]>(`/api/companies/${companyId}/wiki/${slug}?versions=1&offset=${versions.length}`);
      // Drop any overlap, so a save made while paging can't list a version twice.
      setOlder((o) => ({ rows: [...o.rows, ...rows.filter((r) => !p.revisions.some((x) => x.id === r.id) && !o.rows.some((x) => x.id === r.id))], busy: false, error: null }));
    } catch (err) {
      setOlder((o) => ({ ...o, busy: false, error: (err as Error).message }));
    }
  };
  // A link can name a section (slug#Heading); land on that heading once the page has rendered.
  useEffect(() => {
    if (!p || !section) return;
    const wanted = headingId(section);
    const heading = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].find((h) => h.id === wanted || h.textContent?.trim().toLowerCase() === section.trim().toLowerCase());
    heading?.scrollIntoView({ block: "start" });
  }, [p?.id, section]);

  // "On this page" (BOS-2443): read from the rendered body, so its ids are the ones the headings carry.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  const shownBody = (old ?? p)?.body;
  useEffect(() => setOutline(bodyRef.current ? readOutline(bodyRef.current) : []), [shownBody, editing]);
  // Indent from the page's top heading level, so a page that starts at ## isn't pushed in a step.
  const topLevel = Math.min(...outline.map((o) => o.level));
  // The address changes with replaceState, not location.hash: a hash change re-routes and remounts the page,
  // which would load it again just to scroll. The landing effect above handles the same address when opened.
  const jump = (e: OutlineEntry) => {
    if (!p || !bodyRef.current) return;
    headingAt(bodyRef.current, e.index)?.scrollIntoView({ block: "start" });
    window.history.replaceState(window.history.state, "", sectionHash(companyId, p.slug, e.id));
  };
  // The button the editor replaces: focus goes into the editor on open and back here when it closes (BOS-3803).
  const editBtn = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) editBtn.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const [copied, setCopied] = useState<{ id: string; ok: boolean; link: string; title: string } | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const copySection = async (id: string, title: string) => {
    if (!p) return;
    const link = sectionLink(companyId, p.slug, id);
    const ok = await copyText(link);
    clearTimeout(copiedTimer.current);
    setCopied({ id, ok, link, title });
    if (ok) copiedTimer.current = setTimeout(() => setCopied(null), COPIED_MS);
  };
  // Inside each heading: an icon only, so it adds nothing to the heading's text (the outline and landing read it).
  // If copying fails here, the address shows beside the heading, selected, to copy by hand.
  const sectionAction = (id: string, title: string) => (
    <>
      <button type="button" className="heading-link" aria-label={`Copy link to this section (${title.trim()})`} title="Copy link to this section" onClick={() => void copySection(id, title)}>
        {copied?.id === id && copied.ok ? <Check size={15} aria-hidden /> : <LinkIcon size={15} aria-hidden />}
      </button>
      {copied?.id === id && !copied.ok && (
        <input className="mono heading-link-field" aria-label="Section address" readOnly value={copied.link} autoFocus onFocus={(e) => e.currentTarget.select()} />
      )}
    </>
  );

  const save = async (v: Draft) => {
    // The owner is replacing the page they just edited, so the agent shrink guard never blocks their own save.
    const saved = await api<{ slug: string }>(`/api/companies/${companyId}/wiki/${slug}`, { method: "PUT", body: { ...v, replace: true } });
    setEditing(false);
    setOld(null);
    onChanged();
    // Moving it to another folder changes its address.
    if (saved.slug !== slug) go(`wiki/${companyId}/${saved.slug}`);
    else page.reload();
  };
  const remove = async () => {
    const from = p?.linkedFrom?.length ?? 0;
    const linkedHere = from ? ` ${from} ${from === 1 ? "page links" : "pages link"} here.` : "";
    if (!p || !window.confirm(`Delete "${p.title}"?${linkedHere} It waits 30 days under Deleted pages, where you can restore it.`)) return;
    try {
      await api(`/api/companies/${companyId}/wiki/${slug}`, { method: "DELETE" });
      onChanged();
      go(`wiki/${companyId}`);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  // A version that fails to open says so, instead of the click looking dead (BOS-430).
  const showOld = async (id: string) => {
    setError(null);
    try {
      setOld(await api<OldVersion>(`/api/companies/${companyId}/wiki-revisions/${id}`));
    } catch {
      setError("Couldn't open that version. Try again; nothing on the page has changed.");
    }
  };
  // Putting a version back goes through restore, so the old text comes back even if it looks like a shrink,
  // and the restore is a new version of its own that can be undone (BOS-430).
  const restoreOld = async (revisionId: string) => {
    setError(null);
    try {
      await api(`/api/companies/${companyId}/wiki-restore`, { method: "POST", body: { slug, revisionId } });
      setOld(null);
      setHistory(true);
      onChanged();
      page.reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (page.error) return page.error.status === 404 ? <NotFound companyId={companyId} slug={slug} /> : away(page.error) ? null : <LoadError what="the page" message={page.error.message} onRetry={page.reload} />;
  if (!p) return <Loader label="Loading the page" />;
  if (p.slug === "company-lessons" && p.companyLessons) return <CompanyLessons companyId={companyId} />;
  if ("deleted" in p) return <DeletedNotice companyId={companyId} slug={slug} stub={p as never} onRestored={() => (onChanged(), page.reload())} />;
  if (editing) return <Editor draftKey={`wiki/${companyId}/${slug}`} initial={{ title: p.title, body: p.body, folder: p.folder }} folders={folders} onSave={save} onCancel={() => setEditing(false)} saveLabel="Save page" />;
  return (
    <article className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <header style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-start", justifyContent: "space-between" }}>
        <div>
          {p.folder && (
            <p className="label" aria-label="Folder">
              {p.folder.split("/").join(" / ")}
            </p>
          )}
          <h2 style={{ fontSize: 22, fontWeight: 600 }}>{p.title}</h2>
          <p className="muted" style={{ fontSize: 13 }}>
            {p.createdAt && (
              <>
                Created {new Date(p.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}
                {p.createdBy ? ` by ${p.createdBy}` : ""} ·{" "}
              </>
            )}
            Changed {when(p.updatedAt)} by {p.updatedBy ?? "you"}
            {p.tickets.length > 0 && (
              <>
                {" · for "}
                {p.tickets.map((t, i) => (
                  <span key={t.id}>
                    {i > 0 && ", "}
                    <a href={`#/tickets/${t.id}`}>{t.title}</a>
                  </span>
                ))}
              </>
            )}
          </p>
          <Provenance p={p} />
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-start" }}>
          <button ref={editBtn} type="button" className="btn" onClick={() => setEditing(true)}>
            Edit
          </button>
          <CopyLinkButton />
          <button type="button" className="btn" onClick={() => onNewHere(p.folder)}>
            New page here
          </button>
          <button type="button" className="btn" aria-expanded={history} onClick={() => setHistory((h) => !h)}>
            History ({historyLabel(p.revisionCount ?? p.revisions.length, p.editors)})
          </button>
          <button type="button" className="btn" onClick={() => download(`${p.slug.replace(/\//g, "-")}.md`, p.body, "text/markdown;charset=utf-8")}>
            Download
          </button>
          <button type="button" className="btn" onClick={() => void remove()}>
            Delete
          </button>
        </div>
      </header>
      {history && (
        <section aria-label="History" style={{ borderTop: "1px solid var(--line)", paddingTop: 10 }}>
          <ul style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {versions.map((r, i) => (
              <li key={r.id} style={{ fontSize: 14 }}>
                <button type="button" className="link" onClick={() => void showOld(r.id)}>
                  {when(r.createdAt)}
                </button>{" "}
                by {r.agent ?? "you"}
                {typeof r.size === "number" && <span className="muted"> · {r.size.toLocaleString("en-GB")} characters</span>}
                {i === 0 && " (current)"}
                {versions[i + 1] && (
                  <>
                    {" · "}
                    <button type="button" className="link" onClick={() => setCmp({ from: (versions[i + 1] as Revision).id, to: r.id })}>
                      Compare
                    </button>
                  </>
                )}
                {r.runId && (
                  <>
                    {" · "}
                    <a href={`#/runs/${r.runId}`}>run</a>
                  </>
                )}
              </li>
            ))}
          </ul>
          {/* Every save is kept, so the oldest is always reachable: page further back to find it (BOS-496). */}
          {hasMore && (
            <button type="button" className="btn" disabled={older.busy} onClick={() => void showMore()}>
              {older.busy ? <Loader label="Loading versions" size={16} /> : `Show older versions (${(p.revisionCount ?? versions.length) - versions.length} more)`}
            </button>
          )}
          {older.error && (
            <p className="error" role="alert">
              {older.error}
            </p>
          )}
        </section>
      )}
      {cmp && (
        <WikiCompare
          companyId={companyId}
          versions={versions}
          from={cmp.from}
          to={cmp.to}
          onClose={() => setCmp(null)}
          onRestore={(id) => {
            setCmp(null);
            void restoreOld(id);
          }}
        />
      )}
      {old && (
        <div className="banner" role="status" style={{ flexWrap: "wrap" }}>
          <span>
            You're looking at the version from {when(old.createdAt)} by {old.agent ?? "you"}.
          </span>
          <button type="button" className="btn primary" onClick={() => void restoreOld(old.id)}>
            Put this version back
          </button>
          <button type="button" className="btn" onClick={() => setOld(null)}>
            Back to the current one
          </button>
        </div>
      )}
      {outline.length >= OUTLINE_MIN && (
        <details className="wiki-outline">
          <summary>On this page ({outline.length})</summary>
          <ul>
            {outline.map((e) => (
              <li key={e.index} style={{ paddingLeft: (e.level - topLevel) * 16 }}>
                <a
                  href={sectionHash(companyId, p.slug, e.id)}
                  onClick={(ev) => {
                    ev.preventDefault();
                    jump(e);
                  }}
                >
                  {e.text}
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
      <span className="sr-only" role="status">
        {copied ? (copied.ok ? `Link to "${copied.title.trim()}" copied.` : "Couldn't copy here. The address is shown beside the heading, selected, to copy by hand.") : ""}
      </span>
      <div ref={bodyRef}>
        <Markdown text={(old ?? p).body} linkContext={{ companyId }} headingAction={sectionAction} />
      </div>
      {!old && <PageLinks companyId={companyId} p={p} />}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

/** Not a stored page: the server builds it when asked (R84). "~" can't appear in a page address. */
const BRIEF = "~brief";

type Semantic = { enabled: boolean; baseUrl: string; model: string; dims: number; secretId: string | null; ownerAnswers: boolean; ticketMeaning: boolean; status?: { pages: number; indexed: number; lastError: { message: string; at: string } | null } };

/** Semantic search: off by default. The key is a secret from the encrypted store. */
function SemanticSettings({ companyId }: { companyId: string }) {
  // Polled while open, so the indexed count moves as pages are embedded in the background.
  const cur = usePoll((signal) => api<Semantic>(`/api/companies/${companyId}/wiki-semantic`, { signal }), 15_000, `sem-${companyId}`);
  const secrets = usePoll((signal) => api<Array<{ id: string; name: string }>>("/api/secrets", { signal }), 600_000, "secrets");
  const [v, setV] = useState<Semantic | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const sv = useSaveState(v);
  // Only the first load fills the form, so a background refresh never overwrites an edit in progress.
  useEffect(() => {
    if (!cur.data || v) return;
    setV(cur.data);
    sv.reset(cur.data);
  }, [cur.data]);
  const status = cur.data?.status;
  const [busy, setBusy] = useState(false);
  if (!v) return null;
  const save = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    api(`/api/companies/${companyId}/wiki-semantic`, { method: "PUT", body: { enabled: v.enabled, baseUrl: v.baseUrl, model: v.model, secretId: v.secretId, ownerAnswers: v.ownerAnswers, ticketMeaning: v.ticketMeaning } })
      .then(
        () => (sv.markSaved(), setMsg(v.enabled || v.ownerAnswers || v.ticketMeaning ? "Saved. Embedding runs in the background." : "Saved.")),
        (err: Error) => setMsg(err.message),
      )
      .finally(() => setBusy(false));
  };
  return (
    <details className="card">
      <summary>Semantic search</summary>
      <form onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p className="muted">Wiki text is sent to the provider below to be embedded, and so are search words. Full-text search keeps working if it fails.</p>
        <label>
          <input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Search by meaning as well as words
        </label>
        <label>
          <input type="checkbox" checked={v.ownerAnswers} onChange={(e) => setV({ ...v, ownerAnswers: e.target.checked })} /> Also search your past answers by meaning
        </label>
        <small className="muted" style={{ marginTop: -8 }}>
          Before anyone asks you something, Boss Man checks whether you already answered it (cards, ticket messages, chat and the CEO's notes). That check always matches by words. Tick this to also catch the same question in different words: your answers and messages are then sent to the provider below too. Off by default.
        </small>
        <label>
          <input type="checkbox" checked={v.ticketMeaning} onChange={(e) => setV({ ...v, ticketMeaning: e.target.checked })} /> Also search tickets and the CEO's earlier advice by meaning
        </label>
        <small className="muted" style={{ marginTop: -8 }}>
          Before the CEO creates a ticket, Boss Man checks for open or recently finished tickets with similar titles. Tick this to also catch the same idea in different words, and to show the CEO the closest tickets, wiki pages and its own earlier advice to you when you write to it. Ticket text and the CEO's replies are then sent to the provider below. Needs the API key below; it is saved with the rest. Off by default.
        </small>
        <div className="field">
          <label htmlFor="sem-url">Provider address</label>
          <input id="sem-url" value={v.baseUrl} onChange={(e) => setV({ ...v, baseUrl: e.target.value })} />
          <small className="muted">Any OpenAI-compatible /embeddings service. Google's own: https://generativelanguage.googleapis.com/v1beta/openai (model gemini-embedding-001).</small>
        </div>
        <div className="field">
          <label htmlFor="sem-model">Model (768 dimensions)</label>
          <input id="sem-model" value={v.model} onChange={(e) => setV({ ...v, model: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="sem-key">API key</label>
          <select id="sem-key" value={v.secretId ?? ""} onChange={(e) => setV({ ...v, secretId: e.target.value || null })}>
            <option value="">None</option>
            {(secrets.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          {!v.secretId && <small className="muted">Add the key under Secrets first, then pick it here.</small>}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <SaveButton {...sv} busy={busy} />
          <button type="button" className="btn" onClick={() => api(`/api/companies/${companyId}/wiki-semantic/reindex`, { method: "POST" }).then(() => setMsg("Re-embedding all pages."), (err: Error) => setMsg(err.message))}>
            Re-embed all
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() =>
              api<{ ok: boolean; message: string }>(`/api/companies/${companyId}/wiki-semantic/test`, { method: "POST" }).then(
                (r) => (setMsg(r.message), cur.reload()),
                (err: Error) => setMsg(err.message),
              )
            }
          >
            Test
          </button>
        </div>
        {msg && <p role="status">{msg}</p>}
        {cur.data?.enabled && status && (
          <p className={status.lastError ? "error" : "muted"} style={{ fontSize: 14 }}>
            {status.indexed} of {status.pages} pages indexed.
            {status.lastError ? ` Last error (${new Date(status.lastError.at).toLocaleString()}): ${status.lastError.message}. Full-text search is still working.` : status.indexed < status.pages ? " The rest are being embedded." : " Up to date."}
          </p>
        )}
      </form>
    </details>
  );
}

function BriefView({ companyId }: { companyId: string }) {
  const brief = usePoll((signal) => api<{ markdown: string }>(`/api/companies/${companyId}/brief`, { signal }), 30_000, companyId);
  if (brief.error && !away(brief.error)) return <LoadError what="the company brief" message={brief.error.message} onRetry={brief.reload} />;
  if (!brief.data) return <Loader label="Loading the company brief" />;
  return (
    <article className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <h2 style={{ fontSize: 22, fontWeight: 600 }}>Agents' briefing</h2>
      <Markdown text={brief.data.markdown} linkContext={{ companyId }} />
    </article>
  );
}

type Folder = { key: string; name: string; path: string; folders: Folder[]; pages: PageRow[] };

/** Pages arranged by folder; folders that differ only in case are one folder. */
function tree(pages: PageRow[]): Folder {
  const root: Folder = { key: "", name: "", path: "", folders: [], pages: [] };
  for (const p of pages) {
    let at = root;
    for (const part of p.folder ? p.folder.split("/") : []) {
      const key = `${at.key}/${part.toLowerCase()}`;
      let next = at.folders.find((f) => f.key === key);
      if (!next) at.folders.push((next = { key, name: part, path: at.path ? `${at.path}/${part}` : part, folders: [], pages: [] }));
      at = next;
    }
    at.pages.push(p);
  }
  const sort = (f: Folder) => {
    f.folders.sort((a, b) => a.name.localeCompare(b.name));
    f.pages.sort((a, b) => a.title.localeCompare(b.title));
    f.folders.forEach(sort);
  };
  sort(root);
  return root;
}

const countPages = (f: Folder): number => f.pages.length + f.folders.reduce((n, x) => n + countPages(x), 0);

/** The folders the reader has opened or closed by hand; until they do, open ones are picked for them. */
type OpenFolders = Record<string, boolean>;

/** Which folders are open. A folder the reader has touched keeps their choice; the rest open when the page in them is open. */
function folderOpen(over: OpenFolders, key: string, currentFolder: string): boolean {
  return over[key] ?? `${currentFolder}/`.startsWith(`${key.slice(1)}/`);
}

const RECENT_KEY = "wiki-recent-open";

const DAY_MS = 86_400_000;
export const STALE_DAYS = 30;
const STALE_SHOWN = 20;

/** Pages last changed more than 30 days before `now`, oldest first, each with whole days since the change. */
export function stalePages<T extends { updatedAt: string }>(pages: T[], now: number): { page: T; days: number }[] {
  return pages
    .map((page) => ({ page, at: Date.parse(page.updatedAt) }))
    .filter((x) => Number.isFinite(x.at) && now - x.at > STALE_DAYS * DAY_MS)
    .sort((a, b) => a.at - b.at)
    .map((x) => ({ page: x.page, days: Math.floor((now - x.at) / DAY_MS) }));
}

/** "Not changed in 30 days (N)": the stalest pages first, 20 shown and the rest behind "Show all". */
function StalePages({ pages, companyId, current, onPick }: { pages: PageRow[]; companyId: string; current: string | undefined; onPick: () => void }) {
  const [all, setAll] = useState(false);
  const stale = stalePages(pages, Date.now());
  const shown = all ? stale : stale.slice(0, STALE_SHOWN);
  return (
    <details className="wiki-recent wiki-stale">
      <summary>Not changed in {STALE_DAYS} days ({stale.length})</summary>
      {stale.length === 0 && <p className="muted">No page is older than {STALE_DAYS} days.</p>}
      <ul>
        {shown.map(({ page: p, days }) => (
          <li key={p.id}>
            <a href={`#/wiki/${companyId}/${p.slug}`} aria-current={p.slug === current ? "page" : undefined} onClick={onPick} title={p.title}>
              <span className="t">{p.title}</span>
              <small>
                {p.folder ? `${p.folder} · ` : ""}
                {days} days ago by {p.updatedBy ?? "you"}
              </small>
            </a>
          </li>
        ))}
      </ul>
      {stale.length > STALE_SHOWN && (
        <button type="button" className="chip" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${stale.length}`}
        </button>
      )}
    </details>
  );
}

/** The 10 pages changed last, newest first, above the folders. Collapsible; the choice is kept in this browser. */
function RecentlyChanged({ pages, companyId, current, onPick }: { pages: PageRow[]; companyId: string; current: string | undefined; onPick: () => void }) {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(RECENT_KEY) !== "closed";
    } catch {
      return true;
    }
  });
  const recent = [...pages].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 10);
  if (recent.length === 0) return null;
  return (
    <details
      className="wiki-recent"
      open={open || undefined}
      onToggle={(e) => {
        const now = (e.target as HTMLDetailsElement).open;
        if (now === open) return;
        setOpen(now);
        try {
          localStorage.setItem(RECENT_KEY, now ? "open" : "closed");
        } catch {
          // Private mode: the choice just isn't kept.
        }
      }}
    >
      <summary>Recently changed</summary>
      <ul>
        {recent.map((p) => (
          <li key={p.id}>
            <a href={`#/wiki/${companyId}/${p.slug}`} aria-current={p.slug === current ? "page" : undefined} onClick={onPick} title={p.title}>
              <span className="t">{p.title}</span>
              <small>
                {p.folder ? `${p.folder} · ` : ""}changed {when(p.updatedAt)} by {p.updatedBy ?? "you"}
              </small>
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}

type LinkHealthData = { missing: { slug: string; title: string; target: string }[]; missingTotal: number; orphans: { slug: string; title: string }[]; orphansTotal: number };

const more = (shown: number, total: number) => (total > shown ? <p className="muted">and {total - shown} more</p> : null);

/**
 * The whole wiki's [[links]] to no page (with the page each is on) and pages nothing links to (BOS-2395).
 * Closed by default and loads only once opened: it reads every page body on the server.
 */
export function LinkHealth({ companyId, onPick }: { companyId: string; onPick: () => void }) {
  const [open, setOpen] = useState(false);
  const empty: LinkHealthData = { missing: [], missingTotal: 0, orphans: [], orphansTotal: 0 };
  const health = usePoll((signal) => (open ? api<LinkHealthData>(`/api/companies/${companyId}/wiki-link-health`, { signal }) : Promise.resolve(empty)), 60_000, `wiki-link-health/${companyId}/${open}`);
  const d = open ? health.data : undefined;
  const page = (slug: string) => `#/wiki/${companyId}/${slug}`;
  return (
    <details className="wiki-link-health" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Link health</summary>
      {open && health.error && !away(health.error) && <LoadError what="link health" message={health.error.message} onRetry={health.reload} />}
      {d && (
        <>
          <h3 style={{ fontSize: 14, margin: "8px 0 4px" }}>
            {d.missingTotal} missing-page link{d.missingTotal === 1 ? "" : "s"}
          </h3>
          {d.missingTotal === 0 ? (
            <p className="muted">No broken links</p>
          ) : (
            <ul>
              {d.missing.map((m, i) => (
                <li key={`${m.slug}\n${m.target}\n${i}`}>
                  <a href={page(m.slug)} onClick={onPick} title={m.title}>
                    <span className="t">{m.title}</span>
                  </a>
                  {/* The missing slug is plain text: there is no page to open. */}
                  <small className="muted" style={{ display: "block", overflowWrap: "anywhere" }}>
                    links to <code>{m.target}</code>
                  </small>
                </li>
              ))}
            </ul>
          )}
          {more(d.missing.length, d.missingTotal)}
          <h3 style={{ fontSize: 14, margin: "8px 0 4px" }}>
            {d.orphansTotal} page{d.orphansTotal === 1 ? "" : "s"} nothing links to
          </h3>
          {d.orphansTotal === 0 ? (
            <p className="muted">Every page is linked from somewhere</p>
          ) : (
            <ul>
              {d.orphans.map((o) => (
                <li key={o.slug}>
                  <a href={page(o.slug)} onClick={onPick} title={o.title}>
                    <span className="t">{o.title}</span>
                    <small>{o.slug}</small>
                  </a>
                </li>
              ))}
            </ul>
          )}
          {more(d.orphans.length, d.orphansTotal)}
        </>
      )}
    </details>
  );
}

/** While a search is in the box: the matches as a flat list, best first (BOS-3998), with folder and a snippet each. */
function SearchResults({ pages, companyId, current, onPick }: { pages: PageRow[]; companyId: string; current: string | undefined; onPick: () => void }) {
  return (
    <>
      <p className="muted wiki-match-count" role="status">
        {pages.length} {pages.length === 1 ? "page matches" : "pages match"}
      </p>
      <ul className="wiki-results">
        {pages.map((p) => (
          <li key={p.id}>
            <a href={`#/wiki/${companyId}/${p.slug}`} aria-current={p.slug === current ? "page" : undefined} onClick={onPick} title={p.title}>
              <span className="t">{p.title}</span>
              {p.folder && <small className="wiki-results-folder">{p.folder}</small>}
              {p.snippet && <small className="wiki-results-snippet">{p.snippet}</small>}
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}

function TreeList({ folder, companyId, current, currentFolder, over, onToggle, onPick }: { folder: Folder; companyId: string; current: string | undefined; currentFolder: string; over: OpenFolders; onToggle: (key: string, open: boolean) => void; onPick: () => void }) {
  return (
    <ul>
      {folder.folders.map((f) => (
        <li key={f.key}>
          <details
            open={folderOpen(over, f.key, currentFolder) || undefined}
            onToggle={(e) => {
              const open = (e.target as HTMLDetailsElement).open;
              if (open !== folderOpen(over, f.key, currentFolder)) onToggle(f.key, open);
            }}
          >
            <summary>
              {f.name} <span className="muted">({countPages(f)})</span>
            </summary>
            <TreeList folder={f} companyId={companyId} current={current} currentFolder={currentFolder} over={over} onToggle={onToggle} onPick={onPick} />
          </details>
        </li>
      ))}
      {folder.pages.map((p) => (
        <li key={p.id}>
          <a href={`#/wiki/${companyId}/${p.slug}`} aria-current={p.slug === current ? "page" : undefined} onClick={onPick} title={p.title}>
            <span className="t">{p.title}</span>
            <small>
              {when(p.updatedAt)} · {p.updatedBy ?? "you"}
            </small>
          </a>
        </li>
      ))}
    </ul>
  );
}

export function Wiki({ companies, companyId, slug, go }: { companies: Company[]; companyId: string | undefined; slug: string | undefined; go: (to: string) => void }) {
  // A link can arrive as slug#Heading; the page is the slug, and the rest is the section to land on.
  const hashAt = slug?.indexOf("#") ?? -1;
  const pageSlug = hashAt >= 0 ? slug!.slice(0, hashAt) : slug;
  const rawSection = hashAt >= 0 ? slug!.slice(hashAt + 1) : undefined;
  const section = rawSection
    ? (() => {
        try {
          return decodeURIComponent(rawSection);
        } catch {
          return rawSection;
        }
      })()
    : undefined;
  const company = companies.find((c) => c.id === companyId) ?? companies[0];
  const [q, setQ] = useState("");
  // The page list is a drawer below 1180px, the same mark the rest of the app calls a tablet or folded phone.
  const narrow = useMediaQuery("(max-width: 1180px)");
  const [drawer, setDrawer] = useState(false);
  const drawerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // Folders the reader has opened or closed by hand, so the drawer reopens with the same ones open.
  const [over, setOver] = useState<OpenFolders>({});
  // The folder a new page starts in, or null when no page is being created.
  const [creating, setCreating] = useState<string | null>(null);
  const closeDrawer = () => setDrawer(false);
  const onToggleFolder = (key: string, open: boolean) => setOver((o) => ({ ...o, [key]: open }));
  useEffect(() => {
    if (!narrow) setDrawer(false);
  }, [narrow]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDrawer(false);
      toggleRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);
  const list = usePoll(
    (signal) => (company ? api<PageRow[]>(`/api/companies/${company.id}/wiki${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`, { signal }) : Promise.resolve([])),
    30_000,
    `${company?.id ?? "none"}/${q}`,
  );
  const pages = list.data ?? [];
  // Searching widens the page list, where every title, folder and snippet shows whole (BOS-3998); it used to widen
  // only while the mouse was over it or the box had focus, so whether the best match's title fitted on one line
  // depended on the reader's pointer, and a read mid-way through the width change caught it wrapping (BOS-4198).
  const searching = q.trim().length > 0;
  // BOS-2828: the maintainer banner turns the agent on in one press (a plain un-pause, as on the Agents page).
  const maintainer = company?.agents.find((a) => a.duty === "wiki" && a.paused);
  const [turnedOn, setTurnedOn] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const turnOn = async () => {
    if (!maintainer) return;
    setStarting(true);
    setStartError(null);
    try {
      await api(`/api/agents/${maintainer.id}`, { method: "PATCH", body: { paused: false } });
      setTurnedOn(true);
    } catch (e) {
      setStartError(e instanceof Error ? e.message : "unknown error");
    } finally {
      setStarting(false);
    }
  };
  // With no page chosen, open the owner's most recently changed page; the brief is a last resort, not the front door.
  // Taken from the unfiltered list only: typing in the Search box must not swap the right pane to the best match.
  const landingRef = useRef<string | null>(null);
  if (!q.trim() && list.data) landingRef.current = [...pages].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]?.slug ?? null;
  const latest = landingRef.current ? { slug: landingRef.current } : undefined;
  const folders = [...new Set(pages.map((p) => p.folder).filter(Boolean))].sort();
  const create = async (v: Draft) => {
    const p = await api<{ slug: string }>(`/api/companies/${company!.id}/wiki`, { method: "POST", body: v });
    setCreating(null);
    list.reload();
    go(`wiki/${company!.id}/${p.slug}`);
  };

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Wiki</h1>
          <p className="sub">The company's shared pages: research, specs, how-tos. Agents write here too, and a page written for a task shows on that task.</p>
        </div>
      </header>
      {maintainer && !turnedOn && (
        <p className="banner" role="status">
          <span>
            The Wiki Maintainer (keeps these pages tidy) is off.{" "}
            <button type="button" className="btn" disabled={starting} onClick={() => void turnOn()}>
              Turn it on
            </button>{" "}
            {startError ? (
              <>
                It didn't start ({startError}). Choose its model and press Start on the <a href="#/agents">Agents</a> page.
              </>
            ) : (
              <>It files finished work and keeps an Index page. It runs on the same account as your CEO unless you change it on the <a href="#/agents">Agents</a> page.</>
            )}
          </span>
        </p>
      )}
      {!company ? (
        <NoCompany />
      ) : (
        <div className="wiki">
          {narrow && (
            <button ref={toggleRef} type="button" className="btn wiki-menu-toggle" aria-expanded={drawer} aria-controls="wiki-pages" aria-label={drawer ? "Hide pages" : "Show pages"} onClick={() => setDrawer((d) => !d)}>
              <MenuIcon size={18} strokeWidth={2} aria-hidden="true" />
              <span>{drawer ? "Hide pages" : "Show pages"}</span>
            </button>
          )}
          {narrow && drawer && <div className="wiki-scrim" onClick={closeDrawer} aria-hidden="true" />}
          <nav
            ref={drawerRef}
            id="wiki-pages"
            className={`card wiki-list${narrow ? " wiki-drawer" : ""}${narrow && drawer ? " open" : ""}${searching ? " wiki-list-searching" : ""}`}
            aria-label="Pages"
            aria-hidden={narrow && !drawer ? true : undefined}
            onClick={(e) => {
              // Picking a page closes the drawer; so does starting a new one.
              if (!narrow || !(e.target as HTMLElement).closest("a")) return;
              setDrawer(false);
            }}
          >
            <button type="button" className="btn primary" onClick={() => (setCreating(""), closeDrawer())}>
              New page
            </button>
            <div className="field">
              <label htmlFor="wiki-q">Search</label>
              <input id="wiki-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Titles and text" />
            </div>
            {list.error && !away(list.error) && <LoadError what="the page list" message={list.error.message} onRetry={list.reload} />}
            {list.data && pages.length === 0 && <p className="muted">{q.trim() ? "No page matches." : "No pages yet."}</p>}
            <SemanticSettings companyId={company.id} />
            {!q.trim() && <RecentlyChanged pages={pages} companyId={company.id} current={creating === null ? pageSlug : undefined} onPick={() => (setCreating(null), closeDrawer())} />}
            {!q.trim() && pages.length > 0 && <StalePages pages={pages} companyId={company.id} current={creating === null ? pageSlug : undefined} onPick={() => (setCreating(null), closeDrawer())} />}
            {q.trim() ? (
              pages.length > 0 && <SearchResults pages={pages} companyId={company.id} current={creating === null ? pageSlug : undefined} onPick={() => (setCreating(null), closeDrawer())} />
            ) : (
              <TreeList
                folder={tree(pages)}
                companyId={company.id}
                current={creating === null ? pageSlug : undefined}
                currentFolder={(creating ?? pages.find((p) => p.slug === pageSlug)?.folder ?? "").toLowerCase()}
                over={over}
                onToggle={onToggleFolder}
                onPick={() => (setCreating(null), closeDrawer())}
              />
            )}
            {!q.trim() && (
              <ul>
                <li>
                  <a href={`#/wiki/${company.id}/${BRIEF}`} aria-current={pageSlug === BRIEF && creating === null ? "page" : undefined} onClick={() => (setCreating(null), closeDrawer())}>
                    Agents' briefing (written by Boss Man for your agents)
                    <small>read-only, as of now</small>
                  </a>
                </li>
              </ul>
            )}
            {!q.trim() && <LinkHealth companyId={company.id} onPick={() => (setCreating(null), closeDrawer())} />}
            <DeletedPages companyId={company.id} go={go} onChanged={list.reload} />
          </nav>
          <div>
            {creating !== null ? (
              <Editor key={creating} draftKey={`wiki-new/${company.id}/${creating}`} initial={{ title: "", body: "", folder: creating }} folders={folders} onSave={create} onCancel={() => setCreating(null)} saveLabel="Create page" />
            ) : pageSlug === BRIEF ? (
              <BriefView companyId={company.id} />
            ) : !pageSlug && !list.data ? (
              <Loader label="Loading the pages" />
            ) : !pageSlug && !latest ? (
              <div className="card" role="status">
                <p className="muted">Your agents' reports, research and how-tos will appear here.</p>
                <button type="button" className="btn primary" onClick={() => setCreating("")}>
                  New page
                </button>
              </div>
            ) : !pageSlug && latest ? (
              <PageView companyId={company.id} slug={latest.slug} section={section} folders={folders} go={go} onChanged={list.reload} onNewHere={setCreating} />
            ) : (
              <PageView companyId={company.id} slug={pageSlug!} section={section} folders={folders} go={go} onChanged={list.reload} onNewHere={setCreating} />
            )}
          </div>
        </div>
      )}
    </>
  );
}
