// Builds the static site: src/pages/*.html, src/guides/*.md and the repo's CHANGELOG.md (the "What's new" page) + shared
// header/footer -> dist/, plus public/ copied as
// is, _headers, _redirects, robots.txt and (when SITE_URL is set) sitemap.xml and the What's new feed whats-new.xml.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSite } from "./check.mjs";
import { checkCommandPlaceholders } from "./commands.mjs";
import { checkUmami } from "./umami.mjs";
import { escapeHtml, inline, renderMarkdown } from "./markdown.mjs";
import * as permissionWords from "../../../packages/shared/src/permission-words.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export { escapeHtml };

/**
 * How the promo's length reads in owner-facing text, from the measured facts in docs/promo/facts.json (BOS-3694), never
 * typed by hand. Round to the nearest second (so 63.14 s is "1 minute 3 seconds"); only whole minutes drop the seconds.
 */
export function videoLength(seconds) {
  const total = Math.max(1, Math.round(Number(seconds)));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (!minutes) return plural(secs, "second");
  return secs ? `${plural(minutes, "minute")} ${plural(secs, "second")}` : plural(minutes, "minute");
}

/**
 * No ticket number reaches a guide or page: the site is for users, in plain words, as on the What's new page. The check
 * runs on the text outside HTML comments (which GitHub readers keep, like the note in about.html) and never on the CSS file.
 */
export function refuseTicketNumbers(text, name) {
  const ticket = /\bBOS-\d+\b/i.exec(text.replace(/<!--[\s\S]*?-->/g, ""));
  if (ticket) throw new Error(`${name}: "${ticket[0]}" looks like a ticket number; describe the change in plain words instead`);
}

/** Splits a page into its `---` front matter (key: value lines) and its body. */
export function parsePage(text, name, required = ["title", "description", "path"]) {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${name}: missing front matter`);
  const meta = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    // A value may be wrapped in matching quotes, as YAML allows (a title with a colon needs them); the quotes are
    // delimiters, not text, so they must not reach the <title> or <h1> (BOS-3605).
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"(.*)"$|^'(.*)'$/, "$1$2");
  }
  for (const key of required) {
    if (!meta[key]) throw new Error(`${name}: front matter needs "${key}"`);
  }
  refuseTicketNumbers(m[1] + "\n" + m[2], name);
  return { meta, body: m[2] };
}

/** Replaces {{name}} with a value from `vars`; an unknown name is a build error. */
export function fill(text, vars, name) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in vars)) throw new Error(`${name}: unknown placeholder {{${key}}}`);
    return vars[key];
  });
}

/**
 * The public address of Boss Man's own feedback portal (Cloudflare). Empty means "not set": every roadmap link is then
 * left out, so the site never carries a home-network address. Anything that is not a public https address is refused.
 */
export function checkPortalUrl(raw) {
  const url = (raw ?? "").trim();
  if (!url) return "";
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`portal address "${url}" is not a web address`);
  }
  const host = u.hostname;
  const privateName = /^(localhost|.*\.(local|lan|internal|home|home\.arpa|ts\.net|localdomain))$/i.test(host);
  const ipLiteral = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");
  if (u.protocol !== "https:" || privateName || ipLiteral || !host.includes(".") || u.username || u.password) {
    throw new Error(`portal address must be a public https address with a domain name (no IP address, home-network name or login), got "${url}"`);
  }
  return u.href;
}

/** Drops <!--portal-->…<!--/portal--> blocks when there is no portal address; keeps the content when there is. */
export function portalBlocks(text, hasPortal) {
  return text.replace(/<!--portal-->([\s\S]*?)<!--\/portal-->/g, (_, inner) => (hasPortal ? inner : ""));
}

/**
 * The date (YYYY-MM-DD) a page's source files last changed in git, or "" when that can't be known truthfully: no git, a
 * shallow clone (every file would then show the clone's date) or files git has no history for. An empty answer leaves
 * <lastmod> out of the sitemap; a made-up date would teach search engines to ignore every date we send.
 */
export function gitLastModified(files, cwd = root) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (git("rev-parse", "--is-shallow-repository") !== "false") return "";
    const date = git("log", "-1", "--format=%cs", "--", ...files);
    return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "";
  } catch {
    return "";
  }
}

/** The sitemap: one <url> per page; <lastmod> only where `lastmods` has a date for that path. */
export function sitemapXml(siteUrl, paths, lastmods = {}) {
  const urls = paths.map((p) => `  <url><loc>${siteUrl}${p}</loc>${lastmods[p] ? `<lastmod>${lastmods[p]}</lastmod>` : ""}</url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** An IndexNow key is 8 to 128 letters, digits or dashes. */
export function checkIndexNowKey(raw) {
  const key = (raw ?? "").trim();
  if (!key) return "";
  if (!/^[A-Za-z0-9-]{8,128}$/.test(key)) throw new Error("INDEXNOW_KEY must be 8 to 128 letters, digits or dashes");
  return key;
}

export { checkUmami }; // lives in umami.mjs so check.mjs need not import this file

/** The named click events Umami records: Install, GitHub and Roadmap links (a data-umami-event attribute, no extra script). */
export function trackLinks(html, { installHref, repo, portal }) {
  return html.replace(/<a\s[^>]*>/g, (tag) => {
    if (/\sdata-umami-event=/.test(tag)) return tag;
    const href = /\shref="([^"]*)"/.exec(tag)?.[1];
    if (href === undefined) return tag;
    const clean = href.split(/[?#]/)[0].replace(/\/$/, "");
    let event = "";
    if (clean === installHref) event = "install-click";
    else if (clean === repo) event = "github-click";
    else if (portal && href.startsWith(portal)) event = "roadmap-click";
    return event ? tag.replace(/>$/, ` data-umami-event="${event}">`) : tag;
  });
}

/** Lets the page load the Umami script and send its numbers: the Content-Security-Policy otherwise allows only our own files. */
export function allowUmamiInHeaders(headers, origin) {
  return headers.replace(/script-src 'self'/, `script-src 'self' ${origin}`).replace(/; base-uri/, `; connect-src ${origin}; base-uri`);
}

const GROUPS = ["Start here", "Everyday use", "Set it up your way", "Questions"];

function header(config, vars, current) {
  const links = config.nav
    .filter((n) => !n.portal || vars.portal)
    .map((n) => {
      const href = escapeHtml(fill(n.href, vars, "nav"));
      const cur = n.key === current ? ' aria-current="page"' : "";
      const ext = n.portal
        ? `<a href="${href}" class="ext"${cur}>${escapeHtml(n.label)}<span class="sr"> and feedback, on our feedback portal</span><span class="arrow" aria-hidden="true">↗</span><span class="menu-sub" aria-hidden="true">See what's planned, vote and suggest</span></a>`
        : `<a href="${href}"${cur}>${escapeHtml(n.label)}</a>`;
      return ext;
    })
    .join("\n      ");
  // The Menu button comes first in the markup so that on a phone Enter on it lands on the first link below; on a wide
  // screen a source order keeps it at the right, after the links, as it looks (BOS-3781).
  return `<header class="top">
  <div class="wrap">
    <a class="brand" href="/"><img src="/img/boss-mark-64.png" srcset="/img/boss-mark-64.png 1x, /img/boss-mark-256.png 4x" width="40" height="40" alt=""><span>Boss Man</span><span class="sr"> home</span></a>
    <button class="menu" type="button" aria-expanded="false" aria-controls="main-menu">Menu</button>
    <nav aria-label="Main" id="main-menu">
      ${links}
      <a class="btn small" href="${escapeHtml(config.installHref)}"${current === "install" ? ' aria-current="page"' : ""}>Install</a>
    </nav>
  </div>
</header>`;
}

function footer(vars) {
  const roadmap = vars.portal ? `<a href="${escapeHtml(vars.portal)}">Roadmap and feedback<span class="sr"> (opens our feedback portal)</span></a>` : "";
  return `<footer class="foot dark">
  <div class="wrap">
    <div>
      <a class="brand" href="/"><img src="/img/boss-mark-64.png" srcset="/img/boss-mark-64.png 1x, /img/boss-mark-256.png 4x" width="40" height="40" alt="">Boss Man</a>
      <p>Boss Man is in beta. Its own agents build it, and some parts are still rough. Free to self-host and source-available, under the PolyForm Shield licence.</p>
    </div>
    <nav aria-label="Footer">
      <a href="/guides/">Guides</a><a href="/whats-new">What's new</a>${roadmap}<a href="/about">About</a><a href="/faq">FAQ</a><a href="/known-issues">Known issues</a><a href="${vars.repo}">GitHub</a><a href="${vars.issues}">Report a problem</a><a href="${vars.licence}">Licence</a>
    </nav>
  </div>
</footer>`;
}

// Structured data for the home page: what Boss Man is, for search engines. Data blocks are not run, so the CSP does not block them.
function softwareApplication(config, meta, siteUrl) {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: config.name,
    description: meta.description,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Linux, macOS, Windows (with Docker)",
    isAccessibleForFree: true,
    license: "https://polyformproject.org/licenses/shield/1.0.0",
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    ...(siteUrl && { url: siteUrl + "/", image: siteUrl + config.ogImage }),
    sameAs: [config.repo],
  };
}

function headTags(config, meta, siteUrl, umami) {
  const title = escapeHtml(meta.title);
  const description = escapeHtml(meta.description);
  const abs = (p) => (siteUrl ? siteUrl + p : p);
  const tags = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${title}</title>`,
    `<meta name="description" content="${description}">`,
    siteUrl && `<link rel="canonical" href="${abs(meta.path)}">`,
    `<link rel="icon" href="/img/favicon.ico" sizes="any">`,
    `<link rel="apple-touch-icon" href="/img/boss-mark-180.png">`,
    `<link rel="preload" href="/fonts/ibm-plex-sans-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>`,
    `<link rel="preload" href="/fonts/archivo-latin-wdth-normal.woff2" as="font" type="font/woff2" crossorigin>`,
    `<link rel="stylesheet" href="/styles.css">`,
    siteUrl && `<link rel="alternate" type="application/atom+xml" title="Boss Man: What's new" href="/whats-new.xml">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${escapeHtml(config.name)}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    siteUrl && `<meta property="og:url" content="${abs(meta.path)}">`,
    `<meta property="og:image" content="${abs(config.ogImage)}">`,
    `<meta property="og:image:alt" content="${escapeHtml(config.ogAlt)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<meta name="twitter:image" content="${abs(config.ogImage)}">`,
    meta.robots && `<meta name="robots" content="${escapeHtml(meta.robots)}">`,
    meta.path === "/" && `<script type="application/ld+json">${JSON.stringify(softwareApplication(config, meta, siteUrl)).replace(/</g, "\\u003c")}</script>`,
    `<script src="/menu.js" defer></script>`,
    // No cookies are set by this script. data-exclude-search keeps anything after "?" out of the recorded address.
    umami && `<script defer src="${escapeHtml(umami.scriptUrl)}" data-website-id="${umami.websiteId}" data-do-not-track="true" data-exclude-search="true"></script>`,
  ];
  return tags.filter(Boolean).join("\n");
}

function document({ config, vars, siteUrl, umami, meta, content, wrapMain = true }) {
  const body = wrapMain ? `<main id="main" tabindex="-1">\n${content.trim()}\n</main>` : content.trim();
  return `<!doctype html>
<html lang="en-GB">
<head>
${headTags(config, meta, siteUrl, umami)}
</head>
<body${meta.body ? ` class="${escapeHtml(meta.body)}"` : ""}>
${keepAddresses(`<a class="skip" href="#main">Skip to the content</a>
${header(config, vars, meta.nav)}
${body}
${footer(vars)}`)}
</body>
</html>
`;
}

/**
 * Puts shared blocks into a guide: a line `{{> install/get-the-files}}` becomes the text of
 * `<guidesDir>/_shared/install/get-the-files.md`. Files under `_shared` are not pages. An unknown include is a build
 * error, and a block may not include another block. Returns the text and the files it used.
 */
export function expandIncludes(text, guidesDir, name) {
  const used = [];
  const out = text.replace(/\{\{>\s*([^}]*?)\s*\}\}/g, (_, ref) => {
    if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(ref)) throw new Error(`${name}: bad include {{> ${ref}}}`);
    const file = path.join(guidesDir, "_shared", `${ref}.md`);
    if (!existsSync(file)) throw new Error(`${name}: unknown include {{> ${ref}}}: no file _shared/${ref}.md`);
    const block = readFileSync(file, "utf8").replace(/\s+$/, "");
    if (/\{\{>/.test(block)) throw new Error(`${name}: _shared/${ref}.md includes another block; blocks may not nest`);
    refuseTicketNumbers(block, `_shared/${ref}.md`);
    used.push(file);
    return block;
  });
  return { text: out, used };
}

/** Reads src/guides/*.md into { slug, meta, source } sorted by `order`. */
export function readGuides(guidesDir) {
  if (!existsSync(guidesDir)) return [];
  const guides = [];
  for (const file of readdirSync(guidesDir).filter((f) => f.endsWith(".md")).sort()) {
    const parsed = parsePage(readFileSync(path.join(guidesDir, file), "utf8"), file, ["title", "description"]);
    const { meta } = parsed;
    const included = expandIncludes(parsed.body, guidesDir, file);
    const body = included.text;
    for (const key of ["group", "order", "lead"]) if (!meta[key]) throw new Error(`${file}: front matter needs "${key}"`);
    if (!GROUPS.includes(meta.group)) throw new Error(`${file}: group "${meta.group}" is not one of ${GROUPS.join(", ")}`);
    if (!/^\d+$/.test(meta.order)) throw new Error(`${file}: order must be a number`);
    if (meta.checked && (!/^\d{4}-\d{2}-\d{2}$/.test(meta.checked) || Number.isNaN(Date.parse(meta.checked + "T00:00:00Z")) || new Date(meta.checked + "T00:00:00Z").toISOString().slice(0, 10) !== meta.checked)) {
      throw new Error(`${file}: checked must be a real date in the form YYYY-MM-DD`);
    }
    guides.push({ file, slug: file.replace(/\.md$/, ""), meta, source: body, order: +meta.order, includes: included.used });
  }
  return guides.sort((a, b) => a.order - b.order);
}

function guideNav(guides, currentPath) {
  const groups = GROUPS.map((g) => {
    const items = guides.filter((x) => x.meta.group === g);
    if (!items.length) return "";
    const lis = items
      .map((x) => `<li><a href="${x.meta.path}"${x.meta.path === currentPath ? ' aria-current="page"' : ""}>${escapeHtml(x.meta.navTitle ?? x.meta.title)}</a></li>`)
      .join("");
    return `<p class="g-group">${g}</p>\n<ul>${lis}</ul>`;
  }).join("\n");
  return `<nav class="g-nav" aria-label="Guides">
<details class="g-toggle" open>
<summary>All guides</summary>
<div class="g-scroll" tabindex="0" role="region" aria-label="Guides, scrolls when the window is shorter than the list">
${groups}
</div>
</details>
</nav>`;
}

function guidePage(guide, guides, ctx) {
  const { meta } = guide;
  const { html, headings } = renderMarkdown(guide.source, { name: guide.file, repo: ctx.vars.repo });
  const i = guides.indexOf(guide);
  const prev = guides[i - 1];
  const next = guides[i + 1];
  const card = (g, cls, label) => (g ? `<a href="${g.meta.path}"${cls ? ` class="${cls}"` : ""} rel="${cls ? "next" : "prev"}"><span>${label}</span>${escapeHtml(g.meta.navTitle ?? g.meta.title)}</a>` : "<span></span>");
  const toc = headings.map((h) => `<li><a href="#${h.id}">${inline(h.text, { name: guide.file })}</a></li>`).join("");
  const content = `<div class="wrap guide">
${guideNav(guides, meta.path)}
<main id="main" class="g-main" tabindex="-1">
<p class="crumbs"><a href="/guides/">Guides</a> <span aria-hidden="true">/</span> ${escapeHtml(meta.group)}</p>
<h1>${escapeHtml(meta.title)}</h1>
<p class="g-lead">${inline(meta.lead, { name: guide.file, repo: ctx.vars.repo })}</p>
${meta.time ? `<p class="g-meta">${escapeHtml(meta.time)}</p>` : ""}
${html}
<nav class="g-next" aria-label="Next and previous guides">
${card(prev, "", "Previous")}
${card(next, "next", "Next")}
</nav>
<p class="g-edit muted">Something wrong or missing? <a href="${ctx.vars.issues}">Tell us on GitHub</a>.</p>
</main>
<nav class="g-toc" aria-label="On this page">
<p class="g-group">On this page</p>
<ul>${toc}</ul>
<img src="/img/boss-setup.webp" width="640" height="634" alt="" loading="lazy">
</nav>
</div>`;
  return { content, wrapMain: false };
}

function guidesIndex(guides, ctx) {
  const lists = GROUPS.map((g) => {
    const items = guides.filter((x) => x.meta.group === g && x.meta.path !== "/guides/");
    if (!items.length) return "";
    return `<h2>${g}</h2>
<ul class="g-cards">${items.map((x) => `<li><a href="${x.meta.path}"><strong>${escapeHtml(x.meta.title)}</strong><span>${escapeHtml(x.meta.description)}</span></a></li>`).join("")}</ul>`;
  }).join("\n");
  const content = `<div class="wrap guide index">
${guideNav(guides, "/guides/")}
<main id="main" class="g-main" tabindex="-1">
<h1>Guides</h1>
<p class="g-lead">Everything you need to install Boss Man, set up your first company and run it day to day, in the order a new owner needs it.</p>
${lists}
</main>
</div>`;
  return { content, wrapMain: false };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The two shapes of the image label line that must sit directly under each What's new date (design note 3.1). */
const VERSION_PATTERN = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?";
const LABEL_IN = new RegExp(`^\\*\\*In image (${VERSION_PATTERN})\\*\\*$`);
const LABEL_NOT = /^\*\*Not in an image yet:\*\* (\S.*)$/;
const LABEL_IN_LINES = new RegExp(`^\\*\\*In image (${VERSION_PATTERN})\\*\\*$`, "gm");

/**
 * The versions of the releases that exist, from a comma- or space-separated list (a leading "v" is dropped) or a Set,
 * so a badge may name only a release that really exists. Empty (or absent) means none are known: no release is linked.
 */
export function parseReleasedVersions(raw) {
  const text = raw instanceof Set ? [...raw].join(",") : Array.isArray(raw) ? raw.join(",") : String(raw ?? "");
  return new Set(text.split(/[\s,]+/).map((v) => v.trim().replace(/^v/, "")).filter(Boolean));
}

/**
 * Reads the repo's CHANGELOG.md for the "What's new" page. Everything above the first `## ` heading (the file's title, its
 * note for GitHub readers and the release-step comment) is left out. Every `## ` heading must be a date such as
 * "16 November 2026", newest first and never twice, and no entry may carry a ticket number: the page is for users, in
 * plain words. Any slip stops the build, so a release step that adds an entry can't ship a broken page.
 *
 * Each date must also open with its image label, directly under the heading and before the first bullet: either
 * "**In image <full version>**" or "**Not in an image yet:** <words>". A day the weekly cut fell inside carries two:
 * the newer label first, then the older "In image" line before its older entries (design note 3.1). A missing label,
 * an unknown shape, or a "Not in an image yet" below an "In image" one anywhere later in the file stops the build, so
 * a forgotten or mis-ordered relabel can't publish (BOS-2842).
 */
export function readChangelog(file) {
  const name = path.basename(file);
  return parseChangelog(readFileSync(file, "utf8"), name);
}

/** The checks readChangelog makes, on text already in hand, so tests can render a fixed changelog without touching the repo's. */
export function parseChangelog(raw, name = "CHANGELOG.md") {
  const text = raw.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  const start = text.search(/^## /m);
  if (start < 0) throw new Error(`${name}: no entries (each entry starts with "## <day> <Month> <year>")`);
  const source = text.slice(start);
  const ticket = /\bBOS-\d+\b/i.exec(source);
  if (ticket) throw new Error(`${name}: "${ticket[0]}" looks like a ticket number; describe the change in plain words instead`);
  let previous = Infinity;
  let sawInImage = false;
  const dates = [];
  const sections = [];
  for (const block of source.split(/^(?=## )/m)) {
    const lines = block.split("\n");
    const heading = lines[0].replace(/^## /, "").trim();
    const d = /^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/.exec(heading);
    const month = d ? MONTHS.indexOf(d[2]) : -1;
    const time = month >= 0 ? Date.UTC(+d[3], month, +d[1]) : NaN;
    if (Number.isNaN(time) || new Date(time).getUTCDate() !== +d[1]) throw new Error(`${name}: heading "${heading}" is not a date such as "16 November 2026"`);
    if (time >= previous) throw new Error(`${name}: "${heading}" is out of order (newest first, one entry per day)`);
    previous = time;

    // One label line sits directly under the heading. A day the weekly cut fell inside has a second, later in the
    // entry: "Not in an image yet" first, then "In image" before its older lines (design note 3.1).
    let first = 1;
    while (first < lines.length && lines[first].trim() === "") first++;
    const labels = [];
    for (let n = 1; n < lines.length; n++) {
      const line = lines[n].trim();
      const inImage = LABEL_IN.exec(line);
      const notImage = LABEL_NOT.exec(line);
      if (inImage) labels.push({ index: n, kind: "in", version: inImage[1], line });
      else if (notImage) labels.push({ index: n, kind: "not", note: notImage[1], line });
    }
    if (labels.length === 0) {
      const firstLine = lines[first]?.trim() ?? "";
      if (firstLine.startsWith("**")) throw new Error(`${name}: "${heading}" has an unknown image label line "${firstLine}"; use "**In image <version>**" or "**Not in an image yet:** <words>"`);
      throw new Error(`${name}: "${heading}" has no image label line; put "**In image <version>**" or "**Not in an image yet:** <words>" directly under its heading`);
    }
    if (labels[0].index !== first) throw new Error(`${name}: "${heading}" must start with its image label line, before the first bullet`);
    for (const label of labels) {
      if (label.kind === "in") sawInImage = true;
      else if (sawInImage) throw new Error(`${name}: "${heading}" has a "Not in an image yet" label below an "In image" one (order: not-yet entries come above released ones)`);
    }
    if (labels.length > 2 || (labels.length === 2 && labels[1].kind !== "in")) {
      throw new Error(`${name}: "${heading}" has too many image labels or a second "Not in an image yet" label; a split day is "Not in an image yet" (or the new "In image") first, then the older "In image <version>" before its older entries`);
    }
    if (labels.length === 2 && !lines.slice(labels[0].index + 1, labels[1].index).some((l) => l.trim() && !LABEL_IN.test(l.trim()) && !LABEL_NOT.test(l.trim()))) {
      throw new Error(`${name}: "${heading}" has two image labels with nothing between them; the second label goes before the older entries it covers`);
    }
    dates.push(heading);
    sections.push({ heading, labels, body: lines.slice(1).join("\n") });
  }
  return { source, dates, sections };
}

const FEED_LIMIT = 20;

/**
 * The Atom feed of the "What's new" page: one entry per `## <date>` section, newest first, at most FEED_LIMIT. Entry ids
 * and links are the page's own anchors; the content is the section's rendered HTML (relative links resolve against xml:base).
 */
export function whatsNewFeedXml(changelog, siteUrl, repo, releasedVersions) {
  const released = parseReleasedVersions(releasedVersions);
  const source = changelog.source.replace(LABEL_IN_LINES, (line, version) => (released.has(version) ? line : "**Not in a release yet**"));
  const { headings } = renderMarkdown(source, { name: "CHANGELOG.md", repo });
  const sections = source.split(/^(?=## )/m);
  const entries = sections.slice(0, FEED_LIMIT).map((section, i) => {
    const heading = changelog.dates[i];
    const [, d, month, y] = /^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/.exec(heading);
    const updated = new Date(Date.UTC(+y, MONTHS.indexOf(month), +d)).toISOString().replace(".000Z", "Z");
    const body = section.replace(/^## .*\n?/, "");
    const { html } = renderMarkdown(body, { name: "CHANGELOG.md", repo });
    const link = `${siteUrl}/whats-new#${headings[i].id}`;
    return { updated, xml: `  <entry>\n    <id>${escapeHtml(link)}</id>\n    <link rel="alternate" type="text/html" href="${escapeHtml(link)}"/>\n    <title>${escapeHtml(heading)}</title>\n    <updated>${updated}</updated>\n    <content type="html">${escapeHtml(html)}</content>\n  </entry>` };
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-GB" xml:base="${siteUrl}/">\n  <id>${siteUrl}/whats-new.xml</id>\n  <title>Boss Man: What's new</title>\n  <link rel="self" type="application/atom+xml" href="${siteUrl}/whats-new.xml"/>\n  <link rel="alternate" type="text/html" href="${siteUrl}/whats-new"/>\n  <updated>${entries[0].updated}</updated>\n${entries.map((e) => e.xml).join("\n")}\n</feed>\n`;
}

const BOX_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M2 4.7 8 2l6 2.7v6.6L8 14l-6-2.7z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m2.4 4.8 5.6 2.4 5.6-2.4M8 7.2v6.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`;
const CLOCK_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8.5" r="5.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 5.5v3.5l2.2 1.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;

/**
 * The website badge for one label line (design note 3.2). An "In image" badge links to that GitHub release only when the
 * release exists; until it does, the badge says "Not in a release yet" with no link.
 */
function labelBadge(label, repo, split, released) {
  const row = `wn-badge-row${split ? " split" : ""}`;
  if (label.kind === "in") {
    if (!released.has(label.version)) return `<p class="${row}"><span class="wn-badge not">${CLOCK_ICON}Not in a release yet</span></p>`;
    const version = escapeHtml(label.version);
    return `<p class="${row}"><a class="wn-badge in" href="${escapeHtml(repo)}/releases/tag/v${version}">${BOX_ICON}In image ${version}</a></p>`;
  }
  return `<p class="${row}"><span class="wn-badge not">${CLOCK_ICON}Not in an image yet</span> <span class="wn-badge-note">${escapeHtml(label.note)}</span></p>`;
}

/**
 * Turns each validated label line into a build token, so Markdown leaves it alone; the rendered paragraph is then
 * replaced by the badge markup. The feed keeps the raw source, where the line stays plain bold text (as on GitHub).
 */
function labeledSource(changelog, repo, released) {
  const badges = [];
  const source = changelog.sections
    .map((section, si) => {
      let next = 0;
      const body = section.body.split("\n").map((line) => {
        const label = section.labels[next];
        if (label && line.trim() === label.line) {
          const token = `WNLABEL${si}X${next}`;
          badges.push({ token, html: labelBadge(label, repo, next > 0, released) });
          next++;
          return token;
        }
        return line;
      });
      return `## ${section.heading}\n${body.join("\n")}`;
    })
    .join("");
  return { source, badges };
}

export function whatsNewPage(changelog, ctx) {
  const released = parseReleasedVersions(ctx.releasedVersions);
  const labeled = labeledSource(changelog, ctx.vars.repo, released);
  let { html, headings } = renderMarkdown(labeled.source, { name: "CHANGELOG.md", repo: ctx.vars.repo });
  for (const badge of labeled.badges) html = html.replace(`<p>${badge.token}</p>`, badge.html);
  const toc = headings.map((h) => `<li><a href="#${h.id}">${escapeHtml(h.text)}</a></li>`).join("");
  const content = `<div class="wrap guide news">
<main id="main" class="g-main" tabindex="-1">
<h1>What's new</h1>
<p class="g-lead">The changes you will notice in Boss Man, newest first, in plain words. Each date says which ready-made image has its changes. To get them, <a href="/guides/updates-and-backups">update your server</a>.</p>
<aside class="wn-how" aria-labelledby="wn-how-h">
<h2 id="wn-how-h">When you get each change</h2>
<div class="wn-how-panels">
<section><h3>Built from source</h3><p>You get each change as soon as it is added. Update your server to pick it up.</p></section>
<section><h3>Ready-made Docker image</h3><p>A new image comes out once a week, on Tuesdays, with every change up to then. A newer change waits for the next image.</p></section>
</div>
<p class="wn-which"><strong>Which do I have?</strong> Open Settings → Server and runner → Updates. An image install says which image it runs there, for example "You run 0.1.0-beta.3". An install built from source shows no image number. <a href="/guides/updates-and-backups">How updating works</a>.</p>
</aside>
${ctx.feed ? `<p class="g-meta"><a href="/whats-new.xml">Follow by feed</a></p>\n` : ""}${html}
<p class="g-edit muted">The full history, with every change, is in the <a href="${ctx.vars.repo}/commits/main">list of changes on GitHub</a>.</p>
</main>
<nav class="g-toc" aria-label="Entries">
<p class="g-group">Entries</p>
<ul>${toc}</ul>
</nav>
</div>`;
  return { content, wrapMain: false };
}

/**
 * The install guide's "last tested" sentences with the measured time, from the newest release's install-result.json (written
 * by the Install test workflow, BOS-1488; scripts/publish-site.sh saves it next to the build). Only a pass reads as a pass:
 * a failed result says so, and no result (file missing or unreadable) says the install has not been measured, never a guess.
 * The time comes from GitHub's machines, so the text says so: the same install took nearly 5 times as long on a Raspberry Pi 4
 * on a home connection (BOS-4990).
 */
export function installTestText(file) {
  const none = "Not yet tested on a fresh machine: the install test runs on each release and its result will show here.";
  let r;
  try {
    r = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  } catch {
    return none;
  }
  const d = r && /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r.date ?? ""));
  if (!d || !/^[0-9A-Za-z.+-]{1,40}$/.test(String(r.version ?? ""))) return none;
  const date = `${+d[3]} ${MONTHS[+d[2] - 1]} ${d[1]}`;
  if (r.result === "fail") {
    return `The install test of release ${r.version} failed on ${date}, so that release may not install. Its last result is on the releases page of the repository.`;
  }
  const minutes = Number(r.minutes);
  if (r.result !== "pass" || !Number.isFinite(minutes) || minutes <= 0) return none;
  const n = Math.max(1, Math.round(minutes));
  const plural = n === 1 ? "minute" : "minutes";
  return `Last tested on ${date} with ${r.version}: the install took about ${n} ${plural}, from the first command to the server answering. That was measured on two fresh cloud machines at GitHub, one x86 and one arm64, with Docker already installed. On a small machine such as a Raspberry Pi, or on a slower internet connection, allow several times longer.`;
}

/**
 * Cloudflare, which serves the site, replaces every text shaped like an email address with "[email protected]" and a script
 * that puts it back, so without scripts `ssh alex@192.168.1.20` could not be read (BOS-4990). These two comments are its
 * documented way to leave text alone. They go around the whole page, never inside a command, because every address on the
 * site is a made-up example: a real one added later would be readable by address collectors.
 */
const keepAddresses = (html) => `<!--email_off-->\n${html}\n<!--/email_off-->`;

export function build({ installResultFile = process.env.INSTALL_RESULT_FILE, srcDir = path.join(root, "src"), publicDir = path.join(root, "public"), outDir = path.join(root, "dist"), siteUrl = process.env.SITE_URL ?? "", portalUrl, changelogFile = path.join(root, "..", "..", "CHANGELOG.md"), factsFile = path.join(root, "..", "..", "docs", "promo", "facts.json"), lastModified = gitLastModified, indexNowKey = process.env.INDEXNOW_KEY, umamiScriptUrl = process.env.UMAMI_SCRIPT_URL, umamiWebsiteId = process.env.UMAMI_WEBSITE_ID, releasedVersions = process.env.RELEASED_VERSIONS ?? "" } = {}) {
  const umami = checkUmami(umamiScriptUrl, umamiWebsiteId);
  siteUrl = siteUrl.replace(/\/+$/, "");
  if (siteUrl && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(siteUrl)) {
    throw new Error(`SITE_URL must be an https origin such as https://example.com (no path, query or spaces), got "${siteUrl}"`);
  }
  const config = JSON.parse(readFileSync(path.join(srcDir, "site.json"), "utf8"));
  const facts = JSON.parse(readFileSync(factsFile, "utf8"));
  if (!(Number(facts?.full?.seconds) > 0)) throw new Error(`${factsFile}: full.seconds is missing, so the promo video's length cannot be shown`);
  const portal = checkPortalUrl(portalUrl ?? process.env.PORTAL_URL ?? config.portalUrl);
  const vars = {
    repo: config.repo,
    guide: config.repo + config.guidePath,
    licence: config.repo + config.licencePath,
    issues: config.repo + config.issuesPath,
    portal,
    promoLength: videoLength(facts.full.seconds),
    addressOpenAllows: permissionWords.ADDRESS_OPEN_ALLOWS,
    addressSshAllows: permissionWords.ADDRESS_SSH_ALLOWS,
    addressWhileGuardOpen: permissionWords.ADDRESS_WHILE_GUARD_OPEN,
    addressGuardUnproven: permissionWords.ADDRESS_GUARD_UNPROVEN,
    keyAccessLine: permissionWords.KEY_ACCESS_LINE,
    keyRunnerOnlyLine: permissionWords.KEY_RUNNER_ONLY_LINE,
    keyServerOnlyLine: permissionWords.KEY_SERVER_ONLY_LINE,
    keyToolServerLine: permissionWords.KEY_TOOL_SERVER_LINE,
    guardOffLine: permissionWords.GUARD_OFF_LINE,
    fenceOffConsequence: permissionWords.FENCE_OFF_CONSEQUENCE,
    fenceOffIsolation: permissionWords.FENCE_OFF_ISOLATION,
    noRouteToHost: permissionWords.NO_ROUTE_TO_HOST,
    askForAddress: permissionWords.ASK_FOR_ADDRESS,
    toolServerPrivateWarning: permissionWords.TOOL_SERVER_PRIVATE_WARNING,
    googleSigninCopyRead: permissionWords.GOOGLE_SIGNIN_COPY_READ,
  };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(publicDir, outDir, { recursive: true });
  cpSync(path.join(srcDir, "styles.css"), path.join(outDir, "styles.css"));
  cpSync(path.join(srcDir, "menu.js"), path.join(outDir, "menu.js"));
  cpSync(path.join(srcDir, "promo.js"), path.join(outDir, "promo.js"));

  const paths = [];
  const sources = {}; // page path -> source files it is built from, for its sitemap date
  const write = (meta, parts, fileName, from = []) => {
    sources[meta.path] = from;
    let html = portalBlocks(document({ config, vars, siteUrl, umami, meta, ...parts }), Boolean(portal));
    if (umami) html = trackLinks(html, { installHref: config.installHref, repo: config.repo, portal });
    const target = path.join(outDir, fileName);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, html);
    if (fileName !== "404.html") paths.push(meta.path);
  };

  const pagesDir = path.join(srcDir, "pages");
  for (const file of readdirSync(pagesDir).filter((f) => f.endsWith(".html")).sort()) {
    const { meta, body } = parsePage(readFileSync(path.join(pagesDir, file), "utf8"), file);
    write(meta, { content: fill(portalBlocks(body, Boolean(portal)), vars, file) }, file, [path.join(pagesDir, file)]);
  }

  const guides = readGuides(path.join(srcDir, "guides"));
  const tested = installTestText(installResultFile);
  for (const g of guides) {
    g.source = fill(g.source, vars, g.file).replaceAll("{{install-test}}", tested);
    if (!g.meta.path) g.meta.path = `/guides/${g.slug}`;
    g.meta.nav = "guides";
  }
  if (guides.length) {
    const indexMeta = { title: "Boss Man guides: install, run and manage AI agents", description: "Install Boss Man, set up your first AI agent team, and learn the board, reviews, permissions and costs. Free to self-host.", path: "/guides/", nav: "guides", body: "guide-page" };
    write(indexMeta, guidesIndex(guides, { vars }), "guides/index.html", guides.map((g) => path.join(srcDir, "guides", g.file)));
    for (const g of guides) {
      // seoTitle (optional) is the exact <title> for search results; without it the H1 title gets the site suffix.
      const meta = { title: g.meta.seoTitle ?? `${g.meta.title}: Boss Man guides`, description: g.meta.description ?? g.meta.lead, path: g.meta.path, nav: g.meta.path === "/faq" ? "faq" : /^\/guides\/install-(boss-man|on-[a-z]+)$/.test(g.meta.path) ? "install" : "guides", body: "guide-page" };
      write(meta, guidePage(g, guides, { vars }), `${g.meta.path.slice(1)}.html`, [path.join(srcDir, "guides", g.file), ...g.includes]);
    }
  }

  const changelog = readChangelog(changelogFile);
  const newsMeta = { title: "What's new in Boss Man: release notes", description: "Release notes for Boss Man, newest first: new features, fixes and changes to how it installs and updates.", path: "/whats-new", nav: "whats-new", body: "guide-page" };
  write(newsMeta, whatsNewPage(changelog, { vars, feed: Boolean(siteUrl), releasedVersions }), "whats-new.html", [changelogFile]);
  if (siteUrl) writeFileSync(path.join(outDir, "whats-new.xml"), whatsNewFeedXml(changelog, siteUrl, config.repo, releasedVersions));

  writeFileSync(path.join(outDir, "robots.txt"), `User-agent: *\nAllow: /\n${siteUrl ? `\nSitemap: ${siteUrl}/sitemap.xml\n` : ""}`);
  if (siteUrl) {
    const lastmods = Object.fromEntries(paths.map((p) => [p, lastModified(sources[p])]));
    writeFileSync(path.join(outDir, "sitemap.xml"), sitemapXml(siteUrl, paths, lastmods));
  }
  // IndexNow wants the key served at /<key>.txt with the key as its only content. The key comes from the environment (Boss Man's Secrets), never the repo.
  const key = checkIndexNowKey(indexNowKey);
  if (key) writeFileSync(path.join(outDir, `${key}.txt`), key);
  for (const f of ["_headers", "_redirects"]) {
    if (existsSync(path.join(srcDir, f))) cpSync(path.join(srcDir, f), path.join(outDir, f));
  }
  if (umami && existsSync(path.join(outDir, "_headers"))) {
    const file = path.join(outDir, "_headers");
    writeFileSync(file, allowUmamiInHeaders(readFileSync(file, "utf8"), umami.origin));
  }
  return { outDir, pages: paths, sources };
}

// Cloudflare Pages sets CF_PAGES; a deploy build without SITE_URL would ship with no canonical links, og:image URL or sitemap.
export function requireSiteUrlOnPages(env = process.env) {
  if (env.CF_PAGES && !env.SITE_URL) throw new Error("CF_PAGES is set but SITE_URL is not: set SITE_URL to the site's https origin (for example https://example.com)");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  requireSiteUrlOnPages();
  const outDir = process.env.SITE_OUT || path.join(root, "dist"); // SITE_OUT: build somewhere else, so two builds never share a folder
  const { pages } = build({ outDir });
  console.log(`Built ${pages.length + 1} pages to ${outDir}${process.env.SITE_URL ? "" : " (SITE_URL not set: no canonical links or sitemap)"}`);
  if (!process.env.UMAMI_SCRIPT_URL) console.warn("WARNING: UMAMI_SCRIPT_URL and UMAMI_WEBSITE_ID are not set: this build has no visitor statistics");
  // The pre-publish check: a page missing its head tags or the Umami script stops the publish here, before anything is deployed.
  const problems = checkSite(outDir, { siteUrl: (process.env.SITE_URL ?? "").replace(/\/+$/, ""), umami: checkUmami(process.env.UMAMI_SCRIPT_URL, process.env.UMAMI_WEBSITE_ID) });
  // BOS-4138: no copyable command may carry a placeholder the reader must fill in. This part needs no network, so it runs on
  // every build (and so on every branch); publish-site.sh runs the full check, every URL and release file, before it deploys.
  const commandProblems = checkCommandPlaceholders({ dist: outDir });
  if (problems.length || commandProblems.length) {
    console.error([...problems, ...commandProblems].map((p) => "- " + p).join("\n"));
    console.error(`\nSite check failed: ${problems.length + commandProblems.length} problem(s)`);
    process.exit(1);
  }
}
