// BOS-4969: OpenCode's own turn snapshots (`snapshot: false`) are switched off on every path that starts OpenCode,
// so a run that changes hundreds of files (e.g. bringing main into a branch) does not grow to several GB (BOS-4957).
// Boss Man's `snapshot: false` always wins over a `snapshot: true` in the owner's OPENCODE_CONFIG_CONTENT, while the
// rest of the owner's settings text is kept.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { probeModels } from "../src/models-probe.js";
import { opencodeEnv, SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-opencode.mjs");

async function runOpenCode(opts: {
  boardToolsOnly?: boolean;
  secrets?: Record<string, string>;
  skills?: Array<{ name: string; files: Array<{ path: string; content: string }> }>;
  withAgentsMd?: boolean;
}) {
  const dump = path.join(mkdtempSync(path.join(tmpdir(), "bm-oc-snap-")), "dump.json");
  const cwd = mkdtempSync(path.join(tmpdir(), "bm-oc-snap-ws-"));
  if (opts.withAgentsMd) writeFileSync(path.join(cwd, "AGENTS.md"), "# Project instructions\n");
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { opencode: fake },
    resolveEnv: async () => ({ DUMP: dump, ...opts.secrets }),
    emit: (e) => (events.push(e), e.type === "run.ended" && done()),
  });
  manager.handle({
    type: "run.start",
    runId: "r-snap",
    agentId: "a-snap",
    agentKind: "opencode",
    model: "a/one",
    cwd,
    prompt: "hi",
    mcpToken: "t",
    ...(opts.boardToolsOnly ? { boardToolsOnly: true } : {}),
    ...(opts.skills ? { skills: opts.skills } : {}),
  } as never);
  await ended;
  manager.shutdown();
  return { events, dump: JSON.parse(readFileSync(dump, "utf8")) };
}

const ownerOverrideSecrets = {
  OPENCODE_CONFIG_CONTENT: JSON.stringify({
    snapshot: true,
    provider: { custom: { options: { baseURL: "https://models.example.com/v1" } } },
    permission: { read: "allow" },
  }),
};

const sampleSkills = [
  {
    name: "sample-skill",
    files: [{ path: "SKILL.md", content: Buffer.from("---\nname: sample-skill\ndescription: test\n---\n").toString("base64") }],
  },
];

describe("OpenCode snapshots switched off (BOS-4969)", () => {
  it("sets snapshot: false in opencodeEnv, overrides owner snapshot: true, and keeps the rest of the owner's settings", () => {
    const plain = JSON.parse(opencodeEnv(undefined, "ask").OPENCODE_CONFIG_CONTENT!);
    expect(plain.snapshot).toBe(false);

    const merged = JSON.parse(opencodeEnv(ownerOverrideSecrets.OPENCODE_CONFIG_CONTENT, "ask").OPENCODE_CONFIG_CONTENT!);
    expect(merged.snapshot).toBe(false);
    expect(merged.provider).toEqual({ custom: { options: { baseURL: "https://models.example.com/v1" } } });
    expect(merged.permission).toMatchObject({ read: "allow", edit: "ask", bash: "ask", webfetch: "ask", external_directory: "ask" });
  });

  it("hands snapshot: false to OpenCode on a work run (with and without skills and AGENTS.md)", async () => {
    const work = await runOpenCode({ secrets: ownerOverrideSecrets });
    expect(work.dump.config.snapshot).toBe(false);
    expect(work.dump.config.provider).toEqual({ custom: { options: { baseURL: "https://models.example.com/v1" } } });
    expect(work.dump.config.permission).toMatchObject({ read: "allow", edit: "ask", bash: "ask" });

    const withSkillsAndInstructions = await runOpenCode({
      secrets: ownerOverrideSecrets,
      skills: sampleSkills,
      withAgentsMd: true,
    });
    expect(withSkillsAndInstructions.dump.config.snapshot).toBe(false);
    expect(withSkillsAndInstructions.dump.config.skills.paths).toHaveLength(1);
    expect(withSkillsAndInstructions.dump.config.instructions).toHaveLength(1);
    expect(withSkillsAndInstructions.dump.config.provider).toEqual({ custom: { options: { baseURL: "https://models.example.com/v1" } } });
  });

  it("hands snapshot: false to OpenCode on a chat / board-only run (with and without skills)", async () => {
    const chat = await runOpenCode({ boardToolsOnly: true, secrets: ownerOverrideSecrets });
    expect(chat.dump.config.snapshot).toBe(false);
    expect(chat.dump.config.permission).toMatchObject({ read: "allow", edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" });
    expect(chat.dump.config.provider).toEqual({ custom: { options: { baseURL: "https://models.example.com/v1" } } });

    const chatWithSkills = await runOpenCode({ boardToolsOnly: true, secrets: ownerOverrideSecrets, skills: sampleSkills });
    expect(chatWithSkills.dump.config.snapshot).toBe(false);
    expect(chatWithSkills.dump.config.permission).toMatchObject({ edit: "deny", bash: "deny" });
    expect(chatWithSkills.dump.config.skills.paths).toHaveLength(1);
  });

  it("hands snapshot: false to OpenCode on the model probe", async () => {
    const dump = path.join(mkdtempSync(path.join(tmpdir(), "bm-oc-probe-")), "dump.json");
    // probeModels stops after session/new (before fake-opencode.mjs writes its dump), so a thin wrapper records
    // OPENCODE_CONFIG_CONTENT at start-up and forwards to fake-opencode.mjs.
    const wrapper = path.join(path.dirname(dump), "probe-wrapper.mjs");
    writeFileSync(
      wrapper,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nimport { spawn } from "node:child_process";\nwriteFileSync(${JSON.stringify(dump)}, process.env.OPENCODE_CONFIG_CONTENT ?? "null");\nconst c = spawn(process.execPath, [${JSON.stringify(fake)}, ...process.argv.slice(2)], { stdio: "inherit", env: process.env });\nc.on("exit", (code) => process.exit(code ?? 0));\n`,
      { mode: 0o755 },
    );
    const models = await probeModels("opencode", ownerOverrideSecrets, {
      adapterBin: wrapper,
      baseEnv: { PATH: process.env.PATH },
      timeoutMs: 15_000,
    });
    expect(models.length).toBeGreaterThan(0);
    const config = JSON.parse(readFileSync(dump, "utf8"));
    expect(config.snapshot).toBe(false);
    expect(config.provider).toEqual({ custom: { options: { baseURL: "https://models.example.com/v1" } } });
    expect(config.permission).toMatchObject({ read: "allow", edit: "deny", bash: "deny" });
  });
});
