import { describe, expect, it } from "vitest";
import {
  checkPage,
  codeBlocksFromHtml,
  codeBlocksFromMarkdown,
  curlTarget,
  downloadLinksFromHtml,
  downloadLinksFromMarkdown,
  fetchedUrls,
  githubLatestTag,
  placeholderIn,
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

describe("placeholders in a copyable command", () => {
  it("names a <...>, YOUR_... or {{...}} the reader would have to fill in", () => {
    expect(placeholderIn("git clone <owner>/<repo> $B/src")).toBe("<owner>");
    // The literal shape the owner pasted on 11 Dec, with a name the guides do not sanction: the gate fails it, so a new
    // placeholder like it can never reach a publish.
    expect(placeholderIn("curl -fsSL https://x | bash -s -- --host <host-port>")).toBe("<host-port>");
    expect(placeholderIn("docker login -u YOUR_USER")).toBe("YOUR_USER");
    expect(placeholderIn("BOSSMAN_REGISTRY=docker.io/{{namespace}}")).toBe("{{namespace}}");
    expect(placeholderIn('echo "$(curl -fsS https://x')).toBe("$(");
  });

  it("passes the placeholders the guides sanction (BOS-2735): a value only the reader knows, explained beside it", () => {
    // One list shared with install-commands.test.ts, so the gate agrees with the install guide instead of failing its
    // commands. `<host-ip>` is on that list; BOS-4137 removes it from the install command itself (which this ticket must not
    // change), so the gate leaves the sanctioned name to the guide policy rather than overriding it here.
    expect(placeholderIn("curl -fsSL https://x | bash -s -- --host <host-ip>")).toBe("");
    expect(placeholderIn("mkdir -p <your pool>/boss-man")).toBe("");
    expect(placeholderIn("git clone <repo-https-url> $B/src")).toBe("");
    expect(placeholderIn("git clone <repo-ssh-url> $B/src")).toBe("");
  });

  it("passes a command that runs as typed: a Go template, a $(...) lookup, a plain variable", () => {
    expect(placeholderIn("docker ps --format '{{.Names}}  {{.Status}}'")).toBe("");
    expect(placeholderIn(`docker inspect -f '{{.Id}} {{index .Config.Labels "com.bossman.install"}}'`)).toBe("");
    expect(placeholderIn(`cut -d '"' -f 4`)).toBe("");
    expect(placeholderIn("V=$(curl -fsS https://x) && echo $V")).toBe("");
    expect(placeholderIn("curl -fsS https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env")).toBe("");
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
});

describe("resolving the newest release tag", () => {
  it("uses the first release the API answers, skipping a draft", async () => {
    const fetchImpl = (async () => ({ ok: true, status: 200, json: async () => [{ tag_name: "v0", draft: true }, { tag_name: "v1.2.3" }, { tag_name: "v1.2.2" }] })) as unknown as typeof fetch;
    expect(await githubLatestTag(RELEASE, { fetchImpl })).toBe("v1.2.3");
  });

  it("finds the release list a command names", () => {
    expect(releaseLookupIn(BY_VAR)).toBe(RELEASE);
    expect(releaseLookupIn("curl -fsSL https://x")).toBe("");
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

  it("fails the 11 Dec one-command shape with an unsanctioned placeholder, naming page, command and placeholder", async () => {
    const { fetchImpl } = network({ [`${BASE}/v1.2.3/install-images.sh`]: 200 });
    const block = INLINE.replace("/install-images.sh\"", "/install-images.sh\" | bash -s -- --host <host-port>");
    const [problem] = await checkPage("/guides/install-on-linux", { blocks: [{ label: "Run on the machine", text: block }], fetchImpl, latestTag: async () => "v1.2.3" });
    expect(problem).toContain("/guides/install-on-linux");
    expect(problem).toContain('"Run on the machine"');
    expect(problem).toContain("<host-port>");
  });

  it("fails a 404 download link, naming the page and the address", async () => {
    const { fetchImpl } = network({});
    const [problem] = await checkPage("/", { blocks: [], links: [{ url: "https://example.test/gone.zip", text: "the file" }], fetchImpl });
    expect(problem).toContain("/");
    expect(problem).toContain("https://example.test/gone.zip");
    expect(problem).toContain("404");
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
