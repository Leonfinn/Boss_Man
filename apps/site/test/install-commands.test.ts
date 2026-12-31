import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { expandIncludes } from "../scripts/build.mjs";
import { badAnglePlaceholders, placeholderIn } from "../scripts/commands.mjs";

// BOS-2272: every command the website's install guide tells a new user to run must also be a command in the repo's
// install docs on the same commit. A command changed in docs/ but not on the site fails here, naming the guide line,
// the command and the doc it is missing from. Prose is not compared, only the command lines of "Run ..." code blocks.
//
// BOS-2735 stops two things reviewers missed by eye coming back into the install commands:
//  - a value the text already knows, written as a placeholder (`<owner>/<repo>` on 26 Nov). A placeholder is allowed
//    only if it is on PLACEHOLDERS below: a value only the reader can know.
//  - "repeat with ..." prose just after a command. Say it as a command block instead, or the reader's copy is wrong.
//
// BOS-3067: the install guide is a chooser plus one page per host, built from shared blocks (`{{> install/name}}` pulls
// in src/guides/_shared/install/name.md). Every check below runs on the page as it is built, with its blocks put in,
// and the shared blocks are also checked on their own. A host page may not name another host's steps, and a shared
// block may not name a host or branch on one.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const guidesRel = "apps/site/src/guides";
const guidesDir = path.join(root, guidesRel);
// The paths the install guide is built as: the chooser (it holds Build from source) and one page per host.
const builtPaths = ["install-boss-man.md", "install-on-truenas.md", "install-on-proxmox.md", "install-on-linux.md"];
const builtText = (file: string) => expandIncludes(readFileSync(path.join(guidesDir, file), "utf8"), guidesDir, file).text;
const sharedDir = path.join(guidesDir, "_shared", "install");
const sharedFiles = readdirSync(sharedDir).filter((f) => f.endsWith(".md")).sort();
const docFiles = ["docs/35-install-from-images.md", "docs/00-first-time-install.md"];

// The site names the real repository; the docs may name it too or use a placeholder. Both sides compare as REPO_URL.
const SITE_REPO = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+?(?:\.git)?(?=[/\s]|$)/g;
const DOC_REPO = /<repo-https-url>|https:\/\/github\.com\/(?:<owner>\/<repo>|[^/\s]+\/[^/\s]+?(?:\.git)?(?=[/\s]|$))/g;
const norm = (s: string, repo: RegExp) => s.trim().replace(repo, "REPO_URL").replace(/\s+/g, " ");

// Placeholders allowed in an install command: each is a value only the reader knows. The name is what decides, so
// `<host-ip>`, `<your BOSSMAN_HOST_PORT, 3100 unless you changed it>` and `<your docker hub account>` all pass.
// `<this machine>` is not a placeholder: it is a URL in prose, and no install command needs it.
// BOS-4138: this guide convention is NOT the publish gate's rule. The gate (scripts/commands.mjs) refuses every `<...>`,
// because a sanctioned name still breaks a copyable command: `<host-ip>` was in the 11 Dec one-command install.
const PLACEHOLDERS: { pattern: RegExp; reason: string }[] = [
  { pattern: /^host-ip$/, reason: "the machine's address on the reader's own network" },
  { pattern: /^your\b/i, reason: "a value the reader picks (port, account) and the text explains" },
  { pattern: /^namespace$/, reason: "the reader's own Docker Hub namespace, only when they move the images there" },
  { pattern: /^repo-https-url$|^repo-ssh-url$/, reason: "the reader's own copy of the repo (private or mirrored)" },
];

export function badPlaceholders(cmd: string): string[] {
  return badAnglePlaceholders(cmd).filter((name) => !PLACEHOLDERS.some((p) => p.pattern.test(name)));
}

export function guideCommands(text: string): { line: number; cmd: string }[] {
  const out: { line: number; cmd: string }[] = [];
  let inRun = false;
  let inFence = false;
  text.split("\n").forEach((raw, i) => {
    const fence = raw.match(/^\s*```(.*)$/);
    if (fence) {
      inFence = !inFence;
      inRun = inFence && /^sh\s+Run\b/.test(fence[1].trim());
      return;
    }
    if (inRun && raw.trim()) out.push({ line: i + 1, cmd: norm(raw, SITE_REPO) });
  });
  return out;
}

export function docLines(text: string): Map<string, number> {
  const m = new Map<string, number>();
  let inFence = false;
  text.split("\n").forEach((raw, i) => {
    if (/^\s*```/.test(raw)) inFence = !inFence;
    else if (inFence && raw.trim() && !m.has(norm(raw, DOC_REPO))) m.set(norm(raw, DOC_REPO), i + 1);
  });
  return m;
}

export function commandLines(text: string): { line: number; cmd: string }[] {
  const out: { line: number; cmd: string }[] = [];
  let inFence = false;
  text.split("\n").forEach((raw, i) => {
    if (/^\s*```/.test(raw)) inFence = !inFence;
    else if (inFence && raw.trim()) out.push({ line: i + 1, cmd: raw.trim() });
  });
  return out;
}

// Prose within three lines after a "Run" code block that tells the reader to change a command by hand.
const REPEAT = /\b(?:repeat with|run it again with|in place of)\b/i;

export function repeatProse(text: string): { line: number; text: string }[] {
  const lines = text.split("\n");
  const out: { line: number; text: string }[] = [];
  let inRun = false;
  let afterRun = -1;
  let inFence = false;
  lines.forEach((raw, i) => {
    const fence = raw.match(/^\s*```(.*)$/);
    if (fence) {
      if (inFence) {
        inFence = false;
        if (inRun) afterRun = i;
        inRun = false;
      } else {
        inFence = true;
        inRun = /^sh\s+Run\b/.test(fence[1].trim());
      }
      return;
    }
    if (afterRun >= 0 && i > afterRun && i <= afterRun + 3 && !inFence && REPEAT.test(raw)) {
      out.push({ line: i + 1, text: raw.trim() });
    }
  });
  return out;
}

// Every text the rules below run on: each built path (blocks put in) and each shared block on its own.
const files = [
  ...builtPaths.map((p) => ({ file: `${guidesRel}/${p} (built)`, text: builtText(p) })),
  ...sharedFiles.map((f) => ({ file: `${guidesRel}/_shared/install/${f}`, text: readFileSync(path.join(sharedDir, f), "utf8") })),
  ...docFiles.map((f) => ({ file: f, text: readFileSync(path.join(root, f), "utf8") })),
];

describe("install guide commands match the repo docs", () => {
  const docs = docFiles.map((f) => ({ f, lines: docLines(readFileSync(path.join(root, f), "utf8")) }));

  it("finds the commands on every built path", () => {
    // BOS-4545: the TrueNAS page installs by pasting one file into the Apps screen, so its only command is the keys copy-off.
    for (const p of builtPaths) expect(guideCommands(builtText(p)).length, p).toBeGreaterThan(p === "install-on-truenas.md" ? 0 : 5);
  });

  it("every command on every built path is in docs/35 or docs/00", () => {
    const missing = builtPaths.flatMap((p) =>
      guideCommands(builtText(p))
        .filter((c) => !docs.some((d) => d.lines.has(c.cmd)))
        .map((c) => {
          // Point at the doc line that starts the same way, the one the site should now match.
          const head = c.cmd.split(" ").slice(0, 3).join(" ");
          const near = docs.flatMap((d) => [...d.lines].filter(([l]) => l.startsWith(head)).map(([l, n]) => `${d.f}:${n} says "${l}"`));
          return `${guidesRel}/${p} (built, line ${c.line}): "${c.cmd}" is not a command in ${docFiles.join(" or ")}. ${near.join("; ") || "No similar doc line."}`;
        }),
    );
    expect(missing, missing.join("\n")).toEqual([]);
  });

  it("catches a changed command (failure case)", () => {
    const changed = guideCommands("```sh Run here\ndocker compose build server launcher netguard\n```\n");
    expect(docs.some((d) => d.lines.has(changed[0].cmd))).toBe(false);
  });
});

describe("no known value is left as a placeholder, and no command is changed by hand", () => {
  for (const { file, text } of files) {
    it(`${file}: every placeholder in a command is one the reader fills in`, () => {
      const bad = commandLines(text)
        .map(({ line, cmd }) => ({ line, names: badPlaceholders(cmd) }))
        .filter(({ names }) => names.length > 0)
        .map(({ line, names }) => `${file}:${line}: <${names.join(">, <")}> is not on the allowlist: use the value the text already knows, or add a named placeholder with a reason`);
      expect(bad, bad.join("\n")).toEqual([]);
    });

    it(`${file}: no prose after a Run block says to change the command`, () => {
      const bad = repeatProse(text).map(({ line, text: prose }) => `${file}:${line}: "${prose}" - give it as its own command block instead`);
      expect(bad, bad.join("\n")).toEqual([]);
    });
  }

  it("placeholder rule: a known value in <...> fails, an allowlisted one passes", () => {
    expect(badPlaceholders("git clone <owner>/<repo> $B/src")).toEqual(["owner", "repo"]);
    expect(badPlaceholders("git clone <repo-ssh-url> $B/src")).toEqual([]);
    expect(badPlaceholders("BOSSMAN_BIND=<host-ip>")).toEqual([]);
    expect(badPlaceholders("curl -sS http://<host-ip>:<your BOSSMAN_HOST_PORT, 3100 unless you changed it>/api/health")).toEqual([]);
    // On docs/35 and the guide as BOS-2734 left them, the signature check names the repo, so the rule passes.
    const sigDoc = "```\ncosign verify-blob --bundle images.env.sigstore.json --certificate-identity https://github.com/Leonfinn/Boss_Man/.github/workflows/release.yml@refs/heads/main images.env\n```\n";
    expect(commandLines(sigDoc).flatMap(({ cmd }) => badPlaceholders(cmd))).toEqual([]);
    // Before BOS-2734 the guide's signature check read `<owner>/<repo>`, so the rule failed on it.
    const before = builtText("install-on-linux.md").replaceAll("Leonfinn/Boss_Man", "<owner>/<repo>");
    expect(badPlaceholders(before).length).toBeGreaterThan(0);
  });

  // BOS-4210: the publish gate's placeholder rule refuses both the 11 Dec `<host-ip>` and a `<your ...>` blank such as
  // `<your pool>` in a copyable command (it refuses every `<...>`). The guide's own allowlist still lets a value the text
  // explains, `<host-ip>` and `<your BOSSMAN_HOST_PORT, ...>`, pass the install-command convention.
  it("publish gate: <your pool> and <host-ip> are both refused, and the guide allowlist still lets explained values pass", () => {
    expect(placeholderIn("mkdir -p <your pool>/boss-man && cd <your pool>/boss-man")).toBe("<your pool>");
    expect(placeholderIn("curl -fsSL https://x | bash -s -- --host <host-ip>")).toBe("<host-ip>");
    expect(badPlaceholders("BOSSMAN_BIND=<host-ip>")).toEqual([]);
    expect(badPlaceholders("curl -sS http://<host-ip>:<your BOSSMAN_HOST_PORT, 3100 unless you changed it>/api/health")).toEqual([]);
  });

  // BOS-4137: `--host <host-ip>` pasted as shown is a shell redirect ("syntax error near unexpected token newline"), and a release
  // lookup cut off by `grep -m1` printed "curl: (23)". The one-command install line must paste as it stands.
  const installLines = (text: string) => text.split("\n").filter((l) => l.includes("install-images.sh") && l.includes("| bash"));
  // Any <...> on the line (after --host, after --dir, anywhere) pastes as a shell redirect; a variable the reader has not set pastes as nothing.
  const pastesBroken = (l: string) => /<[^<>]*>/.test(l) || /--host\s+\$\{?[A-Za-z_]/.test(l);
  for (const { file, text } of files) {
    it(`${file}: the one-command install line has no <placeholder> and finds the release without GitHub's limited API`, () => {
      const bad = installLines(text).flatMap((l) => [
        ...(pastesBroken(l) ? [`${file}: the install command has a <placeholder> or a variable the reader has not set, so it breaks when pasted: ${l}`] : []),
        // BOS-4825: api.github.com answers one address 60 times an hour, so a visitor behind a shared one got a 404.
        ...(/releases\.atom/.test(l) && !/api\.github\.com/.test(l) ? [] : [`${file}: the release lookup does not read the releases feed (releases.atom): ${l}`]),
        // BOS-4137: grep -m1 quits on the first match and curl, still writing the 53 KB answer, prints "curl: (23)". Let grep read it all.
        ...(/grep -m1/.test(l) ? [`${file}: the release lookup uses grep -m1, which cuts curl off and prints "curl: (23)": ${l}`] : []),
      ]);
      expect(bad, bad.join("\n")).toEqual([]);
    });
  }

  it("install line rule: a pasted placeholder fails, the machine's own address passes", () => {
    const lookup = 'curl -fsSL "https://x/$(curl -fsSL "https://github.com/o/r/releases.atom" | grep tag | head -n 1)/install-images.sh" | bash -s --';
    expect(pastesBroken(`${lookup} --host <host-ip>`)).toBe(true);
    expect(pastesBroken(`${lookup} --dir /mnt/<your pool>/boss-man`)).toBe(true);
    expect(pastesBroken(`${lookup} --host $MY_IP`)).toBe(true);
    expect(pastesBroken(`${lookup} --host "$(hostname -I | cut -d ' ' -f 1)"`)).toBe(false);
    expect(pastesBroken(`${lookup} --dir "$PWD/boss-man"`)).toBe(false);
  });

  // BOS-4137 (infra review): the TrueNAS guide's own "Run in the TrueNAS shell" blocks pasted `cd <your pool>` and
  // `mkdir -p <your pool>/boss-man`, the same syntax error as `--host <host-ip>`. A cd or mkdir the reader pastes names a real folder.
  const pathCommandsWithPlaceholder = (text: string) => commandLines(text).filter(({ cmd }) => /^(cd|mkdir)\b/.test(cmd) && /<[^<>]*>/.test(cmd));
  for (const { file, text } of files) {
    it(`${file}: no cd or mkdir command in a code block has a <placeholder>`, () => {
      const bad = pathCommandsWithPlaceholder(text).map(({ line, cmd }) => `${file}:${line}: "${cmd}" breaks when pasted: say the pool's name in a sentence instead`);
      expect(bad, bad.join("\n")).toEqual([]);
    });
  }

  it("cd/mkdir rule: a placeholder fails, a real folder name passes", () => {
    expect(pathCommandsWithPlaceholder("```\ncd <your pool>\n```\n").length).toBe(1);
    expect(pathCommandsWithPlaceholder("```\nmkdir -p <your pool>/boss-man && cd <your pool>/boss-man\n```\n").length).toBe(1);
    expect(pathCommandsWithPlaceholder("```\nmkdir -p boss-man && cd boss-man\n```\n")).toEqual([]);
  });

  // BOS-4209: the allowlist above lets `<host-ip>` through, but on the website every "Run ..." block is pasted as it stands,
  // and `ssh <your user name>@<host-ip>` or `BOSSMAN_BIND=<host-ip>` pasted is the same shell redirect error as BOS-4137.
  // A Run block on a built page holds no <placeholder> at all: say the value in prose with an example, or read it from the
  // machine (`hostname -I`) or from `.env`. A heredoc (`<<EOF`) and a plain redirect have no closing `>`, so they pass.
  const runBlockPlaceholders = (text: string) => guideCommands(text).filter(({ cmd }) => /<[^<>\s][^<>]*>/.test(cmd));
  for (const p of builtPaths) {
    it(`${guidesRel}/${p} (built): no Run block holds a <placeholder>`, () => {
      const bad = runBlockPlaceholders(builtText(p)).map(({ line, cmd }) => `${guidesRel}/${p} (built, line ${line}): "${cmd}" breaks when pasted: give the value in prose with an example, or read it from the machine or .env`);
      expect(bad, bad.join("\n")).toEqual([]);
    });
  }

  it("Run block rule: a placeholder fails, a heredoc and a value read from the machine pass", () => {
    expect(runBlockPlaceholders("```sh Run on your laptop\nssh <your user name>@<host-ip>\n```\n").length).toBe(1);
    expect(runBlockPlaceholders("```sh Run here\ncat > .env <<EOF\nBOSSMAN_BIND=<host-ip>\nEOF\n```\n").map((r) => r.line)).toEqual([3]);
    expect(runBlockPlaceholders("```sh Run here\ncat > .env <<EOF\nBOSSMAN_BIND=$(hostname -I | cut -d ' ' -f 1)\nEOF\n```\n")).toEqual([]);
    // A placeholder in prose or in a block that is not a Run block is not pasted from the page's Copy button.
    expect(runBlockPlaceholders("For example, `ssh <user>@<address>`.\n\n```\nBOSSMAN_REGISTRY=docker.io/<namespace>\n```\n")).toEqual([]);
  });

  it("repeat rule: 'repeat with' after a Run block fails, a plain sentence passes", () => {
    const fails = "```sh Run on the host\ncurl -sS http://x/api/health\n```\n\nRepeat with `curl -sS http://y/api/health` when the port is 3100.\n";
    expect(repeatProse(fails).map((r) => r.line)).toEqual([5]);
    const passes = "```sh Run on the host\ncurl -sS http://x/api/health\n```\n\nA good answer is a short line of JSON.\n";
    expect(repeatProse(passes)).toEqual([]);
  });
});

// BOS-3067: one machine, one path. What each host page may not mention, and what a shared block may not say.
export const FORBIDDEN_ON_HOST_PAGE: Record<string, RegExp[]> = {
  "install-on-truenas.md": [/Proxmox/, /apt-get/, /\bssh /, /~\/boss-man/],
  "install-on-proxmox.md": [/TrueNAS/, /\/mnt\b/, /System → Shell/],
  "install-on-linux.md": [/TrueNAS/, /Proxmox/, /\/mnt\b/],
};
export const FORBIDDEN_IN_SHARED_BLOCK: RegExp[] = [
  /TrueNAS/,
  /Proxmox/,
  /\bNAS\b/,
  /Docker Desktop/,
  /if you(?:'|’)re on/i,
  /if you are on/i,
  /\bon TrueNAS\b/i,
  /\bon Proxmox\b/i,
  /skip this step on/i,
];
const hits = (text: string, rules: RegExp[]) => rules.filter((r) => r.test(text)).map(String);

describe("each host page shows only its own machine's steps", () => {
  for (const [page, rules] of Object.entries(FORBIDDEN_ON_HOST_PAGE)) {
    it(`${page} names nothing from another host`, () => {
      expect(hits(builtText(page), rules), `${page} (built) names another host's steps`).toEqual([]);
    });
  }

  it("a host page that names another host fails (failure case)", () => {
    const truenasWithProxmox = builtText("install-on-truenas.md") + "\nOn Proxmox, use a VM.\n";
    expect(hits(truenasWithProxmox, FORBIDDEN_ON_HOST_PAGE["install-on-truenas.md"])).toEqual(["/Proxmox/"]);
    const linuxWithMnt = builtText("install-on-linux.md") + "\ncd /mnt && ls\n";
    expect(hits(linuxWithMnt, FORBIDDEN_ON_HOST_PAGE["install-on-linux.md"])).toEqual(["/\\/mnt\\b/"]);
  });

  it("the chooser links to all three host pages", () => {
    const chooser = builtText("install-boss-man.md");
    for (const p of ["install-on-truenas", "install-on-proxmox", "install-on-linux"]) expect(chooser).toContain(`](/guides/${p})`);
  });
});

describe("shared blocks read the same on every page", () => {
  it("there are shared blocks to check", () => {
    expect(sharedFiles.length).toBeGreaterThan(10);
  });

  for (const f of sharedFiles) {
    it(`_shared/install/${f} names no host and has no "if you're on" branch`, () => {
      expect(hits(readFileSync(path.join(sharedDir, f), "utf8"), FORBIDDEN_IN_SHARED_BLOCK)).toEqual([]);
    });
  }

  it("a block that names a host or branches on one fails (failure case)", () => {
    expect(hits("If you're on TrueNAS, skip this step on Proxmox.", FORBIDDEN_IN_SHARED_BLOCK).length).toBeGreaterThan(3);
    expect(hits("Run the command in the boss-man folder.", FORBIDDEN_IN_SHARED_BLOCK)).toEqual([]);
  });

  it("every block is used by at least one page", () => {
    const used = new Set(builtPaths.flatMap((p) => [...readFileSync(path.join(guidesDir, p), "utf8").matchAll(/\{\{>\s*install\/([a-z0-9-]+)\s*\}\}/g)].map((m) => `${m[1]}.md`)));
    expect(sharedFiles.filter((f) => !used.has(f))).toEqual([]);
  });
});

describe("the include line", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "site-include-"));
  mkdirSync(path.join(tmp, "_shared", "x"), { recursive: true });
  writeFileSync(path.join(tmp, "_shared", "x", "one.md"), "Block one.\n");
  writeFileSync(path.join(tmp, "_shared", "x", "nest.md"), "{{> x/one}}\n");

  it("puts the block's text in, and names the file it used", () => {
    const { text, used } = expandIncludes("Before\n\n{{> x/one}}\n\nAfter\n", tmp, "t.md");
    expect(text).toBe("Before\n\nBlock one.\n\nAfter\n");
    expect(used).toEqual([path.join(tmp, "_shared", "x", "one.md")]);
  });

  it("an unknown include is a build error that names the page and the block", () => {
    expect(() => expandIncludes("{{> x/missing}}", tmp, "t.md")).toThrow(/t\.md: unknown include \{\{> x\/missing\}\}/);
  });

  it("a block may not include another block, and a path may not climb out of _shared", () => {
    expect(() => expandIncludes("{{> x/nest}}", tmp, "t.md")).toThrow(/may not nest/);
    expect(() => expandIncludes("{{> ../secret}}", tmp, "t.md")).toThrow(/bad include/);
  });

  it("leaves {{name}} values and Docker format strings alone", () => {
    expect(expandIncludes("{{install-test}} {{.Names}}", tmp, "t.md").text).toBe("{{install-test}} {{.Names}}");
    rmSync(tmp, { recursive: true, force: true });
  });
});
