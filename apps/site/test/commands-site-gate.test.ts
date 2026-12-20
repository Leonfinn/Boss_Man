import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";
import { checkCommandPlaceholders } from "../scripts/commands.mjs";

// BOS-4138: a branch that changes the website itself (a guide's shared block, a page, the build) must have its PUBLISH GATE
// run before review. check-quick.sh hands a whole-repo test to vitest at the merge gate (scripts/check-quick.sh,
// whole_repo_tests); this is that test, picked by the path below, so it must be able to read the site package.
//
// The real branch's site is built (apps/site/scripts/build.mjs, the command the publish runs, offline in under a second) and
// the gate's offline check runs over that build and over README and the install docs. A copyable command with a `<...>`
// placeholder anywhere in what the site builds is a FAIL. The pre-existing guide placeholders BOS-4137/BOS-4209 still fix
// are the RECORDED_PLACEHOLDERS the gate itself leaves out, so this test and the publish gate share one list, and every
// other line is still checked.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

let tmp: string;
beforeAll(() => { tmp = mkdtempSync(path.join(tmpdir(), "commands-site-gate-")); });
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("the website's own publish gate", () => {
  it("builds the real site and refuses a <...> placeholder in a copyable command it builds", () => {
    // The real branch's site, built the way the publish builds it (offline), through the gate's offline check: no command
    // the site builds may carry a placeholder the reader would fill in.
    const out = path.join(tmp, "real-dist");
    build({ outDir: out, siteUrl: "", portalUrl: "" });
    // The gate drops the recorded pending placeholders itself, so the real site builds clean through it right now.
    const real = checkCommandPlaceholders({ dist: out, repoRoot: root });
    expect(real, real.join("\n")).toEqual([]);
    // Fail-case: a page carrying the 11 Dec TrueNAS shape in a copyable command is refused, so this check bites.
    const broken = path.join(tmp, "broken-dist");
    mkdirSync(broken, { recursive: true });
    writeFileSync(
      path.join(broken, "index.html"),
      '<div class="g-code"><p class="g-code-label">Run on the machine</p><pre tabindex="0" role="region" aria-label="x"><code>mkdir -p &lt;your pool&gt;/boss-man</code></pre><button type="button" data-copy aria-label="Copy">Copy</button></div>',
    );
    const problems = checkCommandPlaceholders({ dist: broken, repoRoot: tmp });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("<your pool>");
    // A NEW placeholder on a real site page is still refused: the recorded list is exact, so an unlisted one is never dropped.
    const withNew = path.join(tmp, "real-with-new");
    cpSync(out, withNew, { recursive: true });
    writeFileSync(
      path.join(withNew, "index.html"),
      '<div class="g-code"><p class="g-code-label">Run</p><pre tabindex="0" role="region" aria-label="x"><code>curl -fsS http://&lt;host-ip&gt;:3100/api/ready</code></pre><button type="button" data-copy aria-label="Copy">Copy</button></div>',
    );
    const caught = checkCommandPlaceholders({ dist: withNew, repoRoot: root });
    expect(caught.some((p) => p.startsWith("/: ") && p.includes("<host-ip>"))).toBe(true);
  });
});
