import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";
import * as commandsModule from "../scripts/commands.mjs";
import { checkCommandPlaceholders, checkCommitsWithoutNewPlaceholders, checkCommands } from "../scripts/commands.mjs";

// BOS-4138: the publish gate end to end. These run the real checker over a BUILT site (never the source templates) and over
// the repo's README and install guides, with a stubbed network, so the same result is had on every machine and no real
// address is opened. The live check (every URL answers 200 now) runs in publish-site.sh, where the network is real.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// A fetch that answers from a map (anything not in it is a 404) and records what was asked. A `tags` map answers the
// GitHub releases feed an install command reads, so the "newest release" lookup resolves to a tag.
const feedOf = (tag: string) => ({ status: 200, ok: true, text: async () => `<link href="https://github.com/o/r/releases/tag/${tag}"/>` });
function network({ statuses = {}, tags = {}, throws = new Set<string>() }: { statuses?: Record<string, number>; tags?: Record<string, string>; throws?: Set<string> } = {}) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string) => {
    asked.push(url);
    if (throws.has(url)) throw new Error("offline");
    const bare = url.replace(/\?.*$/, "");
    if (bare in tags) return feedOf(tags[bare]);
    const status = statuses[url] ?? statuses[bare] ?? 404;
    return { status, ok: status === 200 };
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

let tmp: string;

// A tiny built site: one page with a copyable block, plus a README and a docs install guide. Each test builds the fixture
// it needs, so what fails is exactly what that test put in.
function fixture({ page, readme = "", doc = "" }: { page: string; readme?: string; doc?: string }): { dist: string; repo: string } {
  const base = mkdtempSync(path.join(tmp, "gate-"));
  const dist = path.join(base, "dist");
  const repo = path.join(base, "repo");
  mkdirSync(path.join(dist), { recursive: true });
  mkdirSync(path.join(repo, "docs"), { recursive: true });
  writeFileSync(path.join(dist, "index.html"), page);
  writeFileSync(path.join(repo, "README.md"), readme);
  writeFileSync(path.join(repo, "docs", "35-install-from-images.md"), doc);
  return { dist, repo };
}

// The built page markup the renderer makes around a copyable block: a labelled, focusable <pre><code> and a Copy button.
const pageWith = (label: string, code: string) =>
  `<!doctype html><html><body><div class="g-code"><p class="g-code-label">${label}</p><pre tabindex="0" role="region" aria-label="x"><code>${code}</code></pre><button type="button" data-copy aria-label="Copy">Copy</button></div></body></html>`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const RELEASE = "https://github.com/o/r/releases.atom";
const BASE = "https://github.com/o/r/releases/download";
// The website's pasted command, with any extra options for the script after the release it found.
const installWith = (options = "") =>
  `V=$(curl -fsSL ${RELEASE} | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3); if [ -n "$V" ] && S=$(curl -fsSL "${BASE}/$V/install-images.sh") && [ -n "$S" ]; then printf '%s\\n' "$S" | bash -s -- --version "$V"${options}; else echo "Nothing was installed."; false; fi`;
const INSTALL = installWith();

beforeAll(() => { tmp = mkdtempSync(path.join(tmpdir(), "commands-gate-")); });
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("the publish gate over a built site", () => {
  it("passes a built page whose command and download link both work", async () => {
    const { dist, repo } = fixture({
      page: pageWith("Run on the machine", esc(INSTALL)).replace("</body>", '<a href="https://example.test/a.tar.gz">the file</a></body>'),
    });
    const { fetchImpl } = network({ statuses: { [`${BASE}/v1.2.3/install-images.sh`]: 200, "https://example.test/a.tar.gz": 200 }, tags: { [RELEASE]: "v1.2.3" } });
    expect(await checkCommands({ dist, repoRoot: repo, fetchImpl })).toEqual([]);
  });

  it("refuses a built page whose install file is not on the release the command picks, naming page, command and URL", async () => {
    const { dist, repo } = fixture({ page: pageWith("Run on the machine", esc(INSTALL)) });
    const { fetchImpl } = network({ tags: { [RELEASE]: "v1.2.3" } }); // the release has no install-images.sh: 404
    const problems = await checkCommands({ dist, repoRoot: repo, fetchImpl });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("/");
    expect(problems[0]).toContain('"Run on the machine"');
    expect(problems[0]).toContain(`${BASE}/v1.2.3/install-images.sh`);
    expect(problems[0]).toContain("does not carry this file");
  });

  it("refuses a built page whose download link is dead", async () => {
    const { dist, repo } = fixture({ page: pageWith("Run it", "echo hi").replace("</body>", '<a href="https://example.test/gone.zip">the file</a></body>') });
    const { fetchImpl } = network();
    const problems = await checkCommands({ dist, repoRoot: repo, fetchImpl });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("https://example.test/gone.zip");
    expect(problems[0]).toContain("404");
  });

  it("refuses a placeholder the reader would fill in, in the README and in a docs install guide", async () => {
    const readme = "# Boss Man\n\n```sh\ncurl -fsSL https://x | bash -s -- --token YOUR_TOKEN\n```\n";
    const doc = "```sh\ngit clone <owner>/<repo> src\n```\n";
    const { dist, repo } = fixture({ page: pageWith("Run it", "echo hi"), readme, doc });
    const { fetchImpl } = network();
    const problems = await checkCommands({ dist, repoRoot: repo, fetchImpl });
    expect(problems.some((p) => p.startsWith("README.md") && p.includes("YOUR_TOKEN"))).toBe(true);
    expect(problems.some((p) => p.startsWith("docs/35-install-from-images.md") && p.includes("<owner>"))).toBe(true);
  });

  it("fails the 11 Dec site in both ways: the install-images.sh 404 and the literal <host-ip>, each named with page, command and URL", async () => {
    // The two shapes that broke the site: the newest release has no install-images.sh (the file was a 404), and the command
    // carries a literal <host-ip>. One page carries both, and the gate names both problems. There is no sanctioned <...>:
    // a worked example the guide wants to show goes in prose or as a value the command reads, never in the command.
    const oneCommand = installWith(" --host <host-ip>");
    const { dist, repo } = fixture({ page: pageWith("Run on the machine", esc(oneCommand)) });
    const { fetchImpl } = network({ tags: { [RELEASE]: "v1.2.3" } }); // the release lacks install-images.sh: 404
    const problems = await checkCommands({ dist, repoRoot: repo, fetchImpl });
    expect(problems).toHaveLength(2);
    expect(problems.some((p) => p.includes("<host-ip>"))).toBe(true);
    expect(problems.some((p) => p.includes(`${BASE}/v1.2.3/install-images.sh`) && p.includes("does not carry this file"))).toBe(true);
    for (const p of problems) expect(p).toContain('"Run on the machine"');
  });

  it("fails a <your pool> in a TrueNAS install command, as the 11 Dec report named", async () => {
    const { dist, repo } = fixture({ page: pageWith("Run on the machine", esc("mkdir -p <your pool>/boss-man && cd <your pool>/boss-man")) });
    const { fetchImpl } = network();
    const problems = await checkCommands({ dist, repoRoot: repo, fetchImpl });
    expect(problems.some((p) => p.includes("<your pool>"))).toBe(true);
  });

  it("says so when the newest release cannot be found, rather than passing a file it could not resolve", async () => {
    const { dist, repo } = fixture({ page: pageWith("Run on the machine", esc(INSTALL)) });
    const { fetchImpl } = network(); // the releases feed answers 404: no tag
    const problems = await checkCommands({ dist, repoRoot: repo, fetchImpl });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("no release to come from");
  });
});

describe("the publish gate over the real site, README and install docs", () => {
  // BOS-4138: the gate refuses every `<...>` except the RECORDED_PLACEHOLDERS it drops (the old pending ones on main:
  // `<host-ip>`, `<your user name>`, `<namespace>`, `<repo-…-url>`). Rewriting those is the install-guide tickets' work
  // (BOS-4137, BOS-4209 and the docs they touch), not the gate's, and the gate drops exactly those pending LINES so the site
  // stays publishable while they are fixed. Every other line, page and document is still checked, and the day a guide is
  // fixed its line leaves RECORDED_PLACEHOLDERS (the ratchet below fails while a stale line stays). docs/06 (this ticket's
  // page) is fixed, so it is not on the list and is checked here.
  const { RECORDED_PLACEHOLDERS, placeholderProblemsOnSite } = commandsModule;

  // The real site and repo, so a broken command added to a real guide fails here before it can reach a reviewer or a publish.
  // The network is stubbed from the real content: every address the built site names answers 200, and the release lookup
  // answers one tag, so this proves the rules over the real text without opening anything.
  it("finds no placeholder and no unresolved release file in the real README, install guides and built pages", async () => {
    const dist = path.join(tmp, "real-dist");
    build({ outDir: dist, siteUrl: "", portalUrl: "" });
    // Build a fetch that answers 200 for everything the checker asks, and a tag for the release list.
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/releases.atom")) return feedOf("v9.9.9");
      return { status: 200, ok: true };
    }) as unknown as typeof fetch;
    const problems = await checkCommands({ dist, repoRoot: root, fetchImpl });
    expect(problems, problems.join("\n")).toEqual([]);
    // Fail-case: the recorded list is exact, so a placeholder on a page it does not list is still refused.
    const { dist: fixtureDist, repo: fixtureRepo } = fixture({ page: pageWith("Run on the machine", esc("mkdir -p <your pool>/boss-man")) });
    const again = checkCommandPlaceholders({ dist: fixtureDist, repoRoot: fixtureRepo });
    expect(again.some((p) => p.includes("<your pool>"))).toBe(true);
  });

  it("the recorded pending lines are all still on the real site, and none is stale (the ratchet)", () => {
    // Every RECORDED_PLACEHOLDERS entry names one pending line on one page or doc. This proves, from the real built site and
    // the real docs, that each entry still matches a real block: so once BOS-4209 fixes a placeholder, the entry no longer
    // matches and this test fails, forcing its line to be deleted. The gate could otherwise keep re-allowing a fixed block.
    const dist = path.join(tmp, "ratchet-dist");
    build({ outDir: dist, siteUrl: "", portalUrl: "" });
    const real = placeholderProblemsOnSite({ dist, repoRoot: root });
    const linesOf = (block: string) => block.split("\n").map((l) => l.trim());
    for (const entry of RECORDED_PLACEHOLDERS) {
      const hit = real.some((p) => p.page === entry.page && p.placeholder === entry.placeholder && linesOf(p.block).includes(entry.line));
      expect(hit, `stale recorded placeholder: no block on ${entry.page} carries a ${entry.placeholder} on the line "${entry.line}" any more; delete its RECORDED_PLACEHOLDERS line`).toBe(true);
    }
  });

  it("a recorded page still refuses a new placeholder in the same block, or the 11 Dec command on another command", async () => {
    // The recorded entry is scoped to its exact pending line, not the page or the placeholder everywhere. So a block that
    // already carries the recorded ssh line and gains a NEW placeholder is refused; and the 11 Dec `--host <host-ip>` put in
    // some other command on the same page is refused too. Both are what would let a broken command publish unnoticed.
    const dist = path.join(tmp, "real-scope");
    build({ outDir: dist, siteUrl: "", portalUrl: "" });
    const page = path.join(dist, "guides", "install-on-linux.html");
    const original = readFileSync(page, "utf8");
    try {
      // The 11 Dec command as its own block on the exempt page: not the recorded ssh line, so it must be refused.
      const smuggled = `${original.replace("</body>", `<div class="g-code"><p class="g-code-label">Run on the machine</p><pre tabindex="0" role="region" aria-label="x"><code>${esc(installWith(" --host <host-ip>"))}</code></pre><button type="button" data-copy aria-label="Copy">Copy</button></div></body>`)}`;
      writeFileSync(page, smuggled);
      const problems = checkCommandPlaceholders({ dist, repoRoot: root });
      expect(problems, problems.join("\n")).toEqual(expect.arrayContaining([expect.stringMatching(/^\/guides\/install-on-linux.*<host-ip>/)]));
    } finally {
      writeFileSync(page, original);
    }
  });

  it("the offline placeholder check bites on real-shaped input (failure case)", async () => {
    // A built page carrying the shape the guides use, with one unsanctioned placeholder: the offline part must fail it, so
    // a command like the one that broke the shell can never reach a publish merely because the network was fine.
    const { dist, repo } = fixture({ page: pageWith("Run on the machine", esc(installWith(" --dir /data/<volume-id>"))) });
    const problems = checkCommandPlaceholders({ dist, repoRoot: repo });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("<volume-id>");
  });

  it("builds the base from the exact archive check-quick.sh exports, so a missing CHANGELOG.md cannot fail it silently (BOS-4138, Dougal round 2)", async () => {
    // check-quick.sh archives "apps/site docs README.md CHANGELOG.md packages/shared/src" at the merge base and builds it
    // (BOS-4438: the build imports the shared sentences from packages/shared/src/permission-words.mjs). The build reads
    // CHANGELOG.md from the repo root unconditionally, so without it the base build fails every time and the branch check
    // compares against nothing. This proves the exact archive set builds a branch check cleanly, and that leaving CHANGELOG.md
    // out really does break it (so the archive list is not dead weight and a silent base-build failure is caught).
    const unpack = (dir: string, withChangelog: boolean) => {
      mkdirSync(dir, { recursive: true });
      const paths = ["apps/site", "docs", "README.md", "packages/shared/src", ...(withChangelog ? ["CHANGELOG.md"] : [])];
      const tarFile = path.join(dir, ".archive.tar");
      // Stream the archive to a file (it can exceed execFileSync's buffer), then unpack it.
      execFileSync("sh", ["-c", `git archive HEAD "$@" > "$0"`, tarFile, ...paths], { cwd: root, stdio: ["ignore", "ignore", "ignore"] });
      execFileSync("tar", ["-xf", tarFile, "-C", dir], { stdio: ["ignore", "ignore", "ignore"] });
    };
    const changed = "M\tapps/site/src/guides/install-on-linux.md";
    const good = path.join(tmp, "archive-good");
    unpack(good, true);
    const goodProblems = await commandsModule.checkChangedCommands({ changed, repoRoot: good, topRoot: good });
    expect(goodProblems, goodProblems.join("\n")).not.toEqual(expect.arrayContaining([expect.stringMatching(/^the site build failed /)]));
    const bad = path.join(tmp, "archive-bad");
    unpack(bad, false);
    const badProblems = await commandsModule.checkChangedCommands({ changed, repoRoot: bad, topRoot: bad });
    expect(badProblems.some((p) => /^the site build failed /.test(p))).toBe(true);
    // And that base-build failure is surfaced by the branch check, not hidden.
    const reported = await checkCommitsWithoutNewPlaceholders({
      changed,
      reportFn: async (key) => ({ key, problems: key === "base" ? badProblems : await commandsModule.checkChangedCommands({ changed, repoRoot: good, topRoot: good }) }),
    });
    expect(reported.some((p) => /^the site build failed /.test(p))).toBe(true);
  }, 60000);
});
