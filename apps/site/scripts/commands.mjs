// BOS-4138: a copyable command or download link on the website must work exactly as pasted, so a broken install command
// (a file the release does not carry, a literal `<host-ip>` in a command, a dead address) can no longer be published
// without anyone noticing. This reads the BUILT site (what a reader copies, not the source templates) plus README.md and
// the install guides in docs/, and reports, for every copyable code block:
//
//   1. a placeholder the reader has to fill in (`<host-ip>`, `YOUR_...`, `{{...}}`, `$(...)` left open): commands must
//      work exactly as pasted, so anything the reader fills in goes in a separate, labelled step, never inside a command;
//   2. a URL in the command, or a download link on the page, that does not answer 200 now. A URL built from a lookup
//      such as the "latest release tag" (`V=$(curl ... /releases ... tag_name ...)`) is resolved to the tag it finds now,
//      so each release file the command names must exist on the release the command will actually pick.
//
// Only addresses a command FETCHES are resolved: the argument to `curl` (and the `curl` inside `$(...)`), an `<a href>`
// download link on the page. An address that is only a value passed along (cosign's certificate issuer and identity, a
// Docker image name, the API call curl reads to find the tag) is not something the reader opens, so it is not checked.
//
// Nothing here is tied to one host: the repository is read from the site's own config, the network is a plain fetch, and
// every address comes from the text being checked.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// A `<...>` in a copyable command is a placeholder the reader would have to fill in, and it breaks the paste: `<host-ip>`
// is redirection, `<your pool>` is a syntax error. The gate refuses every one, with NO sanctions: the install guide's own
// convention (BOS-2735) is narrower and lives in install-commands.test.ts, but the publish gate must not share it, because
// that is how the 11 Dec `--host <host-ip>` command was let through. A worked example the guide wants to show goes in
// prose, or as a value the command reads (`NAS_IP=192.168.1.50; ... "$NAS_IP"`), never inside a command the reader copies.
const ANGLE = /<([^<>]+)>/g;

/** The `<...>` names inside `command` (each one a value the reader would have to fill in, which breaks the paste). */
export function badAnglePlaceholders(command) {
  return [...command.matchAll(ANGLE)].map((m) => m[1]);
}



// A `YOUR_...` left for the reader, a bare `{{namespace}}` (a reader placeholder, not a Go template action that runs as
// typed), or a `$(` with nothing closing it (the command breaks when pasted).
const READER_PLACEHOLDERS = [
  { pattern: /\bYOUR_[A-Z0-9_]*\b/, what: "YOUR_..." },
  { pattern: /\{\{(?!\s*(?:\.|[A-Za-z_]\w*\s))[^}]*\}\}/, what: "{{...}}" },
];
const UNCLOSED_SUB = /\$\(/g;

// The placeholders the site and docs still carry today, each owned by the ticket that removes it. The gate refuses every
// NEW one outright, but publishes while these exact ones are fixed, so the website is not held hostage to another ticket's
// work. An entry is exactly "<page> <placeholder>" as the check names it, e.g. "/guides/install-on-linux <host-ip>" or
// "docs/35-install-from-images.md <namespace>". Publishing is still refused for any dead URL, and for any placeholder that
// is not listed here. When a ticket removes one, delete its line.
//
// BOS-4138 records this list on its ticket as the one exception the spec allows ("if one is ever needed it is recorded on
// the ticket"): every entry is the pre-existing debt of BOS-4137/BOS-4209, fixed by the ticket named beside each line.
export const RECORDED_PLACEHOLDERS = [
  "/guides/install-boss-man <host-ip>", // BOS-4209: the .env heredoc's BOSSMAN_BIND
  "/guides/install-on-linux <host-ip>", // BOS-4209: the ssh line
  "/guides/install-on-linux <your user name>", // BOS-4209: the ssh line
  "/guides/install-on-proxmox <host-ip>", // BOS-4209: the ssh line
  "/guides/install-on-proxmox <your user name>", // BOS-4209: the ssh line
  "docs/00-first-time-install.md <host-ip>", // BOS-4209
  "docs/00-first-time-install.md <repo-https-url>", // BOS-4209
  "docs/00-first-time-install.md <repo-ssh-url>", // BOS-4209
  "docs/35-install-from-images.md <host-ip>", // BOS-4209
  "docs/35-install-from-images.md <namespace>", // BOS-4209
  "docs/35-install-from-images.md <your user name>", // BOS-4209
];

/** The "<page> <placeholder>" key of a placeholder problem, or "" when `problem` is not one (a dead URL, say). */
export function recordedKey(problem) {
  const m = /^(\S+): .* has a placeholder "([^"]+)"/.exec(problem);
  return m ? `${m[1]} ${m[2]}` : "";
}

/** `problems` with the recorded pending placeholders dropped: a dead URL or a new placeholder is never dropped. */
export function withoutRecorded(problems) {
  return problems.filter((p) => !RECORDED_PLACEHOLDERS.includes(recordedKey(p)));
}

/** Every copyable code block in a built HTML page: { label, text }, from each `<pre ...><code>...</code></pre>` with a Copy button. */
export function codeBlocksFromHtml(html) {
  const out = [];
  const re = /<div class="g-code">([\s\S]*?)<pre\b[^>]*>\s*<code>([\s\S]*?)<\/code><\/pre><button\b[^>]*data-copy\b/g;
  for (const m of html.matchAll(re)) {
    const label = decode(/<p class="g-code-label">([\s\S]*?)<\/p>/.exec(m[1])?.[1] ?? "").trim();
    out.push({ label, text: decode(m[2]) });
  }
  return out;
}

/** Every copyable code block in a Markdown file (the README and the docs install guides): { label, text }, label from the fence info line. */
export function codeBlocksFromMarkdown(markdown) {
  const out = [];
  const lines = markdown.split("\n");
  let i = 0;
  while (i < lines.length) {
    const fence = /^\s*```(.*)$/.exec(lines[i]);
    if (!fence) { i++; continue; }
    const label = fence[1].trim();
    const body = [];
    i++;
    while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
    if (i < lines.length) i++;
    out.push({ label, text: body.join("\n") });
  }
  return out;
}

const decode = (html) => html
  .replace(/<[^>]*>/g, "")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

// A download link points at a file: an address whose path ends in a file extension, never an HTML or PHP page.
const isDownload = (url) => /^https?:\/\/[^?#\s]+\/[^?#\s]*\.[a-z0-9]+(?:[?#].*)?$/i.test(url) && !/\.html?(?:[?#]|$)/i.test(url) && !/\.php(?:[?#]|$)/i.test(url);

/** Every download link (an `<a href>` pointing at a file, not a page) on a built page, with its anchor text. */
export function downloadLinksFromHtml(html) {
  const out = [];
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = /\shref=("([^"]*)"|'([^']*)')/i.exec(m[1])?.slice(2).find((v) => v !== undefined);
    if (!href || !isDownload(href)) continue;
    out.push({ url: href, text: decode(m[2]).trim() });
  }
  return out;
}

/** The download links in a Markdown file: an `[text](http...)` where the address ends in a file extension. */
export function downloadLinksFromMarkdown(markdown) {
  const out = [];
  for (const m of markdown.matchAll(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g)) {
    if (!isDownload(m[2])) continue;
    out.push({ url: m[2], text: m[1].trim() });
  }
  return out;
}

/** The first placeholder in `command`, or "" when it has none (a reader could paste it as it is). */
export function placeholderIn(command) {
  const angle = badAnglePlaceholders(command);
  if (angle.length) return `<${angle[0]}>`;
  for (const p of READER_PLACEHOLDERS) {
    const m = p.pattern.exec(command);
    if (m) return m[0];
  }
  for (const m of command.matchAll(UNCLOSED_SUB)) {
    if (!command.slice(m.index).includes(")")) return "$(";
  }
  return "";
}

// The GitHub API address a "latest release tag" lookup reads, if any: the first /releases endpoint a command names, which
// ends there (a query such as `?per_page=1` follows, or a quote, a space, a pipe). It is not the `/releases/download/...`
// file: that addresses github.com, not api.github.com, and a longer path such as `/releases/123` is not the list either.
const RELEASE_API = /https?:\/\/api\.github\.com\/repos\/[^/\s"'`|]+\/[^/\s"'`|]+\/releases(?![0-9A-Za-z/_-])/;

/** The GitHub API address a "latest release tag" lookup in `command` reads, or "". */
export function releaseLookupIn(command) {
  return RELEASE_API.exec(command)?.[0] ?? "";
}

// The options whose value is the next word: `-o FILE`, `--output FILE`, `-H header`, `--max-time 20`. Anything else is the
// address's own flag (`-fsSL`, `-O`), so the next word is still the address.
const TAKES_VALUE = new Set(["o", "output", "w", "write-out", "H", "header", "m", "max-time", "d", "data", "u", "user", "e", "referer", "x", "proxy", "A", "user-agent", "b", "cookie", "c", "cookie-jar", "T", "upload-file", "K", "config", "E", "cert", "r", "range"]);

// The argument of the FIRST `curl` call on `line`: the first word after it that is not a flag. `curl -fsSL -o file
// "$URL"` gives "$URL".
export function curlTarget(line) {
  const i = line.search(/\bcurl\b/);
  if (i < 0) return "";
  let rest = line.slice(i + 4).replace(/^\s+/, "");
  // Step over the options, then take the first word left: the address. Each option is stepped over with its value, when it
  // takes one: `-o FILE` and `--output FILE` name the file (never the address), `-O`/`--remote-name` name nothing (they take
  // no value, so the next word is still the address), and `-w`/`-H`/`-m`/`--max-time`/... take a value.
  for (let guard = 0; guard < 100 && rest.startsWith("-"); guard++) {
    const long = /^--([A-Za-z][\w-]*)(=[^\s]+)?(?=\s|$)/.exec(rest);
    if (long) {
      rest = rest.slice(long[0].length).replace(/^\s+/, "");
      if (!long[2] && TAKES_VALUE.has(long[1])) rest = skipWord(rest);
      continue;
    }
    const short = /^-([A-Za-z]+)(?=\s|$)/.exec(rest);
    if (!short) break;
    rest = rest.slice(short[0].length).replace(/^\s+/, "");
    // The last letter of the group takes the value (`-fsSLo FILE`, `-H h`): step over it too, unless there is nothing left.
    if (TAKES_VALUE.has(short[1][short[1].length - 1])) rest = skipWord(rest);
  }
  return shellWord(rest);
}

// The first word of `text` as the shell splits it: a `"..."`/`'...'` value is one word (its own spaces and quotes are
// inside it), and a `$(...)` in it is kept whole (its `)` is the one that closes it, not an inner `grep ... ")"`).
const shellWord = (text) => {
  if (!text) return "";
  const q = text[0] === '"' || text[0] === "'" ? text[0] : "";
  let out = "";
  for (let k = q ? 1 : 0; k < text.length; k++) {
    const ch = text[k];
    if (q && ch === q) break;
    if (!q && /\s/.test(ch)) break;
    if (ch === "$" && text[k + 1] === "(") {
      let depth = 1;
      out += "$(";
      for (k += 2; k < text.length && depth > 0; k++) {
        if (text[k] === "(") depth++;
        else if (text[k] === ")") {
          depth--;
          if (depth === 0) break;
        }
        out += text[k];
      }
      out += ")";
      continue;
    }
    out += ch;
  }
  return out.trim();
};

// `text` with its first word removed: a quoted value goes whole, so `'accept: text/plain'` is one word, not `'accept:`.
const skipWord = (text) => {
  const m = /^(?:'[^']*'|"(?:[^"\\]|\\.)*"|\S+)\s*/.exec(text);
  return m ? text.slice(m[0].length) : "";
};

// The `$( ... )` part of a curl argument, matched by its braces so a lookup nested inside another (the guide's
// `"$(curl ... | grep ... | cut ...)"` holds a `grep ... "tag_name"`, whose `(...)` is not the one that closes it) ends
// at the right `)`. Each nested `$( ... )` is blanked before the balanced walk, so none of its `)` is taken as the outer one.
function shellSubstitutions(text) {
  const out = [];
  let rest = text;
  for (let guard = 0; guard < 100; guard++) {
    const start = rest.indexOf("$(");
    if (start < 0) break;
    const inner = rest.slice(start + 2);
    let depth = 1;
    let end = -1;
    for (let k = 0; k < inner.length; k++) {
      if (inner[k] === "$" && inner[k + 1] === "(") depth++;
      else if (inner[k] === ")" && --depth === 0) { end = k; break; }
    }
    if (end < 0) break;
    const before = rest.slice(0, start);
    const body = inner.slice(0, end);
    out.push({ start: before.length, body });
    // Replace the whole lookup, start to its closing `)`, with a run of spaces: later indexes still line up with `text`.
    rest = before + " ".repeat(start + 2 + end + 1 - before.length) + rest.slice(start + 2 + end + 1);
  }
  return out;
}

// The first tag-lookup `$(...)` that sits directly before a `/` in an address: the "latest release tag" one the guide
// pipes into the download address.
function tagLookupAt(text) {
  for (const sub of shellSubstitutions(text)) {
    if (text[sub.start + 2 + sub.body.length + 1] === "/" && /\/releases\b/.test(sub.body)) return sub;
  }
  return null;
}

/**
 * The addresses a whole code block fetches, with the "latest release tag" lookup resolved to the tag it finds now.
 * `latestTag(apiUrl)` returns the tag (or "" when the lookup fails). Returns [{ url, tag, file, unresolved }].
 * `tagVar` is the tag variable set by an earlier block on the same page (`{ name: "V", lookup }`), so a later block like
 * the signature download (`curl -fsSLO .../$V/images.env.sigstore.json`) is the same release, not a name to skip.
 */
export async function fetchedUrls(command, { latestTag = async () => "", tagVar = null } = {}) {
  // `$V` (or `$v`, `$TAG`) set from the tag lookup on an earlier line, as `V=$(curl ... /releases ...)` does: the guide's
  // own pattern, so a later line naming `$V` is the same release, not a variable the reader fills in. Only the block's
  // first assignment is the release tag; the API it reads is that assignment's lookup, never the address itself. A block
  // without one of its own (the signature downloads) inherits the page's earlier one.
  const ownVar = /\b([A-Za-z_]\w*)=\$\([^)]*\/releases\b/.exec(command)?.[1];
  const varName = ownVar ?? tagVar?.name ?? "";
  const ownLookup = releaseLookupIn(command);
  const lookup = ownLookup || tagVar?.lookup || "";
  const tag = lookup ? await latestTag(lookup) : "";
  const out = [];
  for (const line of command.split("\n")) {
    const target = curlTarget(line).replace(/[.,;]+$/, "");
    if (!target) continue;
    // The tag inside the address may be a `$(...)` lookup or the `$V` set from one on an earlier line of the same block or
    // an earlier block of the page. Anything left with a `$(...)`, a `$VAR` or `<...>` in it is a placeholder the reader
    // would have to fill in (named by the placeholder rule), so it is not checked as an address here. A lookup that does
    // not feed a `/` (the API list a `$V` line reads) is never the file a reader opens, so it is left out rather than
    // resolved into a download.
    // Whether this address is built from the tag lookup: when the lookup finds no tag, its release file is unresolved, not
    // a URL to fetch with an empty tag in it.
    let usedLookup = false;
    let built = target;
    const sub = tagLookupAt(built);
    if (sub) { built = built.slice(0, sub.start) + tag + built.slice(sub.start + 2 + sub.body.length + 1); usedLookup = true; }
    if (!sub && varName && new RegExp(`\\$${varName}\\b|\\$\\{${varName}\\}`).test(built)) {
      built = built.replace(new RegExp(`\\$${varName}\\b|\\$\\{${varName}\\}`), tag);
      usedLookup = true;
    }
    built = built.replace(/[.,;]+$/, "");
    // The release list the tag lookup reads is not a file the reader opens: it is the lookup itself. (A `$(...)` inline in
    // the download address is replaced above, so this only catches a block whose curl fetches the list by itself.)
    if (lookup && built.replace(/[?].*$/, "") === lookup && !sub) continue;
    if (usedLookup && !tag) {
      // The tag slot is empty: keep the tag as a marker so the release file is named, and report it unresolved.
      const file = /^(https?:\/\/[^/]+\/[^/]+\/[^/]+\/releases\/download)\/\/(.+)$/.exec(built);
      if (file) { out.push({ url: `${file[1]}/<tag>/${file[2]}`, tag: "", file: file[2], unresolved: true }); continue; }
    }
    if (!/^https?:\/\/[^<>$\s]+$/.test(built)) continue;
    if (SKIP_TARGET.some((r) => r.test(built)) || isPrivate(built)) continue;
    // github.com/<owner>/<repo>/releases/download/<tag>/<file>
    const release = /^(https?:\/\/[^/]+\/[^/]+\/[^/]+\/releases\/download)\/([^/]+)\/(.+)$/.exec(built);
    out.push(release ? { url: built, tag: release[2], file: release[3] } : { url: built, tag: "", file: "" });
  }
  return out;
}

// A name that is not a delivery address the reader opens: an empty name in a `docker ps --format` output, or a name only a
// worked example uses (a make-believe folder `xxx`, a key that would print a secret in a log). The path part is matched
// whole (`x`, `xxx`, `your-pool`), never a real name that merely contains those letters (`mix`, `myour`).
const SKIP_TARGET = [
  /^\d+$/, // a docker ps --format "{{.Names}}  {{.Status}}" read by awk: the number is a container's index, not an address
  /^(?:x+|your[-_ ]?\w*)$/i,
];

// Fetches to a private address (this machine, or the reader's home network) are how the guide checks its own install; they
// are described in prose, never opened by the reader's browser, so they are not the site's broken links.
const isPrivate = (url) => /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url);

// A slow host must not hang the publish (publish-site.sh waits at most 20 s for each call) or the Install test workflow.
const NETWORK_TIMEOUT_MS = 20_000; // matching publish-site.sh's --max-time 20
const timeout = () => AbortSignal.timeout(NETWORK_TIMEOUT_MS);

/**
 * Default latest-release lookup: the first (newest) release the GitHub API answers, skipping drafts, as the guide's curl finds
 * it. No token: the public list. Returns "" when it does not answer.
 */
export async function githubLatestTag(apiUrl, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`${apiUrl}?per_page=10`, { headers: { accept: "application/vnd.github+json" }, signal: timeout() });
    if (!res.ok) return "";
    const list = await res.json();
    const release = (Array.isArray(list) ? list : []).find((r) => r && !r.draft);
    return release?.tag_name ? String(release.tag_name) : "";
  } catch {
    return "";
  }
}

/** Checks one URL answers 200 now. Returns "" when it does, or a short reason. */
export async function urlProblem(url, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(url, { method: "GET", redirect: "follow", signal: timeout() });
    // Only the status is wanted: drop the body at once, so a large release file or tarball is not downloaded in full.
    await res.body?.cancel?.();
    if (res.status === 200) return "";
    if (res.status === 404 && /\/releases\/download\//.test(url)) return "HTTP 404: the release does not carry this file";
    return `HTTP ${res.status}`;
  } catch (err) {
    return `could not be reached (${err instanceof Error ? err.message : String(err)})`;
  }
}

/**
 * The problems in one page: each copyable block with a placeholder or a dead fetched address, and each dead download link.
 * `page` names the page, `blocks` are its copyable blocks, `links` its download links; `urlResults` is shared across pages
 * so one address is fetched once.
 */
export async function checkPage(page, { blocks, links = [], fetchImpl = fetch, latestTag = githubLatestTag, urlResults = new Map() } = {}) {
  const problems = [];
  const tagFor = async (apiUrl) => {
    const key = `tag:${apiUrl}`;
    if (!urlResults.has(key)) urlResults.set(key, await latestTag(apiUrl, { fetchImpl }));
    return urlResults.get(key);
  };
  const asking = async (url) => {
    if (!urlResults.has(url)) urlResults.set(url, await urlProblem(url, { fetchImpl }));
    return urlResults.get(url);
  };
  // The tag variable of an earlier block on this page (`V=$(curl ... /releases ...)`), so a later block's `$V` download
  // is the same release. It is the claim the page makes; whether that release has the file is what the check decides.
  let tagVar = null;
  for (const block of blocks ?? []) {
    const where = block.label ? `the command labelled "${block.label}"` : "a copyable command";
    const placeholder = placeholderIn(block.text);
    if (placeholder) problems.push(`${page}: ${where} has a placeholder "${placeholder}" in it: a command must work exactly as pasted, so anything the reader fills in goes in a separate, labelled step`);
    const name = /\b([A-Za-z_]\w*)=\$\([^)]*\/releases\b/.exec(block.text)?.[1];
    const lookup = name ? releaseLookupIn(block.text) : "";
    for (const { url, tag, file, unresolved } of await fetchedUrls(block.text, { latestTag: tagFor, tagVar })) {
      if (unresolved) {
        problems.push(`${page}: ${where} downloads "${file}" from the newest release, but the release list did not name one now, so "${url}" has no release to come from (GitHub may be rate-limiting; run the check again)`);
        continue;
      }
      const problem = await asking(url);
      if (problem) problems.push(`${page}: ${where} fetches "${url}"${tag ? ` (the release the command picks, ${tag})` : ""}, which ${problem}`);
    }
    if (name) tagVar = { name, lookup };
  }
  for (const link of links) {
    const problem = await asking(link.url);
    if (problem) problems.push(`${page}: the download link "${link.text || link.url}" points at "${link.url}", which ${problem}`);
  }
  return problems;
}

/** The built HTML files of the pages a changed file feeds, from the build's own record of each page's sources
 *  (`build().sources`): the page's own `src/guides/x.md`, or a `_shared/` block it pulls in. `null` when a changed file
 *  feeds no page (the build script, a template), and the caller then checks every page. */
function pagesFeeding({ changed, sources, topRoot = root }) {
  if (!changed?.length || !sources) return null;
  const out = new Set();
  for (const file of changed) {
    const abs = path.resolve(topRoot, file);
    const hits = Object.entries(sources).filter(([, from]) => from.some((f) => path.resolve(topRoot, f) === abs));
    if (!hits.length) return null;
    for (const [address] of hits) out.add(address === "/" ? "index.html" : `${address.replace(/^\//, "")}.html`);
  }
  return out.size ? out : null;
}

/** Every page the site builds, from the built HTML files: { page, blocks, links }. The page's address is its own path. */
export function pagesFromBuiltSite(dist) {
  const pages = [];
  if (!dist || !existsSync(dist)) return pages;
  for (const rel of readdirSync(dist, { recursive: true }).map(String).filter((f) => f.endsWith(".html")).sort()) {
    const html = readFileSync(path.join(dist, rel), "utf8");
    const page = rel === "index.html" ? "/" : `/${rel.replace(/\.html$/, "")}`;
    pages.push({ page, blocks: codeBlocksFromHtml(html), links: downloadLinksFromHtml(html) });
  }
  return pages;
}

/** The repo's own command files: README.md and the install guides in docs/ (every `docs/*install*.md`). */
export function commandFilesFromRepo(repoRoot = root) {
  const out = [];
  const readme = path.join(repoRoot, "README.md");
  if (existsSync(readme)) out.push({ page: "README.md", file: readme });
  const docs = path.join(repoRoot, "docs");
  if (existsSync(docs)) {
    for (const f of readdirSync(docs).filter((f) => /install.*\.md$/i.test(f)).sort()) out.push({ page: `docs/${f}`, file: path.join(docs, f) });
  }
  return out;
}

/**
 * The offline part of the check: a placeholder the reader would fill in (or an unclosed `$( )`) in a copyable command,
 * on every built page, README.md and the install guides. Needs no network, so the build runs it on every branch.
 */
export function checkCommandPlaceholders({ dist = path.join(root, "apps/site/dist"), repoRoot = root } = {}) {
  const problems = [];
  const pages = [
    ...pagesFromBuiltSite(dist).map(({ page, blocks }) => ({ page, blocks })),
    ...commandFilesFromRepo(repoRoot).map(({ page, file }) => ({ page, blocks: codeBlocksFromMarkdown(readFileSync(file, "utf8")) })),
  ];
  for (const { page, blocks } of pages) {
    for (const block of blocks) {
      const placeholder = placeholderIn(block.text);
      if (!placeholder) continue;
      const where = block.label ? `the command labelled "${block.label}"` : "a copyable command";
      problems.push(`${page}: ${where} has a placeholder "${placeholder}" in it: a command must work exactly as pasted, so anything the reader fills in goes in a separate, labelled step`);
    }
  }
  return withoutRecorded(problems);
}

/**
 * The offline check of the pages a branch CHANGED, for check-quick (BOS-4138): build the site, then check the built guide
 * pages a changed file feeds (its own guide, or a shared block it pulls in), plus README and the install docs when the
 * branch changed theirs. `changed` is "A\tpath|M\tpath" lines (git diff --name-status). Every built page is checked when a
 * changed file feeds a page the build does not record (the build script, a template), so a new kind of change is never
 * quietly skipped.
 */
export async function checkChangedCommands({ changed, dist, repoRoot = root, topRoot = root, fetchImpl = fetch, latestTag = githubLatestTag } = {}) {
  if (!fileList(changed).length) return [];
  return changedProblems({ files: fileList(changed), dist, repoRoot, topRoot, fetchImpl, latestTag });
}

/**
 * check-quick's branch check (BOS-4138): the problems in the pages a branch changed, less the placeholders those pages
 * already had at the merge base. `reportFn(key)` runs the same check on "now" and on "base" (the merge base): a page that
 * already had `<host-ip>` (BOS-4137/4209 still fix those) is not the branch's fault, so it passes; a NEW placeholder, or any
 * dead address, fails. The whole site is still checked for every placeholder by the build and the site tests, and every
 * address live by publish-site.sh, before anything is published.
 */
export async function checkCommitsWithoutNewPlaceholders({ changed, reportFn } = {}) {
  if (!fileList(changed).length) return [];
  const baseProblems = (await reportFn?.("base"))?.problems ?? [];
  return ((await reportFn?.("now"))?.problems ?? []).filter((p) => {
    // A dead address is always the branch's to fix. A placeholder is the branch's only if this page did not already have
    // exactly that refusal on main (BOS-4137/4209 fix main's).
    if (!/has a placeholder /.test(p)) return true;
    const page = p.split(":")[0];
    return !baseProblems.some((b) => b.split(":")[0] === page && b === p);
  });
}

// The changed paths from `git diff --name-status` lines ("A\tpath", "M\tpath"), in order.
const fileList = (changed) => (changed ?? "").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => (l.split("\t")[1] ?? "").trim()).filter(Boolean);

// The work checkChangedCommands does, kept apart from its signature: that lets the pre-review check call it OUTSIDE the
// module's top-level await, so Node does not warn "unsettled top-level await" when the process exits straight after the
// verdict (the build it runs loads this module again for its own CLI guard, and that second load keeps the pending await).
// `files` are repo paths; with `repoRoot` they are read from another checkout too (the merge base), and the site built there.
async function changedProblems({ files, dist, repoRoot = root, topRoot = root, fetchImpl, latestTag }) {
  // Built into a folder of this run's own (TMPDIR is set on a check), so two checks never share a build.
  const distDir = dist ?? path.join(process.env.TMPDIR || tmpdir(), `bossman-commands-${process.pid}`);
  const problems = [];
  try {
    let sources;
    if (files.some((f) => f.startsWith("apps/site/"))) {
      try { sources = (await import(path.join(topRoot, "apps/site/scripts/build.mjs"))).build({ outDir: distDir, siteUrl: "", portalUrl: "" }).sources; }
      catch (err) { return [`the site build failed while checking command placeholders: ${err instanceof Error ? err.message : String(err)}`]; }
      const wanted = pagesFeeding({ changed: files.filter((f) => f.startsWith("apps/site/")), sources, topRoot });
      for (const { page, blocks } of pagesFromBuiltSite(distDir)) {
        const file = page === "/" ? "index.html" : `${page.replace(/^\//, "")}.html`;
        if (wanted && !wanted.has(file)) continue;
        for (const block of blocks) {
          const placeholder = placeholderIn(block.text);
          if (!placeholder) continue;
          const where = block.label ? `the command labelled "${block.label}"` : "a copyable command";
          problems.push(`${page}: ${where} has a placeholder "${placeholder}" in it: a command must work exactly as pasted, so anything the reader fills in goes in a separate, labelled step`);
        }
      }
    }
    // README and the install docs only when the branch changed them (their web addresses are checked live by publish-site.sh).
    const docsFiles = new Set(files.filter((f) => f === "README.md" || /^docs\/.*install.*\.md$/i.test(f)));
    const urlResults = new Map();
    for (const { page, file } of commandFilesFromRepo(repoRoot)) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
      if (!docsFiles.has(rel)) continue;
      problems.push(...(await checkPage(page, { blocks: codeBlocksFromMarkdown(readFileSync(file, "utf8")), links: [], fetchImpl, latestTag, urlResults })));
    }
  } finally {
    if (!dist) rmSync(distDir, { recursive: true, force: true });
  }
  return [...new Set(withoutRecorded(problems))];
}

/**
 * Checks the whole site: every built page, README.md and the install guides. Returns the problems (empty when all pass).
 * `dist` defaults to apps/site/dist; `repoRoot` to the repo this module lives in.
 */
export async function checkCommands({ dist = path.join(root, "apps/site/dist"), repoRoot = root, fetchImpl = fetch, latestTag = githubLatestTag } = {}) {
  const problems = checkCommandPlaceholders({ dist, repoRoot });
  const urlResults = new Map();
  for (const { page, blocks, links } of pagesFromBuiltSite(dist)) {
    problems.push(...(await checkPage(page, { blocks, links, fetchImpl, latestTag, urlResults })));
  }
  for (const { page, file } of commandFilesFromRepo(repoRoot)) {
    const text = readFileSync(file, "utf8");
    problems.push(...(await checkPage(page, { blocks: codeBlocksFromMarkdown(text), links: downloadLinksFromMarkdown(text), fetchImpl, latestTag, urlResults })));
  }
  // A placeholder is reported once: drop the copy checkPage makes when it is also offline-checked above.
  return [...new Set(withoutRecorded(problems))];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // BOS-4138: the pre-publish gate. `--placeholders-only` is the offline part, run by the build; `--repo-only` checks only
  // the repo's README and install guides (offline, no build), so a branch that changes only those still runs the rule;
  // `--changed=<git diff --name-status lines>` is check-quick's pre-review part: it builds the site and checks the built
  // pages the changed files feed, plus a changed README or install doc (offline); the default runs the full check (every URL
  // and release file) and is run by publish-site.sh before it deploys. Each exits 1 on any problem. The recorded pending
  // placeholders (RECORDED_PLACEHOLDERS) are left out of every part, so the site publishes while those tickets fix them.
  cli(process.argv.slice(2));
}

// The command-line part, kept apart from the module's top-level await: the build it runs imports this file again for its
// own guard, and an import while this module is still awaiting its CLI made Node print "unsettled top-level await" at exit.
function cli(argv) {
  const placeholdersOnly = argv.includes("--placeholders-only");
  const repoOnly = argv.includes("--repo-only");
  const changedArg = argv.find((a) => a.startsWith("--changed="));
  const dist = argv.find((a) => !a.startsWith("--")) ?? path.join(root, "apps/site/dist");
  const report = (problems) => {
    if (problems.length) {
      console.error(problems.map((p) => "- " + p).join("\n"));
      console.error(`\nCommand check failed: ${problems.length} problem(s). A copyable command or download link on the site does not work as pasted, so the publish is refused.`);
      process.exit(1);
    }
    console.log(
      repoOnly || placeholdersOnly || changedArg
        ? "Command check passed: no copyable command has a placeholder the reader must fill in"
        : "Command check passed: every copyable command and download link works as pasted",
    );
  };
  if (changedArg) {
    // check-quick's branch check: read the pages now, and at the merge base (GATE_BASE, that copy's own checkout), and fail
    // only a placeholder or dead address the branch ADDED. The base run reads that checkout's docs; the release-tag lookup
    // is this branch's, so a base page's download is resolved the same way the branch's is.
    const changed = changedArg.slice("--changed=".length);
    const base = process.env.GATE_BASE;
    const atBase = async (key) => ({ key, problems: await changedProblems({ files: fileList(changed), dist: key === "base" ? undefined : dist, repoRoot: key === "base" ? base : root, topRoot: key === "base" ? base : root, fetchImpl: fetch, latestTag: githubLatestTag }) });
    checkCommitsWithoutNewPlaceholders({ changed, reportFn: atBase }).then(report);
    return;
  }
  if (repoOnly) return report(checkCommandPlaceholders({ dist: "", repoRoot: root }));
  if (placeholdersOnly) return report(checkCommandPlaceholders({ dist }));
  checkCommands({ dist }).then(report);
}
