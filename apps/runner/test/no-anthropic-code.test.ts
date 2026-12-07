// DR-050, BOS-972: the runner image must hold no Anthropic code, so it can be published. This test
// reads the image's own sources (the Dockerfile and the runner package.json) and fails if any
// @anthropic-ai package, a `claude` install, or a CLAUDE_CODE_EXECUTABLE default creeps back in.
// It fails on the old sources (which installed Claude Code and pulled claude-agent-acp with the
// Anthropic SDK) and passes on the new ones. The real built image is checked in CI's `images` job.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.join(__dirname, "..");
const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

/** The Dockerfile's live instruction lines: a comment can mention Anthropic without installing it. */
const instructions = dockerfile
  .split("\n")
  .map((l) => l.trimEnd())
  .filter((l) => l.trim() && !l.trimStart().startsWith("#"));

describe("the runner image holds no Anthropic code (DR-050)", () => {
  it("installs no @anthropic-ai package in the Dockerfile", () => {
    const hits = instructions.filter((l) => /@anthropic-ai\//.test(l));
    expect(hits).toEqual([]);
  });

  it("sets no CLAUDE_CODE_EXECUTABLE default: the runner sets it from the ready pack", () => {
    // `ENV CLAUDE_CODE_EXECUTABLE=...` or `ARG CLAUDE_CODE_VERSION` would point at a baked-in install.
    const hits = instructions.filter((l) => /CLAUDE_CODE_EXECUTABLE\s*=/.test(l));
    expect(hits).toEqual([]);
    expect(instructions.filter((l) => /ARG\s+CLAUDE_CODE_VERSION/.test(l))).toEqual([]);
  });

  it("still installs OpenCode, which is not Anthropic code", () => {
    // BOS-3540: the 2.x line is the @opencode/cli package and its per-arch platform binary.
    expect(instructions.some((l) => /@opencode\/cli(@|-)/.test(l))).toBe(true);
  });

  it("installs the platform binary directly, with the real bin/opencode name, per the build arch (BOS-3540)", () => {
    // BOS-3540: @opencode/cli's postinstall looks for bin/opencode.exe, but the platform package ships
    // bin/opencode, so the images job failed on both arches. The image must install the platform package
    // itself (no postinstall), by the build machine's own arch, and test the name that actually exists.
    const install = instructions.find((l) => /npm install .*@opencode\/cli-\$\{OPENCODE_PLATFORM\}/.test(l));
    expect(install, "the Dockerfile must install the @opencode/cli-${OPENCODE_PLATFORM} platform package").toBeTruthy();
    expect(install, "the platform install must skip the postinstall").toMatch(/--ignore-scripts/);
    expect(install, "the platform install must not use --omit=optional (it is the only package)").not.toMatch(/--omit=optional/);
    // The binary the platform package ships is bin/opencode on Linux; a check for bin/opencode.exe would fail the build.
    expect(instructions.some((l) => /test -x .*\/bin\/opencode"/.test(l))).toBe(true);
    expect(instructions.some((l) => /test -x .*\/bin\/opencode\.exe/.test(l))).toBe(false);
    // amd64 and arm64 map to the glibc platform packages, read from the build's own arch (not os.arch()).
    expect(dockerfile).toMatch(/dpkg --print-architecture/);
    expect(dockerfile).toMatch(/amd64\)\s*OPENCODE_PLATFORM=linux-x64/);
    expect(dockerfile).toMatch(/arm64\)\s*OPENCODE_PLATFORM=linux-arm64/);
  });

  it("pins OpenCode to the 2.x line, whose ACP reply carries every model call's tokens (BOS-3540)", () => {
    // 1.x's prompt reply carried only the last step's tokens, so a run's token count (and any cost priced from it,
    // e.g. Ollama) read far too low. The 2.x line reports the sum of every step. A pin back to 1.x must fail here.
    const pin = /ARG\s+OPENCODE_VERSION=(\d+)\.(\d+)\.(\d+)/.exec(dockerfile);
    expect(pin, "the Dockerfile must set OPENCODE_VERSION").not.toBeNull();
    const [major, minor] = [Number(pin![1]), Number(pin![2])];
    expect(major > 2 || (major === 2 && minor >= 0), `OpenCode ${pin![0]} is 1.x: its ACP reply keeps only the last model call's tokens`).toBe(true);
  });

  it("copies the pinned Claude pack source for the installer to read", () => {
    expect(instructions.some((l) => /^COPY .*apps\/runner\/claude-pack/.test(l))).toBe(true);
  });

  it("creates the pack volume mount point owned by node, before USER node, so a fresh volume is writable (BOS-972)", () => {
    // Docker copies a path's ownership into a new named volume only when the path exists in the image.
    // Without this, a fresh volume mounts root-owned and the installer (uid 1000) fails with EACCES.
    const made = instructions.findIndex((l) => /^RUN .*mkdir -p \/opt\/bossman-claude\b/.test(l) && /chown node:node \/opt\/bossman-claude\b/.test(l));
    expect(made, "the Dockerfile must mkdir -p /opt/bossman-claude and chown node:node it").toBeGreaterThanOrEqual(0);
    const userNode = instructions.findIndex((l) => /^USER node\b/.test(l));
    expect(userNode).toBeGreaterThan(made);
  });

  it("has no Claude adapter or Anthropic package in the runner's dependencies", () => {
    const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    expect(Object.keys(all).filter((k) => k.startsWith("@anthropic-ai/") || k === "@agentclientprotocol/claude-agent-acp")).toEqual([]);
  });
});
