import { describe, expect, it } from "vitest";
import { BOSSMAN_TOOL_PATTERN } from "../src/policy.js";

// The pattern behind isBossmanTool: isBossmanTool has its own tests, so this file pins the raw
// regex for every harness's spelling of a Boss Man tool title, its case-insensitivity and its
// near-misses (BOS-3218).
const MATCHES = new RegExp(BOSSMAN_TOOL_PATTERN, "i");
const matches = (title: string) => MATCHES.test(title);

describe("BOSSMAN_TOOL_PATTERN: every harness spelling of a Boss Man tool", () => {
  it("matches Claude Code's mcp__bossman__… titles", () => {
    expect(matches("mcp__bossman__wiki")).toBe(true);
    expect(matches("mcp__bossman__create_ticket")).toBe(true);
  });

  it("matches Codex's mcp.bossman.… and \"Tool: bossman/…\" titles", () => {
    expect(matches("mcp.bossman.wiki")).toBe(true);
    expect(matches("Tool: bossman/wiki")).toBe(true);
    expect(matches("tool: bossman/list_tickets")).toBe(true);
  });

  it("matches OpenCode's bossman_… titles", () => {
    expect(matches("bossman_wiki")).toBe(true);
    expect(matches("bossman_create_ticket")).toBe(true);
  });

  it("matches the generic bossman: … and bossman - … titles", () => {
    expect(matches("bossman: wiki")).toBe(true);
    expect(matches("bossman - wiki")).toBe(true);
    expect(matches("bossman/wiki")).toBe(true);
    expect(matches("bossman.wiki")).toBe(true);
  });

  it("allows leading whitespace before the title", () => {
    expect(matches("  mcp__bossman__wiki")).toBe(true);
    expect(matches("\t bossman_wiki")).toBe(true);
  });

  it("matches whatever the case of the server and tool names", () => {
    expect(matches("MCP__BOSSMAN__WIKI")).toBe(true);
    expect(matches("MCP.Bossman.Wiki")).toBe(true);
    expect(matches("TOOL: BOSSMAN/WIKI")).toBe(true);
    expect(matches("Bossman_Wiki")).toBe(true);
  });
});

describe("BOSSMAN_TOOL_PATTERN: near-misses must not match", () => {
  it("rejects server names that only look like bossman", () => {
    expect(matches("bossmann")).toBe(false);
    expect(matches("bossmanx")).toBe(false);
    expect(matches("bossmanager_x")).toBe(false);
    expect(matches("mcp__bossmann__wiki")).toBe(false);
  });

  it("rejects another server's tools", () => {
    expect(matches("mcp__other__wiki")).toBe(false);
    expect(matches("mcp__bossman_crawl__fetch")).toBe(false);
    expect(matches("mcp.bossman_crawl.fetch")).toBe(false);
  });

  it("rejects a bare bossman with no tool name after it", () => {
    expect(matches("bossman")).toBe(false);
    expect(matches("mcp__bossman__")).toBe(false);
    expect(matches("Tool: bossman")).toBe(false);
  });

  it("rejects a title that only mentions bossman later in the line", () => {
    expect(matches("run bossman_wiki")).toBe(false);
    expect(matches("call mcp__bossman__wiki")).toBe(false);
    expect(matches("")).toBe(false);
  });
});
