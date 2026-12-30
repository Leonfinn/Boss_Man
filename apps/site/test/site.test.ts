import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, checkPortalUrl, checkUmami, fill, parseChangelog, parsePage, portalBlocks, readChangelog, requireSiteUrlOnPages, whatsNewPage } from "../scripts/build.mjs";
import { checkSite, xmlProblem } from "../scripts/check.mjs";
import * as permissionWords from "../../../packages/shared/src/permission-words.mjs";

let tmp: string;
let dist: string;
const realSrc = path.join(__dirname, "..", "src");
beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-test-"));
  dist = path.join(tmp, "dist");
  // Builds the real src/ unchanged, so a ticket number left in a real guide or page fails the build.
  build({ srcDir: realSrc, outDir: dist, siteUrl: "", portalUrl: "" });
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const read = (file: string) => readFileSync(path.join(dist, file), "utf8");
const edit = (file: string, fn: (html: string) => string) => {
  const f = path.join(dist, file);
  const original = readFileSync(f, "utf8");
  writeFileSync(f, fn(original));
  return () => writeFileSync(f, original);
};
const htmlFiles = () => (readdirSync(dist, { recursive: true }) as string[]).map(String).filter((f) => f.endsWith(".html"));

describe("build", () => {
  it("writes the home page, the 404 page, the guides index and every guide, each with the shared header and footer", () => {
    const files = htmlFiles();
    for (const p of ["index.html", "404.html", "guides/index.html", "guides/install-boss-man.html"]) expect(files).toContain(p);
    for (const f of files) {
      const html = read(f);
      expect(html).toContain('<html lang="en-GB">');
      expect(html).toContain("Skip to the content");
      expect(html).toContain('<nav aria-label="Main" id="main-menu">');
      expect(html).toContain('<footer class="foot dark">');
    }
  });

  it("marks the current page in the menu and links the repo from config", () => {
    expect(read("guides/install-boss-man.html")).toMatch(/<a class="btn small" href="\/guides\/install-boss-man" aria-current="page">Install<\/a>/);
    expect(read("guides/index.html")).toMatch(/<a href="\/guides\/" aria-current="page">Guides<\/a>/);
    expect(read("index.html")).toContain('href="https://github.com/Leonfinn/Boss_Man/issues"');
  });

  it("builds a guide with its list, headings list, previous and next links and a Copy button", () => {
    const html = read("guides/install-boss-man.html");
    expect(html).toContain('<nav class="g-nav" aria-label="Guides">');
    expect(html).toContain('<nav class="g-toc" aria-label="On this page">');
    expect(html).toContain('<a href="/guides/install-boss-man" aria-current="page">Install Boss Man</a>');
    expect(html).toContain('data-copy aria-label="Copy: ');
    // BOS-4209: commands carry no <host-ip> placeholder any more, escaped or raw (it pastes as a shell error)
    expect(html).not.toContain("&lt;host-ip&gt;");
    expect(html).not.toContain("<host-ip>");
    expect(html).toContain('<div class="check">');
  });

  it("builds the chooser and one page per host, with their shared steps in, and no page for the shared blocks (BOS-3067)", () => {
    const files = htmlFiles();
    for (const p of ["truenas", "proxmox", "linux"]) {
      expect(files).toContain(`guides/install-on-${p}.html`);
      const html = read(`guides/install-on-${p}.html`);
      expect(html).not.toContain("{{>");
      expect(html).toContain("docker-compose.images.yml"); // the "Get the files" block was put in
      expect(html).toMatch(/<a class="btn small" href="\/guides\/install-boss-man" aria-current="page">Install<\/a>/);
    }
    expect(files.filter((f) => f.includes("_shared"))).toEqual([]);
    const chooser = read("guides/install-boss-man.html");
    expect(chooser).toContain("Which machine are you installing on?");
    expect(chooser).toContain('id="build-from-source"');
    expect(chooser).not.toContain("run --rm setup"); // the image steps live on the host pages now
    expect(read("guides/index.html")).toContain('href="/guides/install-on-truenas"');
  });

  it("shows the promo video near the top: the loop is out of sight until someone asks, and it ships its files (BOS-3693)", () => {
    const html = read("index.html");
    const hero = html.slice(html.indexOf('<section class="hero dark">'), html.indexOf("<!-- 2. The board -->"));
    // The loop plays muted by itself, inline on a phone, and stops being drawn when the full video is shown.
    expect(hero).toMatch(/<video class="promo-loop"[^>]* autoplay muted loop playsinline preload="metadata"/);
    expect(hero).toMatch(/<video class="promo-full"[^>]* controls [^>]*preload="none"/);
    // A browser that prefers less motion gets the still and its play button, never an autoplaying animation.
    expect(hero).toContain('<img class="promo-still" src="/img/promo-poster.jpg"');
    expect(hero).toContain('<script src="/promo.js" defer></script>');
    expect(hero).toContain('<button class="promo-play" type="button" aria-label="Play the silent loop"></button>');
    // "Watch the full video" is a real control on the site, not a link to GitHub, and it does not claim sound: the
    // promo video has no audio track. The length is measured from docs/promo/facts.json (BOS-3694), not typed by hand.
    // The line beside it introduces the button without saying "the full video" a second time (BOS-4135).
    expect(hero).toContain('Prefer the whole thing? <button class="promo-watch" type="button" aria-controls="promo">Play the full video (1 minute 4 seconds)</button>');
    // The visible caption says "the full video" once (the button); it used to say it twice, as did the intro line.
    const caption = hero.match(/<figcaption[^>]*promo-caption[^>]*>([\s\S]*?)<\/figcaption>/)?.[1] ?? "";
    expect(caption.match(/full video/gi)?.length).toBe(1);
    expect(hero).toContain('aria-label="The full Boss Man promo video, 1 minute 4 seconds long."');
    expect(hero).not.toMatch(/with sound/i);
    expect(hero).not.toMatch(/github\.com/);
    for (const f of ["img/promo-loop.mp4", "img/promo-full.mp4", "img/promo-poster.jpg", "promo.js"]) expect(existsSync(path.join(dist, f)), f).toBe(true);
    // The loop is much smaller than the GIF it was made from, so the home page stays light on a phone.
    const loop = readFileSync(path.join(dist, "img/promo-loop.mp4")).length;
    const gif = readFileSync(path.join(__dirname, "..", "..", "..", "docs/promo/boss-man-promo-loop.gif")).length;
    expect(loop).toBeLessThan(200_000);
    expect(loop * 4).toBeLessThan(gif);
  });

  it("builds 'How the work goes' as three time cards in order busy, done, setup, then the away strip", () => {
    const html = read("index.html");
    const section = html.slice(html.indexOf("Give it five minutes or an afternoon"), html.indexOf("Reviews, permissions, models"));
    expect(section).not.toContain("review-marker");
    expect(section.match(/<span class="bar" aria-hidden="true">/g)).toHaveLength(3);
    const order = ["Five minutes", "An hour", "An afternoon", "boss-busy.webp", "boss-done.webp", "boss-setup.webp", "While you're away"].map((s) => section.indexOf(s));
    expect(order.every((n) => n > -1)).toBe(true);
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
    expect(order[3]).toBeLessThan(order[4]);
    expect(order[4]).toBeLessThan(order[5]);
    expect(order[5]).toBeLessThan(order[6]);
    for (const img of section.match(/<img [^>]*>/g) ?? []) expect(img).toMatch(/width="\d+" height="\d+"/);
  });

  it("lists Troubleshooting, then the Glossary, then the FAQ, last in the guides list, and links every glossary term to a real guide section", () => {
    const html = read("guides/index.html");
    const cards = html.indexOf('class="g-cards"'); // the header menu links /faq too, so only look at the guide cards
    const at = (p: string) => html.indexOf(`<a href="${p}">`, cards);
    expect(at("/guides/troubleshooting")).toBeGreaterThan(at("/guides/updates-and-backups"));
    expect(at("/guides/glossary")).toBeGreaterThan(at("/guides/troubleshooting"));
    expect(at("/faq")).toBeGreaterThan(at("/guides/glossary"));
    const glossary = read("guides/glossary.html");
    expect((glossary.match(/<li><strong>/g) ?? []).length).toBeGreaterThanOrEqual(62);
    for (const m of glossary.matchAll(/href="(\/guides\/[a-z0-9-]+)(?:#([^"]+))?"/g)) {
      const page = read(`${m[1].slice(1)}.html`);
      if (m[2]) expect(page, `${m[0]} has no target`).toContain(`id="${m[2]}"`);
    }
    for (const m of read("guides/troubleshooting.html").matchAll(/>From: <a href="(\/guides\/[a-z0-9-]+)/g)) expect(existsSync(path.join(dist, `${m[1].slice(1)}.html`))).toBe(true);
  });

  it("names each glossary link by its guide, not a 'Guide N' number nobody sees, and keeps the terms A to Z under each letter", () => {
    const md = readFileSync(new URL("../src/guides/glossary.md", import.meta.url), "utf8");
    expect(md.match(/\[Guide \d+\]/g) ?? []).toEqual([]);
    for (const section of md.split(/^## /m).slice(1)) {
      const terms = [...section.matchAll(/^- \*\*([^*]+)\*\*/gm)].map((m) => m[1]);
      // Word by word, as a dictionary sorts: "Check worker" before "Checks before merging".
      const sorted = [...terms].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
      expect(terms, `glossary letter ${section.slice(0, 1)}`).toEqual(sorted);
    }
  });

  it("builds the Boss Man vs Paperclip page with its dated table, and links it from the FAQ and the Paperclip guide (BOS-3605)", () => {
    const html = read("boss-man-vs-paperclip.html");
    expect(html).toContain("<h1>Boss Man vs Paperclip: self-hosted AI agent tools compared</h1>");
    expect(html).toContain("<strong>Checked on 4 December 2026</strong>");
    expect(html).toContain('<div class="g-table" tabindex="0"');
    // Every Paperclip row links to a Paperclip source: the table's Paperclip column and the "ahead" links.
    expect(html).toMatch(/href="https:\/\/paperclip\.ing\/"/);
    expect(html).toMatch(/href="https:\/\/docs\.paperclip\.ing\/reference\/adapters\/overview\/"/);
    expect(read("faq.html")).toContain('<a href="/boss-man-vs-paperclip">Boss Man vs Paperclip</a>');
    expect(read("guides/move-from-paperclip.html")).toContain('<a href="/boss-man-vs-paperclip">Boss Man vs Paperclip</a>');
    // In the Questions group, after the FAQ (order 15), not replacing it.
    const cards = read("guides/index.html");
    const list = cards.slice(cards.indexOf('class="g-cards"'));
    expect(list.indexOf('href="/boss-man-vs-paperclip"')).toBeGreaterThan(list.indexOf('href="/faq"'));
  });

  it("shows the shared plain words about keys, addresses, the fence and No route to host in both guides (BOS-4438)", () => {
    for (const file of ["guides/permissions.html", "guides/what-keeps-agents-fenced-in.html"]) {
      const html = read(file);
      for (const sentence of [
        permissionWords.ADDRESS_OPEN_ALLOWS,
        permissionWords.ADDRESS_SSH_ALLOWS,
        permissionWords.ADDRESS_WHILE_GUARD_OPEN,
        permissionWords.ADDRESS_GUARD_UNPROVEN,
        ...Object.values(permissionWords.KEY_ACCESS_LINES),
        permissionWords.GUARD_OFF_LINE,
        permissionWords.FENCE_OFF_CONSEQUENCE,
        permissionWords.FENCE_OFF_ISOLATION,
        permissionWords.NO_ROUTE_TO_HOST,
        permissionWords.ASK_FOR_ADDRESS,
      ]) {
        expect(html, `${file} is missing: ${sentence}`).toContain(sentence);
      }
    }
  });

  it("shows the shared private tool-server warning and Google sign-in copy words in their guides (BOS-4438)", () => {
    expect(read("guides/add-ons.html")).toContain(permissionWords.TOOL_SERVER_PRIVATE_WARNING);
    const models = read("guides/agents-and-models.html");
    expect(models).toContain(permissionWords.GOOGLE_SIGNIN_COPY_READ);
    expect(models).toMatch(/With the fence Off, .* commands in a Google run can read it/);
  });

  it("sends the old page addresses to their new homes", () => {
    const redirects = read("_redirects");
    expect(redirects).toContain("/get-started /guides/install-boss-man 301");
    expect(redirects).toContain("/how-it-works /guides/how-boss-man-works 301");
    expect(redirects).toContain("/features / 301");
  });

  it("does not ship an email link, the old early-access button or the old beta line", () => {
    for (const f of htmlFiles()) {
      const html = read(f);
      expect(html).not.toMatch(/mailto:|early access|email us|planned for the beta|come with the beta/i);
    }
  });

  it("carries no owner address: only the documented example IP, no home paths, no real tailnet name", () => {
    for (const f of htmlFiles()) {
      const html = read(f);
      const ips = [...html.matchAll(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g)].map((m) => m[0]);
      // 0.0.0.0 is the "listen everywhere" setting; 127.0.0.1 is loopback (Paperclip's built-in database in the
      // Paperclip guide), so neither can be an owner's address.
      expect(ips.filter((ip) => ip !== "192.168.1.20" && ip !== "0.0.0.0" && ip !== "127.0.0.1"), f).toEqual([]);
      expect(html, f).not.toMatch(/\/home\/(?!you\b)[a-z]|\/mnt\/|\/Users\//);
      for (const m of html.matchAll(/([\w<>-]+)\.ts\.net/g)) expect(m[1], f).toMatch(/<tailnet>|&lt;tailnet&gt;|^tailnet$/);
    }
  });

  it("adds canonical links and a sitemap only when SITE_URL is set", () => {
    expect(existsSync(path.join(dist, "sitemap.xml"))).toBe(false);
    const withUrl = path.join(tmp, "dist-url");
    build({ srcDir: realSrc, outDir: withUrl, siteUrl: "https://example.test/", portalUrl: "" });
    expect(readFileSync(path.join(withUrl, "guides/install-boss-man.html"), "utf8")).toContain('<link rel="canonical" href="https://example.test/guides/install-boss-man">');
    const sitemap = readFileSync(path.join(withUrl, "sitemap.xml"), "utf8");
    expect(sitemap).toContain("<loc>https://example.test/guides/install-boss-man</loc>");
    expect(sitemap).toContain("<loc>https://example.test/guides/</loc>");
    expect(sitemap).not.toContain("404");
    expect(readFileSync(path.join(withUrl, "index.html"), "utf8")).toContain('property="og:image" content="https://example.test/img/og-v2.png"');
    expect(checkSite(withUrl, { siteUrl: "https://example.test" })).toEqual([]);
  });

  it("writes an Atom feed of the changelog, newest first, only when SITE_URL is set", () => {
    expect(existsSync(path.join(dist, "whats-new.xml"))).toBe(false);
    expect(read("index.html")).not.toContain("whats-new.xml");
    expect(read("whats-new.html")).not.toContain("Follow by feed");
    const withUrl = path.join(tmp, "dist-feed");
    build({ srcDir: realSrc, outDir: withUrl, siteUrl: "https://example.test", portalUrl: "" });
    const feed = readFileSync(path.join(withUrl, "whats-new.xml"), "utf8");
    const source = readFileSync(path.join(__dirname, "..", "..", "..", "CHANGELOG.md"), "utf8");
    const first = /^## (.+)$/m.exec(source)![1];
    const id = first.toLowerCase().replace(/ /g, "-");
    expect(xmlProblem(feed)).toBe("");
    expect(feed).toContain(`<id>https://example.test/whats-new#${id}</id>`);
    expect(feed).toContain(`<title>${first}</title>`);
    const [day, month, year] = first.split(" ");
    const iso = new Date(Date.UTC(+year, ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"].indexOf(month), +day)).toISOString().replace(".000Z", "Z");
    expect(feed).toMatch(new RegExp(`</title>\\s*<updated>${iso}</updated>\\s*<content type="html">&lt;`));
    expect(feed.match(/<updated>/g)!.length).toBeLessThanOrEqual(21);
    expect(feed.indexOf(`<updated>${iso}</updated>`)).toBeLessThan(feed.indexOf("<entry>"));
    const head = '<link rel="alternate" type="application/atom+xml" title="Boss Man: What\'s new" href="/whats-new.xml">';
    for (const f of ["index.html", "404.html", "whats-new.html", "guides/index.html"]) expect(readFileSync(path.join(withUrl, f), "utf8"), f).toContain(head);
    expect(readFileSync(path.join(withUrl, "whats-new.html"), "utf8")).toContain('<a href="/whats-new.xml">Follow by feed</a>');
    expect(checkSite(withUrl, { siteUrl: "https://example.test" })).toEqual([]);
  });

  it("caps the feed at 20 entries", () => {
    const f = path.join(tmp, "long-changelog.md");
    const days = Array.from({ length: 25 }, (_, i) => `## ${25 - i} October 2026\n\n**In image 0.1.0-beta.1**\n\n- Change ${i}\n`).join("\n");
    writeFileSync(f, `# Title\n\n${days}`);
    const out = path.join(tmp, "dist-long");
    build({ srcDir: realSrc, outDir: out, siteUrl: "https://example.test", portalUrl: "", changelogFile: f });
    const feed = readFileSync(path.join(out, "whats-new.xml"), "utf8");
    expect(feed.match(/<entry>/g)).toHaveLength(20);
    expect(feed).toContain("<updated>2026-10-25T00:00:00Z</updated>\n  <entry>");
    expect(feed).not.toContain("<title>5 October 2026</title>");
  });

  it("the site check fails when the feed is missing or not well-formed", () => {
    const withUrl = path.join(tmp, "dist-feed-check");
    build({ srcDir: realSrc, outDir: withUrl, siteUrl: "https://example.test", portalUrl: "" });
    const file = path.join(withUrl, "whats-new.xml");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, good.replace("</feed>", ""));
    expect(checkSite(withUrl, { siteUrl: "https://example.test" }).join("\n")).toMatch(/whats-new\.xml is not well-formed XML/);
    writeFileSync(file, good.replace("<title>Boss Man", "<title>Boss & Man"));
    expect(checkSite(withUrl, { siteUrl: "https://example.test" }).join("\n")).toMatch(/bare &/);
    rmSync(file);
    expect(checkSite(withUrl, { siteUrl: "https://example.test" })).toContain("whats-new.xml is missing");
  });

  it("fails a Cloudflare Pages build without SITE_URL", () => {
    expect(() => requireSiteUrlOnPages({ CF_PAGES: "1" })).toThrow(/SITE_URL/);
    expect(() => requireSiteUrlOnPages({ CF_PAGES: "1", SITE_URL: "https://example.com" })).not.toThrow();
    expect(() => requireSiteUrlOnPages({})).not.toThrow();
  });

  it("rejects a SITE_URL that is not a bare https origin", () => {
    const out = path.join(tmpdir(), "site-bad-url");
    for (const bad of ["example.com", "http://example.com", "https://example.com/docs", "https://exa mple.com"]) {
      expect(() => build({ outDir: out, siteUrl: bad })).toThrow(/SITE_URL/);
    }
    rmSync(out, { recursive: true, force: true });
  });

  it("fails on an unknown placeholder or a page without a description", () => {
    expect(() => fill("{{nope}}", { repo: "x" }, "t.html")).toThrow(/unknown placeholder/);
    expect(() => parsePage("---\ntitle: A\npath: /a\n---\n<h1>A</h1>", "a.html")).toThrow(/description/);
  });

  it("strips matching quotes around a front-matter value, so a title with a colon keeps its words and not the quotes (BOS-3605)", () => {
    const { meta } = parsePage('---\ntitle: "A title: with a colon"\nnavTitle: \'Single\'\ndescription: plain\npath: /x\n---\n', "x.md");
    expect(meta.title).toBe("A title: with a colon");
    expect(meta.navTitle).toBe("Single");
    expect(meta.description).toBe("plain"); // unquoted values are left alone
    // The built page's <title> and <h1> show no quote marks, whichever page used quoted front matter.
    expect(read("boss-man-vs-paperclip.html")).not.toMatch(/<title>[^<]*&quot;|<h1>[^<]*&quot;/);
    expect(read("guides/what-agents-cost.html")).not.toMatch(/<title>[^<]*&quot;|<h1>[^<]*&quot;/);
  });
  it("fails the build for a ticket number in a guide or a page, naming the file and the number (BOS-3793)", () => {
    const src = path.join(tmp, "ticket-src");
    const out = path.join(tmp, "ticket-out");
    cpSync(realSrc, src, { recursive: true });
    const guide = (body: string) =>
      writeFileSync(path.join(src, "guides", "add-ons.md"), `---\ntitle: Add-ons\ndescription: Add-ons\ngroup: Start here\norder: 1\nlead: Add-ons.\npath: /guides/add-ons\n---\n${body}\n`);

    guide("The release files are being worked on (BOS-2913).");
    expect(() => build({ srcDir: src, outDir: out, siteUrl: "", portalUrl: "" })).toThrow(/add-ons\.md: "BOS-2913" looks like a ticket number/);

    // The include a guide pulls in is checked too.
    writeFileSync(path.join(src, "guides", "_shared", "block.md"), "See BOS-12 for the fix.\n");
    guide("{{> block}}");
    expect(() => build({ srcDir: src, outDir: dist, siteUrl: "", portalUrl: "" })).toThrow(/["\u201c]BOS-12["\u201d] looks like a ticket number/);

    // A page's body is checked, but an HTML comment in it is not.
    guide("Plain words only.");
    writeFileSync(path.join(src, "pages", "owned.html"), "---\ntitle: A\ndescription: A\npath: /a\n---\n<p>See BOS-7.</p>\n");
    expect(() => build({ srcDir: src, outDir: out, siteUrl: "", portalUrl: "" })).toThrow(/owned\.html: "BOS-7" looks like a ticket number/);
    writeFileSync(path.join(src, "pages", "owned.html"), "---\ntitle: A\ndescription: A\npath: /a\n---\n<!-- approved on BOS-1080 -->\n<p>Plain words.</p>\n");
    expect(() => build({ srcDir: src, outDir: out, siteUrl: "", portalUrl: "" })).not.toThrow();

    // The real site's CSS carries ticket numbers in its comments and is never checked.
    expect(readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8")).toMatch(/BOS-\d+/);
    expect(() => build({ srcDir: realSrc, outDir: dist, siteUrl: "", portalUrl: "" })).not.toThrow();
    rmSync(src, { recursive: true, force: true });
  });

  it("matches the ticket-number check against a number added to a real guide (BOS-3793)", () => {
    const src = path.join(tmp, "ticket-real");
    const out = path.join(tmp, "ticket-real-out");
    cpSync(realSrc, src, { recursive: true });
    const file = path.join(src, "guides", "how-boss-man-works.md");
    const original = readFileSync(file, "utf8").replace(/^(---\n[\s\S]*?\n---\n)/, "$1\nFixed in BOS-4242.\n\n");
    writeFileSync(file, original);
    expect(() => build({ srcDir: src, outDir: out, siteUrl: "", portalUrl: "" })).toThrow(/how-boss-man-works\.md: "BOS-4242" looks like a ticket number/);
    rmSync(src, { recursive: true, force: true });
  });

  it("has no allowed list: a ticket number is refused on the What's new page and in a guide alike", () => {
    expect(() => parseChangelog("## 1 December 2026\n**In image 0.1.0**\n- A change (BOS-1658).\n")).toThrow(/"BOS-1658" looks like a ticket number/);
    expect(() => parsePage("---\ntitle: A\ndescription: A\npath: /a\n---\n<p>BOS-7</p>\n", "a.html")).toThrow(/a\.html: "BOS-7" looks like a ticket number/);
    expect(() => parsePage("---\ntitle: A\ndescription: A\npath: /a\n---\n<p>Fixed in bos-7.</p>\n", "a.html")).toThrow(/"bos-7" looks like a ticket number/);
    expect(() => parsePage("---\ntitle: A\ndescription: A\npath: /a\n---\n<p>Version BOSS-7 and BOS7 are not ticket numbers.</p>\n", "a.html")).not.toThrow();
  });
});

describe("About page", () => {
  it("builds /about in its own head, with the owner's words as they were approved", () => {
    const html = read("about.html");
    expect(html).toContain('<section class="about-head dark">');
    expect(html).toContain("<h1>About me</h1>");
    expect(html).toContain("I'm a product manager, and I've worked on some of England's largest IT systems");
    expect(html).toContain('<p class="byline">Leon Finnerty</p>');
    expect(html).toContain('<h2 id="story-h">Why I built Boss Man</h2>');
    expect(html).toContain("<h3>What Boss Man does differently</h3>");
    expect((html.match(/<li>/g) ?? []).length).toBeGreaterThanOrEqual(5); // the 5-item feature list, plus the one footer item
    expect(html).toContain('id="short-h">Boss Man in short');
    expect(html).not.toMatch(/slot-tag|photo-slot|placeholder|pull|Where it's going/i); // the owner left those blank
  });

  it("puts the owner's photo in the 4:5 frame with the given alt, width and height", () => {
    expect(read("about.html")).toMatch(/<img class="photo" src="\/img\/owner\.webp" width="725" height="900" alt="Leon Finnerty, smiling, on a clifftop above the sea\.">/);
  });

  it("ships an optimised WebP with no EXIF or location data", () => {
    const webp = readFileSync(path.join(dist, "img/owner.webp"));
    expect(webp.toString("ascii", 0, 4)).toBe("RIFF");
    expect(webp.toString("ascii", 8, 12)).toBe("WEBP");
    expect(webp.length).toBeLessThan(100_000);
    const text = webp.toString("latin1");
    for (const tag of ["EXIF", "GPS", "XMP"]) expect(text).not.toContain(tag);
  });

  it("links About from the header, the phone menu and the footer on every page, marked current on About", () => {
    for (const f of htmlFiles()) {
      const html = read(f);
      const footer = html.slice(html.indexOf('<nav aria-label="Footer">'));
      expect(html, f).toMatch(/<a href="\/about" aria-current="page">About<\/a>|<a href="\/about">About<\/a>/);
      expect(footer, f).toContain('<a href="/about">About</a>');
    }
    expect(read("about.html")).toContain('<a href="/about" aria-current="page">About</a>');
    expect(read("index.html")).not.toContain('href="/about" aria-current');
  });
});

describe("Known issues page", () => {
  it("publishes the public known-issues list at /known-issues with its checked date and every re-checked entry", () => {
    const html = read("known-issues.html");
    expect(html).toContain("<h1>Known issues</h1>");
    const source = readFileSync(path.join(__dirname, "..", "src", "guides", "known-issues.md"), "utf8");
    const m = /^checked: (\d{4})-(\d{2})-(\d{2})$/m.exec(source);
    expect(m, "known-issues.md must hold checked: YYYY-MM-DD").not.toBeNull();
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    expect(html).toContain(`Checked against Boss Man's code on ${Number(m![3])} ${months[Number(m![2]) - 1]} ${m![1]}.`);
    expect(html).toContain('id="only-one-person-can-log-in"');
    expect(html).toContain('id="the-server-and-the-database-have-no-memory-limit-unless-you-set-one"');
    expect(html).toContain('id="build-from-source-installs-runner-changes-wait-for-a-runner-update"');
    expect(html).toContain('id="agents-cannot-reach-other-machines-on-your-home-network-until-you-open-them"');
    // Entries dropped as fixed or unconfirmed stay off the public page.
    expect(html).not.toMatch(/no stop-all|not the tip of main/i);
    expect(html).not.toMatch(/\bBOS-\d+/i);
  });

  it("is linked from the footer of every page, the install guide and the guides index", () => {
    for (const f of htmlFiles()) {
      const html = read(f);
      const footer = html.slice(html.indexOf('<nav aria-label="Footer">'));
      expect(footer, f).toContain('<a href="/known-issues">Known issues</a>');
    }
    expect(read("guides/install-boss-man.html")).toContain('href="/known-issues"');
    expect(read("guides/install-boss-man.html")).toContain("Known problems in the beta");
    expect(read("guides/index.html")).toContain('href="/known-issues"');
  });

  it("refuses a checked date that is not a real YYYY-MM-DD date", () => {
    const src = path.join(tmp, "checked-src");
    const out = path.join(tmp, "checked-out");
    cpSync(realSrc, src, { recursive: true });
    const file = path.join(src, "guides", "known-issues.md");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace(/^checked: .+$/m, "checked: 2026-02-30"));
    expect(() => build({ srcDir: src, outDir: out, siteUrl: "", portalUrl: "" })).toThrow(/checked must be a real date/);
    writeFileSync(file, original.replace(/^checked:.*\n/m, ""));
    expect(() => build({ srcDir: src, outDir: out, siteUrl: "", portalUrl: "" })).not.toThrow();
    rmSync(src, { recursive: true, force: true });
  });
});

describe("What's new page", () => {
  const changelog = (text: string) => {
    const f = path.join(tmp, "CHANGELOG-test.md");
    writeFileSync(f, text);
    return () => readChangelog(f);
  };

  it("builds /whats-new from the repo's CHANGELOG.md, newest entry first, without the file's preamble or the release-step comment", () => {
    const html = read("whats-new.html");
    const source = readFileSync(path.join(__dirname, "..", "..", "..", "CHANGELOG.md"), "utf8");
    const first = /^## (.+)$/m.exec(source)![1];
    expect(html).toContain("<h1>What's new</h1>");
    expect(html).toContain(`<h2 id="${first.toLowerCase().replace(/ /g, "-")}">${first}</h2>`);
    expect(html).toContain(`<meta name="description" content="Release notes for Boss Man, newest first: new features, fixes and changes to how it installs and updates.">`);
    expect(html).not.toContain("# What's new in Boss Man");
    expect(html).not.toMatch(/release step|<!--(?!\/?email_off-->)/i); // the page's own two markers (BOS-4990) are the only comments
    expect(html).toContain('href="/guides/updates-and-backups"');
  });

  it("is linked from the main menu and the footer of every page, marked current on its own page, and from the updating guide", () => {
    for (const f of htmlFiles()) {
      const html = read(f);
      const menu = html.slice(html.indexOf('<nav aria-label="Main"'), html.indexOf("</nav>"));
      const footer = html.slice(html.indexOf('<nav aria-label="Footer">'));
      expect(menu, f).toMatch(/<a href="\/whats-new"( aria-current="page")?>What's new<\/a>/);
      expect(footer, f).toContain('<a href="/whats-new">What\'s new</a>');
    }
    expect(read("whats-new.html")).toContain('<a href="/whats-new" aria-current="page">What\'s new</a>');
    expect(read("index.html")).not.toContain('href="/whats-new" aria-current');
    expect(read("guides/updates-and-backups.html")).toContain('href="/whats-new"');
  });

  it("carries no ticket number, host address or home path on the built page", () => {
    const html = read("whats-new.html");
    expect(html).not.toMatch(/\bBOS-\d+/i);
    expect(html).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\.ts\.net|\/mnt\/|\/home\//);
  });

  it("stops the build on an entry that is not a date, dates out of order or repeated, a ticket number, or no entries", () => {
    const ok = "# What's new\n\nIntro.\n\n## 16 November 2026\n\n**In image 0.1.0-beta.1**\n\n- A change.\n\n## 2 November 2026\n\n**In image 0.1.0-beta.1**\n\n- Another.\n";
    expect(changelog(ok)().dates).toEqual(["16 November 2026", "2 November 2026"]);
    expect(changelog(ok.replace("16 November", "Week 46"))).toThrow(/is not a date/);
    expect(changelog(ok.replace("16 November", "31 November"))).toThrow(/is not a date/);
    expect(changelog(ok.replace("16 November", "16 Nov"))).toThrow(/is not a date/);
    expect(changelog(ok.replace("16 November", "1 November"))).toThrow(/out of order/);
    expect(changelog(ok.replace("16 November", "2 November"))).toThrow(/out of order/);
    expect(changelog(ok.replace("A change.", "A change (BOS-1658)."))).toThrow(/ticket number/);
    expect(changelog("# What's new\n\nNothing yet.\n")).toThrow(/no entries/);
  });

  it("accepts the two image label shapes under a date, and a split day's second label before its older lines", () => {
    const page = (date: string, label: string, body = "- A change.") => `# What's new\n\n## ${date}\n\n${label}\n\n${body}\n`;
    const read = (text: string) => changelog(text)();

    const inImage = read(page("16 November 2026", "**In image 0.1.0-beta.4**"));
    expect(inImage.dates).toEqual(["16 November 2026"]);
    expect(inImage.sections[0].labels).toEqual([{ index: 2, kind: "in", version: "0.1.0-beta.4", line: "**In image 0.1.0-beta.4**" }]);

    const notImage = read(page("16 November 2026", "**Not in an image yet:** comes with the next weekly image (Tuesdays)."));
    expect(notImage.sections[0].labels[0]).toMatchObject({ kind: "not", note: "comes with the next weekly image (Tuesdays)." });

    const split = read(page("1 December 2026", "**Not in an image yet:** comes with the next weekly image (Tuesdays).", "- A later change.\n\n**In image 0.1.0-beta.4**\n\n- An older change."));
    expect(split.sections[0].labels.map((l) => l.kind)).toEqual(["not", "in"]);

    // After the release relabels the top of a split day, both labels are "In image", each with its own version.
    const releasedSplit = read(page("1 December 2026", "**In image 0.1.0-beta.5**", "- A newer change.\n\n**In image 0.1.0-beta.4**\n\n- An older change."));
    expect(releasedSplit.sections[0].labels.map((l) => l.version)).toEqual(["0.1.0-beta.5", "0.1.0-beta.4"]);
  });

  it("refuses a date with no label, an unknown label shape, a second label of the same kind, or a not-yet label below an in-image one, naming the date", () => {
    const page = (text: string) => `# What's new\n\n${text}\n`;
    const read = (text: string) => changelog(text);

    expect(read(page("## 16 November 2026\n\n- A change.\n"))).toThrow(/16 November 2026.*no image label line/);
    expect(read(page("## 16 November 2026\n\n**In image beta.4**\n\n- A change.\n"))).toThrow(/16 November 2026.*unknown image label line/);
    expect(read(page("## 16 November 2026\n\n**Coming soon**\n\n- A change.\n"))).toThrow(/16 November 2026.*unknown image label line/);
    // A second "Not in an image yet" is one not-yet label too many.
    expect(read(page("## 16 November 2026\n\n**Not in an image yet:** first.\n\n- A change.\n\n**Not in an image yet:** second.\n\n- Another.\n"))).toThrow(/16 November 2026/);
    // Two labels with nothing between them are not a split day.
    expect(read(page("## 16 November 2026\n\n**In image 0.1.0-beta.4**\n\n**In image 0.1.0-beta.3**\n\n- A change.\n"))).toThrow(/16 November 2026.*nothing between/);
    // A not-yet date below an in-image date is out of order, whether on another date or on the same split day.
    expect(read(page("## 16 November 2026\n\n**In image 0.1.0-beta.4**\n\n- A change.\n\n## 15 November 2026\n\n**Not in an image yet:** later.\n\n- Another.\n"))).toThrow(/15 November 2026.*below an "In image" one/);
    expect(read(page("## 16 November 2026\n\n**In image 0.1.0-beta.4**\n\n- A change.\n\n**Not in an image yet:** later.\n\n- Another.\n"))).toThrow(/16 November 2026.*below an "In image" one/);
    // The label must be the first thing under the heading.
    expect(read(page("## 16 November 2026\n\n- A change.\n\n**Not in an image yet:** comes next.\n"))).toThrow(/16 November 2026/);
  });

  it("shows each label as a badge, links an in-image badge to its GitHub release, and keeps the note beside the not-yet badge", () => {
    // A fixed changelog, so a real release relabelling an entry can never fail this: both badge kinds are always here.
    const fixture = "# What's new\n\n## 16 November 2026\n\n**Not in an image yet:** comes with the next weekly image (Tuesdays).\n\n- A change.\n\n## 2 November 2026\n\n**In image 0.1.0-beta.3**\n\n- An older change.\n";
    const { content: html } = whatsNewPage(parseChangelog(fixture), { vars: { repo: "https://github.com/Leonfinn/Boss_Man" }, feed: false, releasedVersions: ["0.1.0-beta.3"] });
    expect(html).toContain('<a class="wn-badge in" href="https://github.com/Leonfinn/Boss_Man/releases/tag/v0.1.0-beta.3">');
    expect(html).toContain("In image 0.1.0-beta.3");
    expect(html).toContain('<span class="wn-badge not">');
    expect(html).toContain("Not in an image yet</span> <span class=\"wn-badge-note\">comes with the next weekly image (Tuesdays).</span>");
    expect(html).not.toContain("<strong>In image");
    expect(html).not.toContain("<strong>Not in an image yet");
    const rows = (html.match(/class="wn-badge-row/g) ?? []).length;
    const labels = (html.match(/In image 0\.1\.0-beta/g) ?? []).length + (html.match(/Not in an image yet<\/span>/g) ?? []).length;
    expect(rows).toBe(labels);
  });

  it("links an In image badge only to a release that exists; until then it says Not in a release yet with no link", () => {
    const fixture = "# What's new\n\n## 11 December 2026\n\n**In image 0.1.0-beta.6**\n\n- A newer change.\n\n## 8 December 2026\n\n**In image 0.1.0-beta.5**\n\n- An older change.\n";
    const repo = "https://github.com/Leonfinn/Boss_Man";
    const published = whatsNewPage(parseChangelog(fixture), { vars: { repo }, feed: false, releasedVersions: ["v0.1.0-beta.5"] }).content;
    expect(published).toContain('<a class="wn-badge in" href="https://github.com/Leonfinn/Boss_Man/releases/tag/v0.1.0-beta.5">');
    expect(published).toContain("In image 0.1.0-beta.5</a>");
    expect(published).toContain("Not in a release yet</span>");
    expect(published).not.toContain("In image 0.1.0-beta.6");
    expect(published).not.toContain("releases/tag/v0.1.0-beta.6");

    // Once the release exists, the same label becomes the link.
    const released = whatsNewPage(parseChangelog(fixture), { vars: { repo }, feed: false, releasedVersions: ["0.1.0-beta.5", "0.1.0-beta.6"] }).content;
    expect(released).toContain('<a class="wn-badge in" href="https://github.com/Leonfinn/Boss_Man/releases/tag/v0.1.0-beta.6">');
    expect(released).toContain("In image 0.1.0-beta.6</a>");
    expect(released).not.toContain("Not in a release yet");

    // With no release list (an offline build), it fails closed: no release link is guessed.
    const unknown = whatsNewPage(parseChangelog(fixture), { vars: { repo }, feed: false }).content;
    expect(unknown).not.toContain("releases/tag/");
    expect(unknown.match(/Not in a release yet<\/span>/g)).toHaveLength(2);
  });

  it("builds the badge state from the RELEASED_VERSIONS list and never links a release it does not name", () => {
    const f = path.join(tmp, "CHANGELOG-releases.md");
    writeFileSync(f, "# What's new\n\n## 11 December 2026\n\n**In image 0.1.0-beta.6**\n\n- A newer change.\n\n## 8 December 2026\n\n**In image 0.1.0-beta.5**\n\n- An older change.\n");
    const missing = path.join(tmp, "dist-release-missing");
    build({ srcDir: realSrc, outDir: missing, siteUrl: "https://example.test", portalUrl: "", changelogFile: f, releasedVersions: ["0.1.0-beta.5"] });
    const missingPage = readFileSync(path.join(missing, "whats-new.html"), "utf8");
    expect(missingPage).toContain("Not in a release yet</span>");
    expect(missingPage).not.toContain("releases/tag/v0.1.0-beta.6");
    expect(readFileSync(path.join(missing, "whats-new.xml"), "utf8")).toContain("Not in a release yet");
    expect(readFileSync(path.join(missing, "whats-new.xml"), "utf8")).not.toContain("In image 0.1.0-beta.6");

    const present = path.join(tmp, "dist-release-present");
    build({ srcDir: realSrc, outDir: present, siteUrl: "https://example.test", portalUrl: "", changelogFile: f, releasedVersions: "0.1.0-beta.5,0.1.0-beta.6" });
    const presentPage = readFileSync(path.join(present, "whats-new.html"), "utf8");
    expect(presentPage).toContain("releases/tag/v0.1.0-beta.6");
    expect(presentPage).not.toContain("Not in a release yet");
  });

  it("renders the repo's real changelog with exactly one badge per entry, whatever the releases have labelled", () => {
    // The light check on the real file: it renders, and each entry has exactly one badge (a split day has two labels).
    const html = read("whats-new.html");
    const changelog = readChangelog(path.join(__dirname, "..", "..", "..", "CHANGELOG.md"));
    const expected = changelog.sections.reduce((n, s) => n + s.labels.length, 0);
    const rows = (html.match(/class="wn-badge-row/g) ?? []).length;
    expect(rows).toBe(expected);
    expect(html).not.toContain("WNLABEL"); // every label line became a badge, none leaked as a token
    // The check bites: the same assertion fails when one entry renders with no badge, or with two.
    const section = (h: string, from: number, to: number) => h.slice(from, to);
    const firstRow = html.indexOf('class="wn-badge-row');
    const noBadge = html.replace(/<p class="wn-badge-row[^>]*">[\s\S]*?<\/p>/, "");
    expect((noBadge.match(/class="wn-badge-row/g) ?? []).length).toBe(expected - 1);
    const tag = section(html, firstRow, html.indexOf("</p>", firstRow));
    const twoBadges = html.replace(tag, tag + tag);
    expect((twoBadges.match(/class="wn-badge-row/g) ?? []).length).toBe(expected + 1);
  });

  it("has the source-vs-image explainer box under the lead, with both panels and the Which do I have pointer", () => {
    const html = read("whats-new.html");
    expect(html).toContain('<aside class="wn-how" aria-labelledby="wn-how-h">');
    expect(html).toContain('<h2 id="wn-how-h">When you get each change</h2>');
    expect(html).toContain("Built from source");
    expect(html).toContain("You get each change as soon as it is added. Update your server to pick it up.");
    expect(html).toContain("Ready-made Docker image");
    expect(html).toContain("A new image comes out once a week, on Tuesdays, with every change up to then. A newer change waits for the next image.");
    expect(html).toContain("Which do I have?");
    expect(html).toContain("You run 0.1.0-beta.3");
    expect(html.indexOf('class="wn-how"')).toBeLessThan(html.indexOf('class="wn-badge-row'));
  });

  it("styles the badge and box from existing tokens, with no amber and no colour-only difference", () => {
    const css = readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
    expect(css).toContain(".news .wn-badge {");
    expect(css).toContain(".news .wn-badge.not { border-style: dashed;");
    expect(css).toContain(".news .wn-badge-row.split {");
    expect(css).toContain(".news .wn-how {");
    const badgeRules = css.slice(css.indexOf(".news .wn-badge {"));
    expect(badgeRules.slice(0, badgeRules.indexOf("}"))).not.toContain("var(--amber)");
  });


  it("keeps the release-step comment out of the page but in the file, so the next release knows what to add", () => {
    const source = readFileSync(path.join(__dirname, "..", "..", "..", "CHANGELOG.md"), "utf8");
    expect(source).toMatch(/<!--[\s\S]*release step[\s\S]*-->/i);
  });
});

describe("roadmap portal link", () => {
  it("is left out of the menu, the footer and the home page while no portal address is set", () => {
    for (const f of ["index.html", "about.html", "guides/install-boss-man.html"]) {
      const html = read(f);
      expect(html).not.toMatch(/class="ext"|Roadmap and feedback|Open the Boss Man roadmap|<!--portal-->/);
    }
  });

  it("shows in the menu, the footer and the home page, in the same tab, once an address is set", () => {
    const out = path.join(tmp, "dist-portal");
    build({ srcDir: realSrc, outDir: out, siteUrl: "", portalUrl: "https://roadmap.example.com/p/abc" });
    const html = readFileSync(path.join(out, "index.html"), "utf8");
    expect(html.match(/href="https:\/\/roadmap\.example\.com\/p\/abc"/g)?.length).toBe(3); // menu, home box, footer
    expect(html).toContain("Open the Boss Man roadmap");
    expect(html).not.toContain("target=");
    expect(html).toContain("Roadmap<span class=\"sr\"> and feedback, on our feedback portal</span>");
    expect(readFileSync(path.join(out, "about.html"), "utf8")).toContain('href="https://roadmap.example.com/p/abc">Open the roadmap');
    expect(checkSite(out)).toEqual([]);
  });

  it("refuses an address that would put a home-network address on the public site", () => {
    expect(checkPortalUrl("")).toBe("");
    expect(checkPortalUrl("https://roadmap.example.com/p/abc")).toBe("https://roadmap.example.com/p/abc");
    for (const bad of ["http://roadmap.example.com", "https://192.168.1.5:3101/portal", "https://10.0.0.2", "https://localhost:3101", "https://nas.local", "https://box.tailnet-name.ts.net", "https://user:pw@example.com", "roadmap", "https://nas"]) {
      expect(() => checkPortalUrl(bad), bad).toThrow(/portal address/);
    }
  });

  it("keeps or drops a marked block", () => {
    expect(portalBlocks("a<!--portal-->b<!--/portal-->c", true)).toBe("abc");
    expect(portalBlocks("a<!--portal-->b<!--/portal-->c", false)).toBe("ac");
  });
});

describe("check", () => {
  it("passes on the real build", () => {
    expect(checkSite(dist)).toEqual([]);
  });

  it("catches a broken internal link and a missing image file", () => {
    const undo = edit("guides/install-boss-man.html", (h) => h.replace('href="/guides/"', 'href="/guidez/"').replace("/img/boss-setup.webp", "/img/none.webp"));
    const undo2 = edit("404.html", (h) => h.replace("/img/boss-stuck.webp", "/img/none.webp"));
    const problems: string[] = checkSite(dist);
    undo();
    undo2();
    expect(problems).toContain('guides/install-boss-man.html: link "/guidez/" does not exist');
    expect(problems).toContain('guides/install-boss-man.html: image "/img/none.webp" does not exist');
    expect(problems).toContain('404.html: image "/img/none.webp" does not exist');
  });

  it("puts SoftwareApplication structured data on the home page only, and the check catches its loss", () => {
    const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(read("index.html"));
    expect(JSON.parse(m![1])).toMatchObject({ "@type": "SoftwareApplication", name: "Boss Man", isAccessibleForFree: true });
    expect(read("about.html")).not.toContain("ld+json");
    const undo = edit("index.html", (h) => h.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, ""));
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain("index.html: missing SoftwareApplication structured data");
  });

  it("catches missing preview tags, a repeated title or description, and a noindex on a public page", () => {
    const undo = edit("about.html", (h) => h.replace(/<meta name="twitter:title"[^>]*>/, "").replace(/<title>[^<]*<\/title>/, "<title>Same</title>").replace("</head>", '<meta name="robots" content="noindex"></head>'));
    const undo2 = edit("whats-new.html", (h) => h.replace(/<title>[^<]*<\/title>/, "<title>Same</title>"));
    const problems: string[] = checkSite(dist);
    undo();
    undo2();
    expect(problems).toContain("about.html: missing twitter:title");
    expect(problems).toContain("about.html: has a noindex robots tag on a public page");
    expect(problems.some((p) => /whats-new\.html: same title as about\.html/.test(p))).toBe(true);
    expect(problems.some((p) => /404\.html: has a noindex/.test(p))).toBe(false);
  });

  it("fails on a title over 60 characters and a description over 160, so search results are not cut off", () => {
    const longTitle = "A".repeat(61);
    const longDescription = "D".repeat(161);
    const undo = edit("about.html", (h) =>
      h
        .replace(/<title>[^<]*<\/title>/, `<title>${longTitle}</title>`)
        .replace(/<meta name="description"[^>]*content="[^"]*"\s*\/?>/, `<meta name="description" content="${longDescription}">`),
    );
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain("about.html: title is 61 characters, over the 60 limit");
    expect(problems).toContain("about.html: description is 161 characters, over the 160 limit");
  });

  it("fails on a public page that no other page links to (an orphan), but not on the 404", () => {
    const orphan = path.join(dist, "orphan-page.html");
    writeFileSync(orphan, read("about.html"));
    const problems: string[] = checkSite(dist);
    rmSync(orphan);
    expect(problems).toContain("orphan-page.html: no other page links to it (an orphan page)");
    expect(problems.some((p) => /404\.html: no other page links to it/.test(p))).toBe(false);
  });

  it("catches a robots.txt that blocks search engines, is missing, or ignores the sitemap", () => {
    const f = path.join(dist, "robots.txt");
    const original = readFileSync(f, "utf8");
    writeFileSync(f, "User-agent: *\nDisallow: /\n");
    const blocked: string[] = checkSite(dist);
    rmSync(f);
    const missing: string[] = checkSite(dist);
    writeFileSync(f, original);
    expect(blocked).toContain("robots.txt blocks the whole site (Disallow: /)");
    expect(missing).toContain("robots.txt is missing");
    const withUrl = path.join(tmp, "dist-robots");
    build({ srcDir: realSrc, outDir: withUrl, siteUrl: "https://example.test", portalUrl: "" });
    writeFileSync(path.join(withUrl, "robots.txt"), "User-agent: *\nAllow: /\n");
    expect(checkSite(withUrl, { siteUrl: "https://example.test" })).toContain("robots.txt does not point to sitemap.xml");
  });

  it("catches a phone picture that points at nothing", () => {
    const undo = edit("index.html", (h) => h.replace('srcset="/img/card-phone.webp"', 'srcset="/img/gone.webp"'));
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain('index.html: image "/img/gone.webp" does not exist');
  });

  it("catches a missing description, a second h1, a missing alt and a mailto link", () => {
    const undo = edit("404.html", (h) =>
      h.replace(/<meta name="description"[^>]*>/, "").replace("</main>", '<h1>Again</h1><img src="/img/hero.webp" width="1" height="1"><a href="mailto:a@b.c">x</a></main>'),
    );
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain("404.html: missing meta description");
    expect(problems).toContain("404.html: has 2 h1 headings, expected 1");
    expect(problems).toContain("404.html: image /img/hero.webp has no alt attribute");
    expect(problems.some((p) => p.includes("mailto link"))).toBe(true);
  });

  it("catches an inline style or script, which the Content-Security-Policy would block", () => {
    const undo = edit("404.html", (h) => h.replace("</main>", '<p style="color:red">x</p><script>alert(1)</script></main>'));
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain("404.html: inline style (the Content-Security-Policy blocks it)");
    expect(problems).toContain("404.html: inline script (the Content-Security-Policy blocks it)");
  });

  it("catches a heading level that is skipped", () => {
    const undo = edit("404.html", (h) => h.replace("</main>", "<h4>Skipped</h4></main>"));
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain("404.html: heading jumps from h1 to h4");
  });

  it("catches a missing lang attribute", () => {
    const undo = edit("index.html", (h) => h.replace(' lang="en-GB"', ""));
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain("index.html: <html> has no lang attribute");
  });

  it("catches an icon url() in the stylesheet that points at nothing", () => {
    const undo = edit("styles.css", (c) => c + '\n.x { background: url("/img/gone.webp"); }');
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain('styles.css: url() "/img/gone.webp" does not exist');
  });
});

describe("Umami page statistics", () => {
  const scriptUrl = "https://stats.example.com/script.js";
  const websiteId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  let tracked: string;
  beforeAll(() => {
    tracked = path.join(tmp, "dist-umami");
    build({ srcDir: realSrc, outDir: tracked, siteUrl: "https://example.test", portalUrl: "https://roadmap.example.com/p/abc", umamiScriptUrl: scriptUrl, umamiWebsiteId: websiteId });
  });
  const umami = { scriptUrl, origin: "https://stats.example.com", websiteId };

  it("puts the script on every page, with no cookie banner and nothing that stores a cookie", () => {
    const files = (readdirSync(tracked, { recursive: true }) as string[]).map(String).filter((f) => f.endsWith(".html"));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const html = readFileSync(path.join(tracked, f), "utf8");
      expect(html, f).toContain(`<script defer src="${scriptUrl}" data-website-id="${websiteId}" data-do-not-track="true" data-exclude-search="true"></script>`);
    }
    expect(checkSite(tracked, { siteUrl: "https://example.test", umami })).toEqual([]);
  });

  it("names the Install, GitHub and Roadmap clicks", () => {
    const home = readFileSync(path.join(tracked, "index.html"), "utf8");
    expect(home).toMatch(/<a class="btn small" href="\/guides\/install-boss-man" data-umami-event="install-click">Install<\/a>/);
    expect(home).toMatch(/<a href="https:\/\/github\.com\/[^"]+" data-umami-event="github-click">GitHub<\/a>/);
    expect(home).toMatch(/href="https:\/\/roadmap\.example\.com\/p\/abc"[^>]*data-umami-event="roadmap-click"/);
    expect(home).not.toMatch(/data-umami-event="[^"]*"[^>]*data-umami-event=/);
  });

  it("lets the browser load the script and send numbers, and nothing else", () => {
    const headers = readFileSync(path.join(tracked, "_headers"), "utf8");
    expect(headers).toContain("script-src 'self' https://stats.example.com;");
    expect(headers).toContain("connect-src https://stats.example.com;");
    expect(readFileSync(path.join(dist, "_headers"), "utf8")).not.toContain("stats.example.com");
  });

  it("is off when not configured, and refuses half or odd settings", () => {
    expect(read("index.html")).not.toContain("data-website-id");
    expect(checkUmami("", "")).toBeNull();
    for (const [u, i] of [[scriptUrl, ""], ["", websiteId], ["http://stats.example.com/script.js", websiteId], ["https://user:pw@stats.example.com/s.js", websiteId], ["https://stats/s.js", websiteId], [scriptUrl, "not-an-id"]]) {
      expect(() => checkUmami(u, i), `${u} ${i}`).toThrow(/UMAMI_/);
    }
  });

  it("fails the pre-publish check when a page lacks the script or the policy blocks it", () => {
    const f = path.join(tracked, "about.html");
    const original = readFileSync(f, "utf8");
    writeFileSync(f, original.replace(/<script defer src="https:\/\/stats[^>]*><\/script>/, ""));
    const missing: string[] = checkSite(tracked, { siteUrl: "https://example.test", umami });
    writeFileSync(f, original.replace(`data-website-id="${websiteId}"`, 'data-website-id="00000000-0000-4000-8000-000000000000"'));
    const wrongId: string[] = checkSite(tracked, { siteUrl: "https://example.test", umami });
    writeFileSync(f, original);
    expect(missing).toEqual(["about.html: missing the Umami tracking script (visits to this page would not be counted)"]);
    expect(wrongId).toHaveLength(1);
    const h = path.join(tracked, "_headers");
    const headers = readFileSync(h, "utf8");
    writeFileSync(h, headers.replace(" https://stats.example.com", ""));
    const blocked: string[] = checkSite(tracked, { siteUrl: "https://example.test", umami });
    writeFileSync(h, headers);
    expect(blocked.join("\n")).toContain("_headers: the Content-Security-Policy does not allow https://stats.example.com");
  });
});
