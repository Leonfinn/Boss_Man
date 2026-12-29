import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build, installTestText } from "../scripts/build.mjs";

// BOS-1488: the install guide shows when the install last passed and how long it took, from the newest release's
// install-result.json. A failed or missing result must never read as a pass, and "about 20 minutes" is gone.
const tmp = mkdtempSync(path.join(tmpdir(), "install-line-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const result = (name: string, body: unknown) => {
  const f = path.join(tmp, name);
  writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
  return f;
};
const WHERE = "measured on two fresh cloud machines at GitHub";
const SLOWER = "On a small machine such as a Raspberry Pi, or on a slower internet connection, allow several times longer.";

describe("installTestText", () => {
  it("a pass says the date, the version and the minutes, where they were measured, and that a slower machine takes longer", () => {
    const t = installTestText(result("pass.json", { version: "0.1.0-beta.1", date: "2026-11-23", result: "pass", minutes: 6.4 }));
    expect(t).toContain("Last tested on 23 November 2026 with 0.1.0-beta.1: the install took about 6 minutes,");
    expect(t).toContain(WHERE);
    expect(t).toContain(SLOWER);
  });

  it.each([0.4, 1, 1.2])("%s minutes reads as about 1 minute", (minutes) => {
    expect(installTestText(result("one.json", { version: "0.1.0", date: "2026-11-23", result: "pass", minutes }))).toContain("took about 1 minute,");
  });

  it("a failure says it failed and gives no minutes", () => {
    const t = installTestText(result("fail.json", { version: "0.1.0", date: "2026-11-24", result: "fail", minutes: 5 }));
    expect(t).toContain("failed on 24 November 2026");
    expect(t).not.toContain("Last tested");
    expect(t).not.toContain("minute");
  });

  it.each([
    ["no file", undefined],
    ["a missing file", path.join(tmp, "nope.json")],
    ["broken JSON", result("broken.json", "{not json")],
    ["a skipped result", result("skip.json", { version: "0.1.0", date: "2026-11-23", result: "skipped", minutes: 3 })],
    ["a pass with no minutes", result("nomin.json", { version: "0.1.0", date: "2026-11-23", result: "pass" })],
    ["a bad date", result("baddate.json", { version: "0.1.0", date: "yesterday", result: "pass", minutes: 3 })],
    ["a version with markup", result("badver.json", { version: "<b>x</b>", date: "2026-11-23", result: "pass", minutes: 3 })],
  ])("%s says not yet tested", (_name, file) => {
    const t = installTestText(file as string | undefined);
    expect(t).toContain("Not yet tested on a fresh machine");
    expect(t).not.toContain("minute");
  });
});

describe("the built install guide", () => {
  // BOS-3067: the measured line shows on the chooser and on the Linux page, the one a person has installed on.
  const guide = (file?: string, page = "install-boss-man") => {
    const out = path.join(tmp, `dist-${file ? "with" : "without"}-${page}`);
    build({ outDir: out, siteUrl: "", portalUrl: "", installResultFile: file });
    return readFileSync(path.join(out, `guides/${page}.html`), "utf8");
  };

  // BOS-4990: "about 1 minute on a clean machine" was far off on a Raspberry Pi, so the time never shows without where it came from.
  it.each(["install-boss-man", "install-on-linux"])("%s shows the time once, with where it was measured and that slower machines take longer", (page) => {
    const html = guide(result("g.json", { version: "0.1.0-beta.1", date: "2026-11-23", result: "pass", minutes: 7 }), page);
    expect(html.split("7 minutes")).toHaveLength(2);
    expect(html).toContain("Last tested on 23 November 2026 with 0.1.0-beta.1: the install took about 7 minutes,");
    expect(html).toContain(WHERE);
    expect(html).toContain(SLOWER);
    expect(html).not.toContain("on a clean machine");
    expect(html).not.toContain("About 20 minutes");
    expect(html).not.toContain("{{install");
  });

  it("without a result it says so, and drops the old notice and the guess", () => {
    const html = guide();
    expect(html).toContain("Not yet tested on a fresh machine");
    expect(html).not.toContain("About 20 minutes");
    expect(html).not.toContain("was not re-run on a fresh machine");
    expect(html).not.toContain("{{install");
  });
});

// BOS-4990: Cloudflare swaps text shaped like an email address for "[email protected]" unless it sits between these two
// comments. This stands in for Cloudflare: whatever is left once the marked parts are gone is what it would rewrite.
describe("example addresses on the built pages", () => {
  const out = path.join(tmp, "dist-addresses");
  const ADDRESS = /[\w.+-]+@[\w-]+(\.[\w-]+)+/;

  it("keeps every address out of Cloudflare's email hiding, and as written", () => {
    build({ outDir: out, siteUrl: "", portalUrl: "" });
    const pages = (readdirSync(out, { recursive: true }) as string[]).filter((f) => f.endsWith(".html"));
    expect(pages.length).toBeGreaterThan(20);
    const read = (f: string) => readFileSync(path.join(out, f), "utf8");
    const hidden = pages.filter((f) => ADDRESS.test(read(f).replace(/<head>[\s\S]*?<\/head>/, "").replace(/<!--email_off-->[\s\S]*?<!--\/email_off-->/g, "")));
    expect(hidden).toEqual([]);
    expect(read("guides/install-on-linux.html")).toContain("<code>ssh alex@192.168.1.20</code>");
    // The markers stay outside every command, so what a reader copies is unchanged.
    for (const f of pages) expect(read(f).match(/<!--\/?email_off-->/g), f).toEqual(["<!--email_off-->", "<!--/email_off-->"]);
  });
});
