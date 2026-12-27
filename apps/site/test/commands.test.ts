import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkChangedCommands,
  checkCommitsWithoutNewPlaceholders,
  checkPage,
  codeBlocksFromHtml,
  codeBlocksFromMarkdown,
  curlTarget,
  downloadLinksFromHtml,
  downloadLinksFromMarkdown,
  downloadTarget,
  fetchedUrls,
  gateRoot,
  githubLatestTag,
  placeholderIn,
  placeholdersIn,
  releaseLookupIn,
  urlProblem,
} from "../scripts/commands.mjs";

// BOS-4138: a copyable command or download link on the site must work exactly as pasted. These are direct tests of the
// checker with a stubbed network, so they are the same on every machine (no real address is opened). The end-to-end run
// over the real built site is commands-gate.test.ts.

// A fetch that answers from a map of url -> status (anything not in it is a 404), and records every address asked for.
function network(statuses: Record<string, number>, { throws = new Set<string>() } = {}) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string) => {
    asked.push(url);
    if (throws.has(url)) throw new Error("offline");
    return { status: statuses[url] ?? 404, ok: (statuses[url] ?? 404) === 200 };
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

const RELEASE = "https://api.github.com/repos/o/r/releases";
const BASE = "https://github.com/o/r/releases/download";

// One block that uses the guide's own "newest release" pattern, and one that uses it with the $(...) inline.
const BY_VAR = `V=$(curl -fsS ${RELEASE} | grep -m1 '"tag_name"' | cut -d '"' -f 4) && echo $V
curl -fsSLO ${BASE}/$V/images.env`;
const INLINE = `curl -fsSL "${BASE}/$(curl -fsS ${RELEASE} | grep -m1 '"tag_name"' | cut -d '"' -f 4)/install-images.sh" | bash`;
// The same lookup read from the releases feed, as the guides do since BOS-4825.
const FEED = "https://github.com/o/r/releases.atom";
const FROM_FEED = "grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3";
const BY_FEED = `V=$(curl -fsSL ${FEED} | ${FROM_FEED}) && echo $V
curl -fsSLO ${BASE}/$V/images.env`;

describe("placeholders in a copyable command", () => {
  it("names a <...>, YOUR_... or {{...}} the reader would have to fill in", () => {
    expect(placeholderIn("git clone <owner>/<repo> $B/src")).toBe("<owner>");
    // The literal shapes the owner pasted on 11 Dec (BOS-4138): a command must work exactly as pasted, and `<host-ip>` is
    // redirection in the shell while `<your pool>` is a syntax error, so both fail the gate (no sanctioned `<...>` at all).
    expect(placeholderIn("curl -fsSL https://x | bash -s -- --host <host-ip>")).toBe("<host-ip>");
    expect(placeholderIn("mkdir -p <your pool>/boss-man && cd <your pool>/boss-man")).toBe("<your pool>");
    expect(placeholderIn("BOSSMAN_REGISTRY=docker.io/<namespace>")).toBe("<namespace>");
    expect(placeholderIn("docker login -u YOUR_USER")).toBe("YOUR_USER");
    expect(placeholderIn("BOSSMAN_REGISTRY=docker.io/{{namespace}}")).toBe("{{namespace}}");
    expect(placeholderIn('echo "$(curl -fsS https://x')).toBe("$(");
  });

  it("passes the worked example a guide may show when the command reads it from a variable, not a <...>", () => {
    // The 11 Dec shape fixed the way the guides do it now (see docs/06): the address is set as a value and named as `$NAS_IP`.
    expect(placeholderIn(`NAS_IP=192.168.1.50   # put this NAS's LAN address here\nsetenv BOSSMAN_PORTAL_BIND "$NAS_IP"`)).toBe("");
    expect(placeholderIn("git clone https://github.com/Leonfinn/Boss_Man $B/src")).toBe("");
  });

  it("passes a command that runs as typed: a Go template, a $(...) lookup, a plain variable", () => {
    expect(placeholderIn("docker ps --format '{{.Names}}  {{.Status}}'")).toBe("");
    expect(placeholderIn(`docker inspect -f '{{.Id}} {{index .Config.Labels "com.bossman.install"}}'`)).toBe("");
    expect(placeholderIn(`cut -d '"' -f 4`)).toBe("");
    expect(placeholderIn("V=$(curl -fsS https://x) && echo $V")).toBe("");
    expect(placeholderIn("curl -fsS https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env")).toBe("");
  });

  it("names EVERY placeholder in a command, not just the first (so a recorded one cannot mask a new one)", () => {
    // The gate must report each placeholder: a block that already carries a recorded pending one (BOS-4209) and gains a
    // NEW one later in the same block has to fail for the new one, or the recorded entry would hide it.
    expect(placeholdersIn("ssh <your user name>@<host-ip> && echo <new-placeholder>")).toEqual(["<your user name>", "<host-ip>", "<new-placeholder>"]);
    expect(placeholdersIn("BOSSMAN_BIND=<host-ip>\nX=YOUR_TOKEN")).toEqual(["<host-ip>", "YOUR_TOKEN"]);
    expect(placeholdersIn("echo hi")).toEqual([]);
  });
});

describe("reading copyable blocks and download links", () => {
  it("finds every block with a Copy button in a built page, decoding the text and label", () => {
    const html = `<div class="g-code"><p class="g-code-label">Run on the machine, with &lt;host-ip&gt;</p><pre tabindex="0" role="region" aria-label="x"><code>echo "&lt;x&gt;" &amp;&amp; a=*b*</code></pre><button type="button" class="copy" data-copy aria-label="Copy: x">Copy</button></div>
<div class="g-code"><pre tabindex="0" role="region" aria-label="y"><code>hostname -I</code></pre><button type="button" class="copy" data-copy aria-label="Copy: y">Copy</button></div>`;
    const blocks = codeBlocksFromHtml(html);
    expect(blocks).toEqual([
      { label: "Run on the machine, with <host-ip>", text: 'echo "<x>" && a=*b*' },
      { label: "", text: "hostname -I" },
    ]);
  });

  it("reads Markdown fences with their info line as the label", () => {
    expect(codeBlocksFromMarkdown("Before\n\n```sh Run here\ncurl -fsSL https://x\n```\nAfter\n")).toEqual([{ label: "sh Run here", text: "curl -fsSL https://x" }]);
  });

  it("takes a download link (a file address) but not a page link", () => {
    const html = '<a href="https://example.test/x.tar.gz">the file</a> <a href="https://example.test/guides">a page</a> <a href="/local.md">local</a>';
    expect(downloadLinksFromHtml(html)).toEqual([{ url: "https://example.test/x.tar.gz", text: "the file" }]);
    expect(downloadLinksFromMarkdown("[the file](https://example.test/a.zip) [page](https://example.test/p)")).toEqual([{ url: "https://example.test/a.zip", text: "the file" }]);
  });

  it("does not take a GitHub web page as a download (BOS-4138, Dougal round 2)", () => {
    // `/blob/...md` and `/releases/tag/v0.1.0-beta.5` are pages, not files: `.5` is a version suffix, not an extension.
    expect(downloadLinksFromMarkdown("[a doc](https://github.com/o/r/blob/main/docs/06-install-truenas.md#step-2) [release](https://github.com/o/r/releases/tag/v0.1.0-beta.5)")).toEqual([]);
    // A real release file and a double extension are still taken.
    expect(downloadLinksFromMarkdown("[file](https://github.com/o/r/releases/download/v1.2.3/images.env)")).toEqual([{ url: "https://github.com/o/r/releases/download/v1.2.3/images.env", text: "file" }]);
    expect(downloadLinksFromMarkdown("[tarball](https://example.test/app-1.2.3.tar.gz)")).toEqual([{ url: "https://example.test/app-1.2.3.tar.gz", text: "tarball" }]);
  });
});

describe("reading the address a curl call fetches", () => {
  it("keeps the address when -O (no file name) is followed by more of the line", () => {
    // The bug Rod and Dougal found: `-O` takes no argument, so `curl -fsSLO <url> && ...` must still name the address.
    expect(curlTarget("curl -fsSLO https://example.test/a.sh && bash a.sh")).toBe("https://example.test/a.sh");
    expect(curlTarget("curl -fsSLO https://example.test/a.sh | bash")).toBe("https://example.test/a.sh");
    expect(curlTarget("curl -fsSLO https://example.test/a.sh")).toBe("https://example.test/a.sh");
  });

  it("steps over the file name a -o or --output option takes, never the address", () => {
    expect(curlTarget("curl -fsSL -o file https://example.test/a.sh")).toBe("https://example.test/a.sh");
    expect(curlTarget("curl --output out.sh https://example.test/a.sh")).toBe("https://example.test/a.sh");
    expect(curlTarget("curl --output=out.sh https://example.test/a.sh")).toBe("https://example.test/a.sh");
  });

  it("steps over a value-taking flag (-H, --max-time) and keeps the address", () => {
    expect(curlTarget("curl -fsSL -H 'accept: text/plain' --max-time 20 https://example.test/a.sh")).toBe("https://example.test/a.sh");
  });

  it("keeps a $(...) lookup inside the address together", () => {
    // A `$(...)` holds its own words and even a `$(` of its own (the inline list lookup): it is one word, the address.
    expect(curlTarget('curl -fsSL "https://example.test/$(curl -fsS https://api.example.test/x)/i.sh" | bash')).toBe("https://example.test/$(curl -fsS https://api.example.test/x)/i.sh");
    expect(curlTarget(INLINE.split("\n")[0])).toBe(INLINE.split("\n")[0].replace(/^curl -fsSL "/, "").replace(/" \| bash$/, ""));
    expect(curlTarget("curl -sS http://127.0.0.1:3100/api/health")).toBe("http://127.0.0.1:3100/api/health");
  });
});

describe("reading the address a copyable line fetches (curl, PowerShell, wget)", () => {
  it("reads a PowerShell irm/iwr/Invoke-RestMethod command, which curlTarget alone skipped", () => {
    expect(downloadTarget("irm https://claude.ai/install.ps1 | iex")).toBe("https://claude.ai/install.ps1");
    expect(downloadTarget("iwr https://example.test/a.ps1 | iex")).toBe("https://example.test/a.ps1");
    expect(downloadTarget("Invoke-RestMethod https://example.test/a.ps1")).toBe("https://example.test/a.ps1");
    expect(downloadTarget("Invoke-WebRequest -Uri https://example.test/a.ps1")).toBe("https://example.test/a.ps1");
  });

  it("reads a wget command, stepping over its flags and the -O file name", () => {
    expect(downloadTarget("wget https://example.test/a.sh")).toBe("https://example.test/a.sh");
    expect(downloadTarget("wget -q -O file https://example.test/a.sh")).toBe("https://example.test/a.sh");
    expect(downloadTarget("wget --output-document=file https://example.test/a.sh")).toBe("https://example.test/a.sh");
  });

  it("still prefers curl when the line has one", () => {
    expect(downloadTarget("curl -fsSL https://example.test/a.sh | bash")).toBe("https://example.test/a.sh");
  });
});

describe("resolving the newest release tag", () => {
  it("uses the first release the API answers, skipping a draft", async () => {
    const fetchImpl = (async () => ({ ok: true, status: 200, json: async () => [{ tag_name: "v0", draft: true }, { tag_name: "v1.2.3" }, { tag_name: "v1.2.2" }] })) as unknown as typeof fetch;
    expect(await githubLatestTag(RELEASE, { fetchImpl })).toBe("v1.2.3");
  });

  it("sends GITHUB_TOKEN when it is set, and no Authorization header when it is not (BOS-4138, Dougal round 2)", async () => {
    // The GitHub Actions republish job shares a runner IP; an unauthenticated list hits the 60-req/hr limit and 403s a publish.
    const headersSeen: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: string, init?: { headers?: Record<string, unknown> }) => {
      headersSeen.push(init?.headers ?? {});
      return { ok: true, status: 200, json: async () => [{ tag_name: "v1.2.3" }] };
    }) as unknown as typeof fetch;
    const had = process.env.GITHUB_TOKEN;
    try {
      process.env.GITHUB_TOKEN = "test-token";
      expect(await githubLatestTag(RELEASE, { fetchImpl })).toBe("v1.2.3");
      expect(headersSeen[0].authorization).toBe("Bearer test-token");
      delete process.env.GITHUB_TOKEN;
      await githubLatestTag(RELEASE, { fetchImpl });
      expect(headersSeen[1]).not.toHaveProperty("authorization");
    } finally {
      if (had === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = had;
    }
  });

  it("finds the release list a command names", () => {
    expect(releaseLookupIn(BY_VAR)).toBe(RELEASE);
    expect(releaseLookupIn(BY_FEED)).toBe(FEED);
    expect(releaseLookupIn("curl -fsSL https://x")).toBe("");
  });

  it("reads the newest tag from the releases feed, and never sends the token there (BOS-4825)", async () => {
    const entry = (tag: string) => `<entry><link rel="alternate" type="text/html" href="https://github.com/o/r/releases/tag/${tag}"/></entry>`;
    const inits: unknown[] = [];
    const fetchImpl = (async (_url: string, init?: { headers?: unknown }) => {
      inits.push(init?.headers);
      return { ok: true, status: 200, text: async () => `<feed>${entry("v1.2.3-beta.2")}${entry("v1.2.2")}</feed>` };
    }) as unknown as typeof fetch;
    const had = process.env.GITHUB_TOKEN;
    try {
      process.env.GITHUB_TOKEN = "test-token";
      expect(await githubLatestTag(FEED, { fetchImpl })).toBe("v1.2.3-beta.2");
      expect(inits).toEqual([undefined]);
    } finally {
      if (had === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = had;
    }
    const refused = (async () => ({ ok: false, status: 429, text: async () => "" })) as unknown as typeof fetch;
    expect(await githubLatestTag(FEED, { fetchImpl: refused })).toBe("");
  });

  it("fills the feed's tag into the guide's one-command and by-hand lines (BOS-4825)", async () => {
    const latestTag = async () => "v1.2.3";
    expect(await fetchedUrls(BY_FEED, { latestTag })).toEqual([{ url: `${BASE}/v1.2.3/images.env`, tag: "v1.2.3", file: "images.env" }]);
    const inline = `curl -fsSL "${BASE}/$(curl -fsSL "${FEED}" | ${FROM_FEED})/install-images.sh" | bash`;
    expect(await fetchedUrls(inline, { latestTag })).toEqual([{ url: `${BASE}/v1.2.3/install-images.sh`, tag: "v1.2.3", file: "install-images.sh" }]);
    // The pasted shape: the lookup is one curl and the buffered script download a second on the same line (BOS-4828).
    const pasted = `V=$(curl -fsSL ${FEED} | ${FROM_FEED}); if [ -n "$V" ] && S=$(curl -fsSL "${BASE}/$V/install-images.sh") && [ -n "$S" ]; then printf '%s\\n' "$S" | bash -s -- --version "$V"; else echo "Nothing was installed."; false; fi`;
    expect(await fetchedUrls(pasted, { latestTag })).toEqual([{ url: `${BASE}/v1.2.3/install-images.sh`, tag: "v1.2.3", file: "install-images.sh" }]);
    expect(await fetchedUrls(pasted, { latestTag: async () => "" })).toMatchObject([{ file: "install-images.sh", unresolved: true }]);
  });

  it("fills the tag into a $V built on an earlier line, and into a $(...) inline in the address", async () => {
    const latestTag = async () => "v1.2.3";
    expect(await fetchedUrls(BY_VAR, { latestTag })).toContainEqual({ url: `${BASE}/v1.2.3/images.env`, tag: "v1.2.3", file: "images.env" });
    expect(await fetchedUrls(INLINE, { latestTag })).toContainEqual({ url: `${BASE}/v1.2.3/install-images.sh`, tag: "v1.2.3", file: "install-images.sh" });
  });

  it("marks a newest-release file unresolved when the list names no release, instead of guessing a tag", async () => {
    const got = await fetchedUrls(BY_VAR, { latestTag: async () => "" });
    expect(got.find((u) => u.file === "images.env")).toMatchObject({ unresolved: true });
  });

  it("does not treat the API lookup's own address as the file to check", async () => {
    expect(await fetchedUrls(INLINE, { latestTag: async () => "v1.2.3" })).toContainEqual({ url: `${BASE}/v1.2.3/install-images.sh`, tag: "v1.2.3", file: "install-images.sh" });
  });
});

describe("a page passes only when every command and link works", () => {
  it("passes a good command and download link", async () => {
    const { fetchImpl } = network({ [`${BASE}/v1.2.3/images.env`]: 200, "https://example.test/a.tar.gz": 200 });
    const problems = await checkPage("/guides/install", {
      blocks: [{ label: "Run it", text: BY_VAR }],
      links: [{ url: "https://example.test/a.tar.gz", text: "the file" }],
      fetchImpl,
      latestTag: async () => "v1.2.3",
    });
    expect(problems).toEqual([]);
  });

  it("fails a placeholder the reader must fill in, naming the page, the command and the placeholder", async () => {
    const { fetchImpl } = network({});
    const [problem] = await checkPage("/guides/install-on-linux", {
      blocks: [{ label: "Run on the machine", text: "git clone <owner>/<repo> $B/src" }],
      fetchImpl,
      latestTag: async () => "",
    });
    expect(problem).toContain("/guides/install-on-linux");
    expect(problem).toContain('"Run on the machine"');
    expect(problem).toContain("<owner>");
  });

  it("fails the literal 11 Dec one-command shape, naming page, command and the <host-ip> placeholder", async () => {
    const { fetchImpl } = network({ [`${BASE}/v1.2.3/install-images.sh`]: 200 });
    const block = INLINE.replace("/install-images.sh\"", "/install-images.sh\" | bash -s -- --host <host-ip>");
    const [problem] = await checkPage("/guides/install-on-linux", { blocks: [{ label: "Run on the machine", text: block }], fetchImpl, latestTag: async () => "v1.2.3" });
    expect(problem).toContain("/guides/install-on-linux");
    expect(problem).toContain('"Run on the machine"');
    expect(problem).toContain("<host-ip>");
  });

  it("reports every placeholder in one block, so a new one after a recorded one is not masked", async () => {
    const { fetchImpl } = network({});
    const problems = await checkPage("/guides/install", {
      blocks: [{ label: "Run it", text: "ssh <your user name>@<host-ip> && export TOKEN=YOUR_TOKEN" }],
      fetchImpl,
      latestTag: async () => "",
    });
    expect(problems).toHaveLength(3);
    expect(problems.some((p) => p.includes("<your user name>"))).toBe(true);
    expect(problems.some((p) => p.includes("<host-ip>"))).toBe(true);
    expect(problems.some((p) => p.includes("YOUR_TOKEN"))).toBe(true);
  });

  it("checks a download in a later block that uses the tag variable an earlier block set", async () => {
    // The guide's own shape: block 1 sets V from the release lookup, block 2 downloads that release's signature file. The
    // tag has to carry across the blocks, or a missing .sigstore.json would publish.
    const download = "curl -fsSLO https://github.com/o/r/releases/download/$V/images.env.sigstore.json";
    const { fetchImpl, asked } = network({ [`${BASE}/v1.2.3/images.env`]: 200 });
    const problems = await checkPage("/guides/get-the-files", {
      blocks: [{ label: "Run it", text: BY_VAR }, { label: "Optional: the signature", text: download }],
      fetchImpl,
      latestTag: async () => "v1.2.3",
    });
    expect(asked).toContain(`${BASE}/v1.2.3/images.env.sigstore.json`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"Optional: the signature"');
    expect(problems[0]).toContain(`${BASE}/v1.2.3/images.env.sigstore.json`);
    expect(problems[0]).toContain("does not carry this file");
  });

  it("fails a 404 download link, naming the page and the address", async () => {
    const { fetchImpl } = network({});
    const [problem] = await checkPage("/", { blocks: [], links: [{ url: "https://example.test/gone.zip", text: "the file" }], fetchImpl });
    expect(problem).toContain("/");
    expect(problem).toContain("https://example.test/gone.zip");
    expect(problem).toContain("404");
  });

  it("fails a dead PowerShell irm download (the Windows install command), which was skipped (BOS-4138, Dougal round 2)", async () => {
    // On the real site `irm https://claude.ai/install.ps1 | iex` is a copyable command; a 404 there must refuse the publish.
    const { fetchImpl, asked } = network({});
    const [problem] = await checkPage("/guides/connect-a-claude-account", {
      blocks: [{ label: "Run in PowerShell", text: "irm https://claude.ai/install.ps1 | iex" }],
      fetchImpl,
      latestTag: async () => "",
    });
    expect(asked).toContain("https://claude.ai/install.ps1");
    expect(problem).toContain("/guides/connect-a-claude-account");
    expect(problem).toContain("https://claude.ai/install.ps1");
    expect(problem).toContain("404");
  });

  it("fetches one address once even when a link carries a different #fragment (BOS-4138, Dougal round 2)", async () => {
    const { fetchImpl, asked } = network({ "https://example.test/a.tar.gz": 200 });
    const urlResults = new Map();
    await checkPage("/a", { links: [{ url: "https://example.test/a.tar.gz#one", text: "" }], fetchImpl, urlResults });
    await checkPage("/b", { links: [{ url: "https://example.test/a.tar.gz#two", text: "" }], fetchImpl, urlResults });
    expect(asked).toEqual(["https://example.test/a.tar.gz"]);
  });

  it("fails with the release named when the release the command picks has no such file", async () => {
    const { fetchImpl } = network({}); // every file a 404
    const [problem] = await checkPage("/guides/install", { blocks: [{ label: "Run it", text: BY_VAR }], fetchImpl, latestTag: async () => "v1.2.3" });
    expect(problem).toContain("/guides/install");
    expect(problem).toContain(`${BASE}/v1.2.3/images.env`);
    expect(problem).toContain("v1.2.3");
    expect(problem).toContain("does not carry this file");
  });

  it("says so when there is no newest release to pick from, rather than passing", async () => {
    const { fetchImpl } = network({});
    const [problem] = await checkPage("/guides/install", { blocks: [{ text: INLINE }], fetchImpl, latestTag: async () => "" });
    expect(problem).toContain("no release to come from");
  });

  it("reports an address that cannot be reached", async () => {
    const url = "https://example.test/x.tar.gz";
    const { fetchImpl } = network({}, { throws: new Set([url]) });
    expect(await urlProblem(url, { fetchImpl })).toContain("could not be reached");
  });

  it("fetches each address once across pages", async () => {
    const { fetchImpl, asked } = network({ "https://example.test/a.tar.gz": 200 });
    const urlResults = new Map();
    await checkPage("/a", { links: [{ url: "https://example.test/a.tar.gz", text: "" }], fetchImpl, urlResults });
    await checkPage("/b", { links: [{ url: "https://example.test/a.tar.gz", text: "" }], fetchImpl, urlResults });
    expect(asked.filter((u) => u === "https://example.test/a.tar.gz")).toHaveLength(1);
  });
});

describe("the changed-files gate check-quick runs", () => {
  // check-quick hands the branch's `git diff --name-status` lines; only the changed files are built and read. Built into a
  // temp folder and kept, so this tests the checker itself (check-quick passes no dist and cleans it up).
  const here = fileURLToPath(import.meta.url);
  const root = path.resolve(path.dirname(here), "../../..");
  const dist = path.join(path.dirname(here), "..", "test-dist");
  const check = checkChangedCommands;
  const made: string[] = [];
  const tempRepo = (prefix: string) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); made.push(dir); return dir; };
  afterAll(() => { rmSync(dist, { recursive: true, force: true }); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
  it("checks a changed install doc (not the site) and names a NEW placeholder, while the recorded ones pass", async () => {
    // docs/35's placeholders are all RECORDED (BOS-4209 fixes them), so a branch that only touches the doc passes the
    // changed-files check: that is the point of the recorded list, or no docs-only branch could ever go to review.
    // A NEW placeholder in a changed doc is still refused, naming the doc and the placeholder.
    const repo = tempRepo("changed-doc-");
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs", "35-install-from-images.md"), "```sh Run it\ncurl -fsS http://<my-server>:3100/api/ready\n```\n");
    const problems = await check({ changed: "M\tdocs/35-install-from-images.md", dist, repoRoot: repo });
    expect(problems, problems.join("\n")).toEqual(
      expect.arrayContaining([expect.stringMatching(/^docs\/35-install-from-images\.md.*<my-server>/)]),
    );
  }, 30000);

  it("checks a changed doc offline: a real https curl URL in it makes no network call at all", async () => {
    // The branch check runs inside check-quick.sh, which may have no network and must not hit GitHub's rate limit. A changed
    // doc with a live-looking address must be read for placeholders only, never fetched: a spy on global fetch must see zero
    // calls. (Live URL checks are publish-site.sh's work, not this one's.)
    const repo = tempRepo("changed-offline-");
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs", "35-install-from-images.md"), `\`\`\`sh Run it\ncurl -fsSL "https://github.com/o/r/releases/download/v1.2.3/install-images.sh" | bash\n\`\`\`\n`);
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("the branch check must not open the network"); }) as unknown as typeof fetch;
    try {
      const problems = await check({ changed: "M\tdocs/35-install-from-images.md", dist, repoRoot: repo });
      expect(problems).toEqual([]);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 30000);

  it("reads the built pages a changed shared guide block feeds, and not the other pages", async () => {
    // A shared block is a .md, so no related test picks it; this is what check-quick runs for such a change. A new
    // placeholder put in the block must be reported on a page the block is included in, which proves those pages were built
    // and read (the block feeds the three host install pages, not, say, the FAQ).
    const topRoot = tempRepo("changed-block-");
    cpSync(path.join(root, "apps", "site"), path.join(topRoot, "apps", "site"), { recursive: true });
    // The build reads a little from the repo root and docs/ too (CHANGELOG.md, docs/promo/facts.json), so copy those as well.
    cpSync(path.join(root, "docs"), path.join(topRoot, "docs"), { recursive: true });
    cpSync(path.join(root, "CHANGELOG.md"), path.join(topRoot, "CHANGELOG.md"));
    const block = path.join(topRoot, "apps", "site", "src", "guides", "_shared", "install", "get-the-files.md");
    writeFileSync(block, readFileSync(block, "utf8") + "\n```sh Run in the boss-man folder\ncurl -fsS http://<my-server>:3100/api/ready\n```\n");
    const problems = await check({ changed: "M\tapps/site/src/guides/_shared/install/get-the-files.md", dist, topRoot });
    expect(problems, problems.join("\n")).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\/guides\/install-on-linux.*<my-server>/)]),
    );
  }, 30000);

  it("says nothing when no tracked command file changed", async () => {
    expect(await check({ changed: "M\tscripts/check-quick.sh", dist })).toEqual([]);
  });

  it("reads the NEW path of a renamed install doc, not the old one git diff --name-status names first", async () => {
    // git prints a rename as "R100\told\tnew". Only the new path exists now, so the new path is what must be checked (the old
    // path would read as a missing file and hide a placeholder added by the rename).
    const repo = tempRepo("changed-rename-");
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs", "36-install-from-images.md"), "```sh Run it\ncurl -fsS http://<my-server>:3100/api/ready\n```\n");
    const problems = await check({ changed: "R100\tdocs/35-install-from-images.md\tdocs/36-install-from-images.md", dist, repoRoot: repo });
    expect(problems, problems.join("\n")).toEqual(
      expect.arrayContaining([expect.stringMatching(/^docs\/36-install-from-images\.md.*<my-server>/)]),
    );
  }, 30000);
});

describe("check-quick's branch check: a placeholder the branch ADDED, never one main already had", () => {
  // The problem string checkChangedCommands makes for a placeholder: "<page>: <command> has a placeholder \"<x>\" in it: ...".
  const at = (page: string, placeholder: string) => `${page}: a copyable command has a placeholder "${placeholder}" in it: a command must work exactly as pasted, so anything the reader fills in goes in a separate, labelled step`;
  const run = (baseProblems: string[], nowProblems: string[]) =>
    checkCommitsWithoutNewPlaceholders({ changed: "M\tapps/site/src/guides/x.md", reportFn: async (key) => ({ key, problems: key === "base" ? baseProblems : nowProblems }) });

  it("passes a page whose only placeholder main already had (BOS-4137/4209 still fix those)", async () => {
    expect(await run([at("/guides/x", "<host-ip>")], [at("/guides/x", "<host-ip>")])).toEqual([]);
  });

  it("fails a placeholder the branch adds to a page that was clear on main", async () => {
    expect(await run([], [at("/guides/x", "<your pool>")])).toHaveLength(1);
  });

  it("always fails a dead address, even on a page that already faulted on main", async () => {
    const dead = '/guides/x: the download link "the file" points at "https://example.test/gone.zip", which HTTP 404';
    expect(await run([at("/guides/x", "<host-ip>")], [at("/guides/x", "<host-ip>"), dead])).toEqual([dead]);
  });

  it("reads the branch's pages for `now` and GATE_BASE for `base`, and nothing for `base` when GATE_BASE is empty", () => {
    // An empty GATE_BASE (check-quick could not export the merge base) must not be read as cwd: that would make base equal
    // now and silently drop every new placeholder. It returns null, so the caller reports nothing for base (fail safe).
    expect(gateRoot("base", "/tmp/gate-base", "/now")).toBe("/tmp/gate-base");
    expect(gateRoot("now", "/tmp/gate-base", "/now")).toBe("/now");
    expect(gateRoot("base", "", "/now")).toBeNull();
  });

  it("reports a failed base build instead of dropping it and hiding a new placeholder (BOS-4138, Dougal round 2)", async () => {
    // A base build that failed (e.g. GATE_BASE missing CHANGELOG.md) returns a build-failure problem, never a placeholder: it
    // must be surfaced, not filtered out with the placeholder comparison, or the check compares against nothing.
    const buildFail = "the site build failed while checking command placeholders: ENOENT: no such file or directory, open 'CHANGELOG.md'";
    const problems = await run([buildFail], [at("/guides/x", "<new-one>")]);
    expect(problems).toContain(buildFail);
    expect(problems).toContain(at("/guides/x", "<new-one>"));
  });
});
