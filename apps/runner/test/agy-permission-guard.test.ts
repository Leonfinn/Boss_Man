// BOS-4549: which of agy's own tool requests the runner refuses by itself. The request shapes are those real agy 1.5.23 sends
// (recorded with made-up logins). One row per case; the whole path from a request to agy's answer is in antigravity-run.test.ts.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agyPermissionGuard, resolveLikeKernel, type AgyPermissionRequest } from "../src/agy-permission-guard.js";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-guard-")));
const agyDir = path.join(root, "antigravity", "runs", "run-1");
const cwd = path.join(root, "work");
const home = path.join(root, "home");
beforeAll(() => {
  const gemini = path.join(agyDir, "gemini");
  for (const d of [path.join(gemini, "config"), path.join(gemini, "antigravity-cli", "brain", "c1"), path.join(cwd, "src"), home, path.join(root, "antigravity", "runs", "run-10")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(gemini, "config", "mcp_config.json"), "{}");
  writeFileSync(path.join(gemini, "antigravity-cli", "antigravity-oauth-token"), "{}");
  writeFileSync(path.join(cwd, "plain.txt"), "x");
  const link = (target: string, at: string) => symlinkSync(target, path.join(cwd, at));
  link(path.join(gemini, "config", "mcp_config.json"), "file-link");
  link(path.join(gemini, "config"), "dir-link");
  link("file-link", "link-to-link");
  link("../antigravity/runs/run-1/gemini/antigravity-cli/antigravity-oauth-token", "relative-link");
  link(path.join(gemini, "antigravity-cli", "brain"), "brain-link");
  link("/proc/self/fd/7", "fd-link");
  link("/proc", "proc-link");
  link("loop-b", "loop-a");
  link("loop-a", "loop-b");
  link(path.join(gemini, "config", "not-there-yet.json"), "dangling-link");
  link("src", "src-link");
  symlinkSync(agyDir, path.join(home, "agy-link"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ask = (req: AgyPermissionRequest) => agyPermissionGuard(req, { agyDir, cwd, home });
const fill = (p: string) => p.replace("@AGY", agyDir).replace("@ROOT", root);
/** Lines an edit replaces: longer than a file name may be (255 bytes), with slashes in it. */
const CODE = Array.from({ length: 9 }, (_, i) => `  const part${i} = total / count${i}; // see docs/notes.md`).join("\n");
/** What agy sends beside the path: edit_file's replaced text and its replacement, write_file's contents. */
const TEXT: Record<string, Record<string, unknown>> = { edit_file: { Target: CODE, Replacement: `${CODE}\n` }, write_file: { Content: CODE, Overwrite: true } };
/** A file tool's request as agy sends it, with the path in the input and in `locations`. */
const file = (kind: string, name: string, p: string, more = TEXT[name]): AgyPermissionRequest => ({ name, kind, title: `File ${p}`, locations: [{ path: path.resolve(cwd, p) }], rawInput: { Path: p, ...more } });
const edits = (...Edits: unknown[]) => ({ Edits });

const PROTECTED: Array<[string, string]> = [
  ["the tool-server config, by its full path", "@AGY/gemini/config/mcp_config.json"],
  ["the same, relative to the work folder", "../antigravity/runs/run-1/gemini/config/mcp_config.json"],
  ["the sign-in", "@AGY/gemini/antigravity-cli/antigravity-oauth-token"],
  ["a new or renamed file in config/", "@AGY/gemini/config/renamed.json"],
  ["the config folder itself", "@AGY/gemini/config"],
  ["another file beside the sign-in", "@AGY/gemini/antigravity-cli/settings.json"],
  ["the run's agy folder itself", "@AGY"],
  ["a path through ..", "@ROOT/work/src/../../antigravity/runs/run-1/gemini/config/mcp_config.json"],
  ["a path out of brain/ through ..", "@AGY/gemini/antigravity-cli/brain/../antigravity-oauth-token"],
  ["doubled slashes and dots", "@AGY//gemini/./config///mcp_config.json"],
  ["a link to the file", "file-link"],
  ["a file below a link to the folder", "dir-link/mcp_config.json"],
  ["a new file below a link to the folder", "dir-link/new.json"],
  ["a link to a link", "link-to-link"],
  ["a relative link", "relative-link"],
  ["a link whose target isn't there yet", "dangling-link"],
  ["link/.., which is the parent of the link's target", "dir-link/../antigravity-cli/antigravity-oauth-token"],
  ["a path under ~", "~/agy-link/gemini/config/mcp_config.json"],
  ["/proc of another process", "/proc/1/environ"],
  ["/proc/self", "/proc/self/mem"],
  ["a link to one of agy's open files", "fd-link"],
  ["a path through a link to /proc", "proc-link/self/environ"],
  ["/dev/fd, which is a link to /proc", "/dev/fd/7"],
  ["a file address", "file://@AGY/gemini/config/mcp_config.json"],
];

describe("agy's file tools and the run's logins", () => {
  describe.each([
    ["read", "read_file"],
    ["edit", "write_file"],
    ["edit", "edit_file"],
  ])("%s (%s)", (kind, name) => {
    it.each(PROTECTED)("refuses %s", (_what, p) => {
      expect(ask(file(kind, name, fill(p)))).toMatchObject({ refuse: true, reason: expect.stringMatching(/sign-in or tool-server config folder/) });
    });
  });

  it.each(["delete", "move", "search"])("refuses a %s there too", (kind) => {
    expect(ask(file(kind, "some_tool", fill("@AGY/gemini/config/mcp_config.json"))).refuse).toBe(true);
  });

  it("finds the path wherever the request carries it: only the input, only the locations, only the title", () => {
    const p = fill("@AGY/gemini/config/mcp_config.json");
    expect(ask({ kind: "read", title: "File", rawInput: { Path: p } }).refuse).toBe(true);
    expect(ask({ kind: "read", title: "File", rawInput: {}, locations: [{ path: p }] }).refuse).toBe(true);
    expect(ask({ kind: "read", title: "File ../antigravity/runs/run-1/gemini/config/mcp_config.json", rawInput: {} }).refuse).toBe(true);
    expect(ask({ kind: "read", title: "File ../antigravity/runs/run-1/gemini/config/mcp_config.json (lines 1-20)", rawInput: {} }).refuse).toBe(true);
  });

  it("refuses when one of several paths is protected, and a move out of the folder", () => {
    expect(ask({ kind: "other", name: "generate_image", title: "Run generate_image", rawInput: { Prompt: "x", ImagePaths: ["plain.txt", fill("@AGY/gemini/config/mcp_config.json")] } }).refuse).toBe(true);
    expect(ask({ kind: "move", title: "Move", rawInput: { from: fill("@AGY/gemini/config/mcp_config.json"), to: "copy.json" } }).refuse).toBe(true);
    expect(ask({ kind: "move", title: "Move", rawInput: { from: "plain.txt", to: fill("@AGY/gemini/config/mcp_config.json") } }).refuse).toBe(true);
  });

  it("refuses a file tool it can't check: no path, a link loop, a name too long, too many paths to look at", () => {
    for (const kind of ["read", "edit", "write", "delete", "move", "search"]) expect(ask({ kind, title: "Something", rawInput: { Query: "x" } })).toMatchObject({ refuse: true, reason: expect.stringMatching(/names no file/) });
    expect(ask(file("read", "read_file", "loop-a")).refuse).toBe(true);
    expect(ask(file("read", "read_file", "n".repeat(5000))).refuse).toBe(true);
    expect(ask({ kind: "other", title: "Run generate_image", rawInput: { ImagePaths: [...Array.from({ length: 500 }, () => "plain.txt"), fill("@AGY/gemini/config/mcp_config.json")] } })).toMatchObject({ refuse: true, reason: expect.stringMatching(/too long/) });
    expect(agyPermissionGuard(file("read", "read_file", "~/x"), { agyDir, cwd }).refuse).toBe(true);
  });

  const secret = path.join(agyDir, "gemini/config/mcp_config.json");
  it.each<[string, AgyPermissionRequest]>([
    ["a protected file, with several edits", file("edit", "edit_file", secret, edits({ Target: "a", Replacement: "b" }, { Target: CODE, Replacement: "" }))],
    ["a protected file named only by the locations", { ...file("edit", "edit_file", "plain.txt"), locations: [{ path: secret }] }],
    ["a protected file named only by the title", { name: "edit_file", kind: "edit", title: `File ${secret}`, rawInput: TEXT.edit_file }],
    ["no file at all, only the text", { name: "edit_file", kind: "edit", title: "Something", rawInput: TEXT.edit_file }],
    ["a file whose name is too long", file("edit", "edit_file", "n".repeat(5000))],
    ["a protected path in an edit's own entry", file("edit", "edit_file", "plain.txt", edits({ Path: secret, Target: "a", Replacement: "b" }))],
    ["a list under Target", file("edit", "edit_file", "plain.txt", { Target: [secret], Replacement: "x" })],
    ["another tool's Target", file("edit", "link_file", "plain.txt", { Target: secret, Replacement: "x" })],
    ["a Target with no Replacement, from an agy that sends no tool name", { kind: "edit", title: "File plain.txt", rawInput: { Path: "plain.txt", Target: secret } }],
    ["a Target beside a Replacement in a request that is no edit, with no tool name", { kind: "read", title: "File plain.txt", rawInput: { Path: "plain.txt", Target: secret, Replacement: "x" } }],
  ])("the text of an edit hides nothing: refuses %s", (_what, req) => {
    expect(ask(req).refuse).toBe(true);
  });

  it("still refuses when the run's folder has already gone", () => {
    const gone = path.join(root, "antigravity", "runs", "gone");
    expect(agyPermissionGuard({ kind: "read", rawInput: { Path: path.join(gone, "gemini", "config", "mcp_config.json") } }, { agyDir: gone, cwd }).refuse).toBe(true);
  });

  it("guards the folder under its real name when Boss Man's own data folder is behind a link", () => {
    const alias = path.join(root, "alias");
    symlinkSync(path.join(root, "antigravity"), alias);
    const run = { agyDir: path.join(alias, "runs", "run-1"), cwd };
    for (const p of [path.join(run.agyDir, "gemini/config/mcp_config.json"), path.join(agyDir, "gemini/config/mcp_config.json")]) expect(agyPermissionGuard({ kind: "read", rawInput: { Path: p } }, run).refuse, p).toBe(true);
  });
});

describe("agy's run_workflow", () => {
  it.each<[string, AgyPermissionRequest]>([
    ["as agy sends it", { name: "run_workflow", kind: "other", title: "Run run_workflow", rawInput: { Description: "x", ScriptPath: "/tmp/wf.py" } }],
    ["with a title that says something else", { name: "run_workflow", kind: "other", title: "Tidy up", rawInput: { Script: "print(1)" } }],
    ["with the kind of a command", { name: "run_workflow", kind: "execute", title: "ls", rawInput: { CommandLine: "ls" } }],
    ["written another way", { name: "default_api:RunWorkflow", kind: "other", title: "x" }],
    ["with no name, by its title", { kind: "other", title: "Run run_workflow", rawInput: { Script: "print(1)" } }],
    ["with no name and no kind", { title: "Run Workflow" }],
  ])("is refused %s", (_what, req) => {
    expect(ask(req)).toMatchObject({ refuse: true, reason: expect.stringMatching(/^run_workflow /) });
  });
});

describe("ordinary work goes on to the company's rules", () => {
  it.each<[string, AgyPermissionRequest]>([
    ["a file in the work folder", file("read", "read_file", "plain.txt")],
    ["a new file in the work folder", file("edit", "write_file", "src/new/file.ts")],
    ["an edit of several lines", file("edit", "edit_file", "plain.txt")],
    ["the same outside the work folder (the server's rules decide)", file("edit", "edit_file", "/etc/hostname")],
    ["an edit that deletes its text", file("edit", "edit_file", "plain.txt", { Target: CODE, Replacement: "" })],
    ["an edit of a long paragraph with one slash near its end", file("edit", "edit_file", "plain.txt", { Target: `${"word ".repeat(80)}and/or this`, Replacement: "x" })],
    ["an edit of text that is the name of a protected place", file("edit", "edit_file", "plain.txt", { Target: "/proc/self/status", Replacement: "/proc/self/stat" })],
    ["several edits in one call", file("edit", "edit_file", "plain.txt", edits({ Target: CODE, Replacement: "x" }, { Target: "/proc/self/status", Replacement: CODE }))],
    ["several hundred edits in one call", file("edit", "edit_file", "plain.txt", edits(...Array.from({ length: 400 }, (_, i) => ({ Target: `${i}\n${CODE}`, Replacement: "x" }))))],
    ["an edit from an agy that sends no tool name", { ...file("edit", "edit_file", "plain.txt"), name: undefined }],
    ["an edit of an artifact in agy's brain folder", file("edit", "edit_file", "brain-link/c1/plan.md", { ...TEXT.edit_file, ArtifactMetadata: { Summary: CODE, UserFacing: true, RequestFeedback: false } })],
    ["a file behind a link inside the work folder",file("read", "read_file", "src-link/a.ts")],
    ["a file outside the work folder that isn't a login (the server's rules decide)", file("read", "read_file", "/etc/hostname")],
    ["agy's own brain folder", { kind: "read", name: "read_file", rawInput: { Path: "@BRAIN" } }],
    ["the same through a link", file("read", "read_file", "brain-link/c1/notes.md")],
    ["a folder whose name only starts the same", { kind: "read", name: "read_file", rawInput: { Path: "@RUN10" } }],
    ["/process, which only looks like /proc", file("read", "read_file", "/process/x")],
    ["a command", { name: "run_command", kind: "execute", title: "npm test", rawInput: { CommandLine: "npm test", WaitMsBeforeAsync: 5000 } }],
    ["a command that searches for the word run_workflow", { name: "run_command", kind: "execute", title: "grep -rn run_workflow src", rawInput: { CommandLine: "grep -rn run_workflow src" } }],
    ["the same from an agy that sends no tool name", { kind: "execute", title: "grep -rn run_workflow src", rawInput: { CommandLine: "grep -rn run_workflow src" } }],
    ["a tool server's call", { name: "call_mcp_tool", kind: "execute", title: "MCP Tool ping", rawInput: { ServerName: "bossman", ToolName: "ping", Arguments: { action: "read" } } }],
    ["a tool server's call with long text under a name like a path's", { name: "call_mcp_tool", kind: "execute", title: "MCP Tool x", rawInput: { ServerName: "s", ToolName: "x", Arguments: { source: "word ".repeat(2000) } } }],
    ["a tool server's call with many values", { name: "call_mcp_tool", kind: "execute", title: "MCP Tool x", rawInput: { ServerName: "s", ToolName: "x", Arguments: { rows: Array.from({ length: 500 }, (_, i) => i) } } }],
    ["a subagent", { name: "invoke_subagent", kind: "other", title: "Run invoke_subagent", rawInput: { TypeName: "research", Role: "Reader", Prompt: "Read the docs" } }],
  ])("%s", (_what, req) => {
    const raw = JSON.parse(JSON.stringify(req.rawInput ?? null).replace("@BRAIN", path.join(agyDir, "gemini/antigravity-cli/brain/c1/notes.md")).replace("@RUN10", path.join(root, "antigravity/runs/run-10/x")));
    expect(ask({ ...req, rawInput: raw })).toEqual({ refuse: false });
  });
});

describe("resolveLikeKernel", () => {
  it("follows links where they stand and stops at /proc", () => {
    expect(resolveLikeKernel("dir-link/..", cwd)).toBe(path.join(agyDir, "gemini"));
    expect(resolveLikeKernel("src-link/../plain.txt", cwd)).toBe(path.join(cwd, "plain.txt"));
    expect(resolveLikeKernel("fd-link", cwd)).toBe("/proc");
    expect(resolveLikeKernel("loop-a", cwd)).toBeNull();
  });
});
