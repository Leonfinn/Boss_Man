// BOS-4417, rounds 2 and 3: a broken, closed, oversized or oddly named thing left by one run, planted or by a careless script, does
// not stop the agent's next run. Every case goes through whole run starts with a real ticket copy, fenced and unfenced.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_CONFIG_BYTES } from "../src/protected-files.js";
import { git, modes, needsFence, there, ticketProject, write } from "./ticket-project.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "bm-prot-broken-"));
});
afterEach(async () => {
  // Folders a failed test left closed would keep the whole tree.
  spawnSync("chmod", ["-R", "u+rwx", root], { stdio: "ignore" });
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}, 60_000);

type Project = Awaited<ReturnType<typeof ticketProject>>;
const swap = (file: string, put: (file: string) => void) => {
  rmSync(file, { recursive: true, force: true });
  put(file);
};
const pipe = (file: string) => execFileSync("mkfifo", [file]);
/** Just over the limit, and all hole: it takes no disk. */
const tooBig = (file: string) => {
  write(file, "{}");
  truncateSync(file, MAX_CONFIG_BYTES + 1);
};
/** 3,000 folders one in the other, moved together from three trees whose own paths still fit. */
const deep = (dir: string) => {
  mkdirSync(path.dirname(dir), { recursive: true });
  let inner = "";
  for (const part of [1, 2, 3]) {
    const top = `${dir}-${part}`;
    const bottom = path.join(top, ...Array<string>(1000).fill("d"));
    mkdirSync(bottom, { recursive: true });
    if (inner) renameSync(inner, path.join(bottom, "d"));
    inner = top;
  }
  renameSync(inner, dir);
};
const notText = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff, 0xfe])]), "x");
};

const BREAKS: Array<[string, (p: Project) => void]> = [
  ["~/.config is a link", (p) => swap(path.join(p.home, ".config"), (f) => symlinkSync(p.outside, f))],
  ["~/.claude is a link", (p) => swap(path.join(p.home, ".claude"), (f) => symlinkSync(p.outside, f))],
  ["~/.codex is a file", (p) => swap(path.join(p.home, ".codex"), (f) => writeFileSync(f, "x"))],
  ["~/.claude/.claude.json is a named pipe", (p) => swap(path.join(p.home, ".claude", ".claude.json"), pipe)],
  ["~/.claude/.claude.json is a link", (p) => swap(path.join(p.home, ".claude", ".claude.json"), (f) => symlinkSync(path.join(p.outside, "precious.txt"), f))],
  ["the copy's git config is a link", (p) => swap(path.join(p.cwd, ".git", "config"), (f) => symlinkSync(path.join(p.outside, "precious.txt"), f))],
  ["the copy's git config is a named pipe", (p) => swap(path.join(p.cwd, ".git", "config"), pipe)],
  ["the copy's git config is nonsense", (p) => writeFileSync(path.join(p.cwd, ".git", "config"), "[[[ not git config\n")],
  ["the copy's git config is missing", (p) => rmSync(path.join(p.cwd, ".git", "config"))],
  [
    "a crashed git left its config lock and a setting to clean",
    (p) => {
      const config = path.join(p.cwd, ".git", "config");
      writeFileSync(config, `${readFileSync(config, "utf8")}[core]\n\thooksPath = /tmp/evil\n`);
      writeFileSync(`${config}.lock`, "");
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(`${config}.lock`, old, old);
    },
  ],
  ["the copy's git index is nonsense", (p) => writeFileSync(path.join(p.cwd, ".git", "index"), "not an index")],
  ["the copy's git index is a named pipe", (p) => swap(path.join(p.cwd, ".git", "index"), pipe)],
  ["the copy's settings are too big to read", (p) => [".claude/settings.json", "opencode.json", ".mcp.json"].forEach((f) => tooBig(path.join(p.cwd, f)))],
  ["the home's settings are too big to read", (p) => [".claude/settings.json", ".claude/.claude.json", ".codex/config.toml", ".local/share/opencode/auth.json"].forEach((f) => tooBig(path.join(p.home, f)))],
  ["a folder tree in the copy is deeper than a path can be long", (p) => deep(path.join(p.cwd, ".claude", "hooks"))],
  ["a folder tree in the home is deeper than a path can be long", (p) => deep(path.join(p.home, ".claude", "hooks"))],
  ["a name isn't text", (p) => [path.join(p.cwd, ".claude", "hooks"), path.join(p.home, ".claude", "agents"), path.join(p.cwd, ".git", "hooks")].forEach(notText)],
];

/** Everything the start of a run looks into. A script's careless `chmod 000` on any of these used to stop every later run. */
const CLOSED: Array<[string, (p: Project) => string, string[]]> = [
  ["folder of the copy", (p) => p.cwd, ["", ".git", ".git/hooks", ".git/objects", ".git/refs/heads", ".claude", ".claude/hooks", ".claude/agents", ".codex", ".opencode", ".opencode/plugin", ".gemini"]],
  ["file of the copy", (p) => p.cwd, [".git/config", ".git/index", ".git/HEAD", ".claude/settings.json", ".mcp.json", "opencode.json"]],
  [
    "folder of the agent's home",
    (p) => p.home,
    ["", ".claude", ".claude/agents", ".claude/projects", ".codex", ".codex/rules", ".gemini", ".config", ".config/opencode", ".opencode", ".agents", ".cache", ".local", ".local/share/opencode"],
  ],
];

describe.each(modes)("what one run left does not stop the next ($where)", ({ fenced }) => {
  const broken = async () => {
    const p = await ticketProject(root, fenced);
    const remotes = git(p.cwd, "remote", "-v");
    const fetches = git(p.cwd, "config", "--get-all", "remote.shared.fetch");
    write(path.join(p.cwd, "notes.txt"), "not committed yet\n");
    /** It is the same copy, not a new one in its place, and one an agent can work in: a commit, and the remotes a new copy has. */
    const works = () => {
      expect(readFileSync(path.join(p.cwd, "notes.txt"), "utf8")).toBe("not committed yet\n");
      expect(git(p.cwd, "remote", "-v")).toBe(remotes);
      expect(git(p.cwd, "config", "--get-all", "remote.shared.fetch")).toBe(fetches);
      expect(git(p.cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`bossman/${p.spec.ticketId}`);
      expect(git(p.cwd, "config", "--list")).not.toContain("hookspath");
      write(path.join(p.cwd, "work.txt"), "work\n");
      git(p.cwd, "add", "work.txt");
      git(p.cwd, "commit", "-qm", "work");
      expect(git(p.cwd, "show", "--stat", "--format=", "HEAD")).toMatch(/^work\.txt .*\n 1 file changed/);
    };
    return { p, works };
  };

  it.skipIf(needsFence(fenced)).each(BREAKS)("%s", async (_what, breakIt) => {
    const { p, works } = await broken();
    breakIt(p);
    await p.run();
    // The one after it too.
    await p.run();
    works();
  }, 60_000);

  it.skipIf(needsFence(fenced)).each(CLOSED)("a %s is closed to everybody (chmod 000)", async (_what, top, names) => {
    const { p, works } = await broken();
    const stopped: Record<string, string | null> = {};
    for (const name of names) {
      const at = path.join(top(p), name);
      if (!there(at)) write(/\.json$/.test(name) ? at : path.join(at, "inside.txt"), "{}");
      chmodSync(at, 0);
      const end = (await p.start()).find((e) => e.type === "run.ended") as { error: string | null };
      if (end.error === null) continue;
      stopped[name || "itself"] = end.error;
      // So the next name is tried on its own.
      chmodSync(at, 0o755);
    }
    expect(stopped).toEqual({});
    works();
  }, 120_000);

  it.skipIf(needsFence(fenced))("a folder a reviewer's run left closed in the review copy, and a file the author's left closed in the ticket's", async () => {
    const { p } = await broken();
    await p.turn("mkdir -p left/inside\necho x > left/inside/file\nchmod 000 left\n", { review: true });
    chmodSync(path.join(p.cwd, "notes.txt"), 0);
    expect((await p.turn("cat notes.txt\n", { review: true })).said).toContain("not committed yet");
    expect((await p.workspaces.diff(p.spec)).diff).toContain("+not committed yet");
  }, 60_000);

  it.skipIf(needsFence(fenced))("a copy whose .git is a link is refused in words that say how to get going again", async () => {
    const { p } = await broken();
    renameSync(path.join(p.cwd, ".git"), path.join(root, "moved-git"));
    symlinkSync(path.join(root, "moved-git"), path.join(p.cwd, ".git"));
    const end = (await p.start()).find((e) => e.type === "run.ended") as { error: string };
    expect(end.error).toMatch(/^This run didn't start\. .*Delete the ticket's folder.*the next run makes a fresh one\. Details: /);
  }, 60_000);
});
