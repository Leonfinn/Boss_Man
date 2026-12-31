// Skills (R71): a company library of Agent Skills folders — a SKILL.md with name and
// description frontmatter, plus any supporting files — that agents load when relevant. A
// skill comes from a GitHub link (pinned to the commit it was read at), is written in Boss
// Man, or is uploaded. The owner gives skills to agents, and so can the CEO.
// Format: https://code.claude.com/docs/en/skills and https://agentskills.io.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { parse as parseYaml } from "yaml";
import { and, asc, eq, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { addonById, isPrivateAddress, missingAddons, type AddonReport } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { hashFiles, scriptFilesOf, sha256 } from "./skill-files.js";
import { agentSkills, agents, companies, skillProposals, skills } from "../db/schema.js";
import { classifyGithubHttpResult, type GithubCallEvent } from "./github-calls.js";
import { githubRepoFromUrl, parseGithubRateLimitUntil, type GithubRateLimitGate } from "./github-rate-limit.js";
import { BUILTIN_SKILLS, builtinSkill, skillAllowed, skillTemplates, type BuiltinSkill } from "./builtin-skills.js";
import { readPurpose, togglesOf } from "./purpose.js";
import { currentAgents, notRetired } from "./agents.js";

// Per skill, and per agent: a run carries its agent's skills in one message to the runner.
// Skills may ship many example assets (e.g. cathrynlavery/diagram-design has 200+), so the caps are generous.
export const LIMITS = { files: 1000, bytes: 16 * 1024 * 1024, skillsPerLink: 50, perAgentBytes: 40 * 1024 * 1024 };
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** How each skill source reads to people: the same words the Skills page shows (apps/web/src/pages/Skills.tsx SOURCE). BOS-3522: the agent tool shows them too. */
export const SKILL_SOURCE_LABEL: Record<"link" | "written" | "upload" | "retro" | "builtin", string> = { link: "From a link", written: "Written here", upload: "Uploaded", retro: "From a workflow retro", builtin: "Built in to Boss Man" };

export class SkillError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type SkillFile = { path: string; content: string };

/** "My Great Skill!" → "my-great-skill", at most 64 characters. */
export function skillName(s: string) {
  return (
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/[\s_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64)
      .replace(/-+$/, "") || "skill"
  );
}

/** The SKILL.md a written skill is built from: the form's name and description replace any frontmatter in the body. */
export function skillMarkdown(input: { name: string; description: string; body: string }) {
  const name = skillName(input.name);
  const body = input.body.trim().replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  return `---\nname: ${name}\ndescription: ${JSON.stringify(input.description.trim().replace(/\s+/g, " "))}\n---\n\n${body}\n`;
}

/** The name and description from a SKILL.md's frontmatter, and the text after it. */
export function parseSkillMd(text: string): { name: string | null; description: string | null; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text.replace(/^﻿/, ""));
  // Without frontmatter, Claude Code takes the first non-empty line as the description.
  if (!m) return { name: null, description: text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"))?.trim() ?? null, body: text };
  const fields = frontmatterFields(m[1]!);
  const first = m[2]!.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"));
  return { name: fields.name || null, description: fields.description || first?.trim() || null, body: m[2]! };
}

/**
 * The name and description fields of a frontmatter block, as one line of text each (BOS-3616). A real YAML read
 * first, so folded (">") and literal ("|") blocks, with their chomping and indent marks, quotes and comments, read
 * the way every other YAML reader reads them. Skills in the wild are often not valid YAML (an unquoted
 * `description: Use when: ...`), and Claude Code still loads them, so a line reader fills in what YAML refused.
 */
function frontmatterFields(src: string): { name?: string; description?: string } {
  const out: Record<string, string> = {};
  const one = (v: string) => v.replace(/\s+/g, " ").trim();
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    let value = kv[2]!.trim();
    if (/^[>|](?:[+-]?\d?|\d[+-])[ \t]*(?:#.*)?$/.test(value)) {
      // A folded or literal block continues on the indented (or blank) lines below.
      const block: string[] = [];
      while (i + 1 < lines.length && (/^[ \t]+\S/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) block.push(lines[++i]!.trim());
      value = block.join(" ");
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.startsWith("'") ? value.slice(1, -1).replace(/''/g, "'") : value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    } else {
      // A plain value goes on over the indented lines below it.
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!)) value += ` ${lines[++i]!.trim()}`;
    }
    out[kv[1]!] = one(value);
  }
  try {
    const y = parseYaml(src, { maxAliasCount: 10, logLevel: "silent" }) as unknown;
    if (y && typeof y === "object" && !Array.isArray(y)) {
      for (const k of ["name", "description"]) {
        const v = (y as Record<string, unknown>)[k];
        if (typeof v === "string" && one(v)) out[k] = one(v);
      }
    }
  } catch {
    // Not valid YAML: the line reader's answer stands.
  }
  return out;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64");

export type SkillInstructions = { path: string | null; body: string | null; empty: boolean; unreadable: boolean };

/**
 * The instructions an agent loads: the body of SKILL.md, after its frontmatter. A skill whose
 * SKILL.md has no body does nothing when loaded, so the page marks it instead of showing an
 * empty editor. The name lookup tolerates a legacy lower-case path; every new skill is SKILL.md.
 */
export function skillInstructions(files: SkillFile[]): SkillInstructions {
  const main = files.find((f) => f.path === "SKILL.md") ?? files.find((f) => f.path.toLowerCase() === "skill.md");
  if (!main) return { path: null, body: null, empty: true, unreadable: false };
  const bytes = unb64(main.content);
  // A NUL byte means the file isn't text: never show (or overwrite) it as an empty body.
  if (bytes.includes(0)) return { path: main.path, body: null, empty: true, unreadable: true };
  const body = parseSkillMd(bytes.toString("utf8")).body.trim();
  return { path: main.path, body, empty: !body, unreadable: false };
}

/**
 * Where a SKILL.md says its text really lives, read from `metadata.sources` (the Agent Companies format): Paperclip's
 * export writes a third-party or bundled skill as a "referenced" stub, frontmatter and that pointer with an empty body
 * (BOS-3613). Only a pinned-or-branch GitHub folder or file, or an https link, is returned; anything else is null.
 */
export type SkillPointer = { kind: "github"; repo: string; dir: string; commit: string | null; branch: string | null } | { kind: "url"; url: string };
export function skillPointer(text: string): SkillPointer | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^﻿/, ""));
  if (!m) return null;
  let meta: unknown;
  try {
    meta = parseYaml(m[1]!, { maxAliasCount: 10, logLevel: "silent" });
  } catch {
    return null;
  }
  const sources = (meta as { metadata?: { sources?: unknown } } | null)?.metadata?.sources;
  const s = Array.isArray(sources) ? (sources.find((x) => x && typeof x === "object") as Record<string, unknown> | undefined) : undefined;
  if (!s) return null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  if (s.kind === "github-dir" || s.kind === "github-file") {
    const repo = str(s.repo);
    let path = str(s.path) ?? "";
    if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
    if (s.kind === "github-file") path = path.replace(/(^|\/)SKILL\.md$/, "");
    const dir = path ? cleanPath(path) : "";
    if (dir === null) return null;
    const commit = str(s.commit);
    const branch = str(s.trackingRef);
    return { kind: "github", repo, dir, commit: commit && /^[0-9a-f]{40}$/.test(commit) ? commit : null, branch: branch && /^[\w./-]+$/.test(branch) ? branch : null };
  }
  const url = str(s.url);
  return s.kind === "url" && url && /^https:\/\//.test(url) ? { kind: "url", url } : null;
}

/** The link a pointer reads from: a GitHub folder at its pinned commit (else its branch), or the plain link. */
export function pointerUrl(p: SkillPointer, at: "pin" | "branch" = "pin") {
  if (p.kind === "url") return p.url;
  const ref = at === "pin" ? (p.commit ?? p.branch ?? "HEAD") : (p.branch ?? p.commit ?? "HEAD");
  return `https://github.com/${p.repo}/tree/${ref}${p.dir ? `/${p.dir}` : ""}`;
}

/**
 * Why a skill would do nothing when loaded (BOS-3613), or null when its SKILL.md has instructions. `where` names the
 * file for the owner (a folder in a multi-skill import). A stub that points at its source says where the text is.
 */
export function noInstructionsReason(files: SkillFile[], where = "SKILL.md"): string | null {
  const ins = skillInstructions(files);
  if (!ins.empty || ins.unreadable) return null;
  if (!ins.path) return `${where} is missing, so the skill would do nothing when loaded.`;
  const pointer = skillPointer(unb64(files.find((f) => f.path === ins.path)!.content).toString("utf8"));
  if (pointer)
    return `${where} has only a name, a description and a pointer to ${pointerUrl(pointer)}: the export left the skill's text out. Add the skill from that link instead.`;
  return `${where} has a name and description but no instructions after them, so the skill would do nothing when loaded.`;
}

/** Refuses a skill whose SKILL.md has no instructions, naming the file. */
export function requireInstructions(files: SkillFile[], where = "SKILL.md") {
  const why = noInstructionsReason(files, where);
  if (why) throw new SkillError(400, why);
}

// What a skill's text leans on outside its own folder (BOS-3613), shown to the owner when it is added so a skill whose
// steps can't work here, or that needs an account, isn't a surprise later. Heuristics, worded as "check", never a verdict.
const OUTSIDE_FILE = /(?:^|[\s`'"(=])((?:\.\.\/)+[\w./-]+|\$\{?CLAUDE_PLUGIN_ROOT\}?\/[\w./-]+)/g;
const LOCAL_FILE = /(?:^|[\s`'"(=])((?:scripts|references|assets|templates|bin|lib)\/[\w./-]*\.[A-Za-z0-9]{1,5})\b/g;
const KEY_NAME = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|TOKEN|SECRET|KEY|PASSWORD|CREDENTIALS))\b/g;
const ACCOUNT_WORDS = /\b(MCP server|mcp__[\w-]+|API key|OAuth|service account|access token)\b/i;

export function skillNeeds(files: SkillFile[]): { outsideFiles: string[]; accounts: string[] } {
  const ins = skillInstructions(files);
  if (!ins.body) return { outsideFiles: [], accounts: [] };
  const text = ins.body;
  const have = new Set(files.map((f) => f.path));
  const trim = (s: string) => s.replace(/[.,;:)]+$/, "");
  const outside = new Set([
    ...[...text.matchAll(OUTSIDE_FILE)].map((m) => trim(m[1]!)),
    ...[...text.matchAll(LOCAL_FILE)].map((m) => trim(m[1]!)).filter((p) => !have.has(p)),
  ]);
  const accounts = new Set([...text.matchAll(KEY_NAME)].map((m) => m[1]!));
  const word = ACCOUNT_WORDS.exec(text)?.[1]?.toLowerCase();
  if (word && !accounts.size) accounts.add(word.startsWith("mcp") ? "an MCP server" : word === "oauth" ? "an OAuth sign-in" : word === "api key" ? "an API key" : `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`);
  return { outsideFiles: [...outside].sort(), accounts: [...accounts].sort() };
}

/** One printable line: control characters and line breaks become spaces, whitespace collapsed, capped. */
export function oneLineText(value: string, max = 300): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** A recorded source link that is safe to show: https only, no user info, query or fragment, on one line. */
export function safeSourceUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(oneLineText(raw, 2000));
    if (u.protocol !== "https:") return null;
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return oneLineText(u.toString(), 500) || null;
  } catch {
    return null;
  }
}

/** A recorded commit reference that is safe to show on one line. */
export function safeSourceRef(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return oneLineText(raw, 120) || null;
}

/** One plain line for the owner about what a skill leans on, or null. Each list names four, then counts the rest. */
export function needsLine(name: string, files: SkillFile[]): string | null {
  const n = skillNeeds(files);
  const few = (xs: string[]) => `${xs.slice(0, 4).join(", ")}${xs.length > 4 ? ` and ${xs.length - 4} more` : ""}`;
  const parts = [
    ...(n.outsideFiles.length ? [`its steps use files that aren't in its folder (${few(n.outsideFiles)}), so those steps will fail`] : []),
    ...(n.accounts.length ? [`it needs an outside account or key (${few(n.accounts)})`] : []),
  ];
  return parts.length ? `Check ${name} before agents use it: ${parts.join("; ")}.` : null;
}

/** A safe relative path inside the skill folder, or null. */
export function cleanPath(p: string) {
  // Only printable ASCII: no control characters (a newline in a name would write lines into the review task),
  // no lookalike letters or spaces that aren't ordinary ones. Simpler than guessing which non-ASCII is safe.
  if (/[^\x20-\x7e]/.test(p)) return null;
  const parts = p.replace(/\\/g, "/").split("/").filter((x) => x && x !== ".");
  // `__proto__` is refused as a name: no skill file needs it, and it is the one key that behaves differently in a plain object (BOS-3827).
  if (!parts.length || parts.some((x) => x === ".." || x === "__proto__" || x.includes("\0") || x !== x.trim())) return null;
  return parts.join("/");
}

/**
 * Checks a folder's files and finds its SKILL.md. Files may sit under one top folder (as a
 * zip or a dropped folder gives them); that folder becomes the default name.
 */
export function normalise(files: SkillFile[], opts: { skipSizeLimits?: boolean } = {}): { files: SkillFile[]; folder: string | null; bytes: number } {
  if (!files.length) throw new SkillError(400, "There are no files.");
  // `skipSizeLimits`: the caller checks the count and the size itself, together with its own limits, so a refusal names every limit broken (BOS-3827).
  if (!opts.skipSizeLimits && files.length > LIMITS.files) throw new SkillError(400, `A skill can have at most ${LIMITS.files} files.`);
  const clean = files.map((f) => {
    const path = cleanPath(f.path);
    if (!path) throw new SkillError(400, `"${f.path}" isn't a path inside the skill's folder.`);
    return { path, content: f.content };
  });
  let folder: string | null = null;
  if (!clean.some((f) => f.path === "SKILL.md")) {
    const tops = new Set(clean.map((f) => f.path.split("/")[0]));
    const [top] = [...tops];
    if (tops.size === 1 && clean.some((f) => f.path === `${top}/SKILL.md`)) {
      folder = top!;
      for (const f of clean) f.path = f.path.slice(top!.length + 1);
    } else {
      throw new SkillError(400, "A skill needs a SKILL.md at the top of its folder.");
    }
  }
  // not state: a local used only while checking this one folder, discarded when it returns.
  const seen = new Set<string>();
  for (const f of clean) {
    const key = f.path.toLowerCase();
    if (seen.has(key)) throw new SkillError(400, `"${f.path}" appears more than once in the skill. Each file may be listed once.`);
    seen.add(key);
  }
  const bytes = clean.reduce((n, f) => n + unb64(f.content).length, 0);
  if (!opts.skipSizeLimits && bytes > LIMITS.bytes) throw new SkillError(400, `A skill can be at most ${LIMITS.bytes / 1024 / 1024} MB.`);
  clean.sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));
  return { files: clean, folder, bytes };
}

/** github.com/<owner>/<repo>[/tree|blob/<ref>/<path>], with the ref taken as one segment. */
export function parseGitHub(url: string): { owner: string; repo: string; ref: string | null; path: string } | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)((?:\/[^?#]*)?))?\/?(?:[?#].*)?$/.exec(url.trim());
  if (!m) return null;
  let path = (m[4] ?? "").replace(/^\/+|\/+$/g, "");
  if (path.endsWith("SKILL.md")) path = path.slice(0, -"SKILL.md".length).replace(/\/+$/, "");
  return { owner: m[1]!, repo: m[2]!, ref: m[3] ?? null, path };
}

/** The name a fetched skill will have: its frontmatter name, else its folder. */
export const skillNameOf = (f: { folder: string; files: SkillFile[] }) => skillName(parseSkillMd(Buffer.from(f.files.find((x) => x.path === "SKILL.md")!.content, "base64").toString("utf8")).name ?? f.folder);

const realLookup = async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address);

/** A lookup as undici's connector calls it: every address, or an error and none. */
export type ConnectLookup = (name: string, opts: unknown, cb: (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void) => void;

/**
 * BOS-3662: the connect lookup a skill download uses. It answers only with the addresses the guard already
 * checked (`addresses`), never a fresh DNS answer, and refuses the connection if any of them is private — so
 * a host that answers public then private can't send the download to the second address.
 */
export function guardLookup(host: string, addresses: () => Promise<string[]>): ConnectLookup {
  return (_name, _opts, cb) => {
    void addresses().then(
      (addrs) => {
        const family = (a: string) => (isIP(a) === 6 ? 6 : 4);
        if (!addrs.length || addrs.some(isPrivateAddress)) {
          cb(Object.assign(new Error(`${host.replace(/^\[|\]$/g, "")} isn't a public address`), { code: "ENOTFOUND" }), []);
          return;
        }
        cb(null, addrs.map((address) => ({ address, family: family(address) })));
      },
      (err) => cb(err as NodeJS.ErrnoException, []),
    );
  };
}

/** The only hosts the company's git token is ever sent to (BOS-1891), matched exactly per request, so a redirect elsewhere goes without it. */
const TOKEN_HOSTS = new Set(["github.com", "api.github.com", "raw.githubusercontent.com"]);

/** Who a fetch is for: the company whose GIT_TOKEN may be used, and the agent run asking, if any (its per-agent grant limits apply). */
export type FetchScope = { companyId?: string; runId?: string };

/**
 * One import's use of the token, resolved fresh per import (never cached, so a token added or rotated in Settings →
 * Secrets counts on the next import). `refused` is set when GitHub answers 401: the token is dropped for the rest of
 * the import so public links still work, and a later 404 can say the token was the problem.
 */
type Auth = { companyId?: string; token: string | null; had: boolean; refused: boolean };

/** How long a source's answer is kept before GitHub is asked again (BOS-2410). */
export const UPSTREAM_TTL_MS = 6 * 60 * 60 * 1000;
export type UpstreamResult = { status: "current" | "unchecked" } | { status: "newer"; commit: string; date: string | null } | { status: "error"; reason: string; code?: number; rateLimited?: true };
/** A temporary GitHub rate limit is not a fault in the skill: keep the last answer and try again after the limit. */
export const isUpstreamRateLimited = (r: UpstreamResult | undefined): r is { status: "error"; reason: string; code?: number; rateLimited: true } => r?.status === "error" && r.rateLimited === true;

const ADD_TOKEN ="add a git token that can read it: Settings → Secrets, a GIT_TOKEN granted to this company";

// Built-in skills (BOS-2631): Boss Man ships them, so every company's library has them without a
// proposal or a security review (they are reviewed once, as part of Boss Man). A fixed updatedAt
// keeps a redeploy from churning the rows; only a text change replaces one.
const BUILTIN_AT = new Date("2026-11-26T00:00:00.000Z");

/**
 * Adds every built-in skill a company doesn't have yet, and gives each to that company's agents on
 * the matching hire template (the product manager). Never touches a skill already in the library
 * under the same name, so an owner's install or edit wins, and never re-gives one: once the row is
 * there a `take` is final until a CEO gives it again. Safe to call on every list, give and run.
 */
export async function seedBuiltins(db: Db, companyId: string) {
  const have = await db.select({ name: skills.name }).from(skills).where(and(eq(skills.companyId, companyId), inArray(skills.name, BUILTIN_SKILLS.map((s) => s.name))));
  const present = new Set(have.map((r) => r.name));
  // BOS-3259: a skill gated on a purpose toggle (the code lesson skills, the homelab skills) joins the library only
  // when the company has that toggle on, so a documents company's library isn't filled with code habits. A CEO can
  // still give one by name (ensureBuiltin), which adds it on demand.
  const toggles = togglesOf((await readPurpose(db, companyId))?.toggles);
  const missing = BUILTIN_SKILLS.filter((s) => !present.has(s.name) && skillAllowed(s, toggles));
  if (!missing.length) return;
  const sizeOf = (s: BuiltinSkill) => s.files.reduce((n, f) => n + Buffer.from(f.content, "base64").length, 0);
  await db
    .insert(skills)
    .values(missing.map((s) => ({ companyId, name: s.name, description: s.description, source: "builtin" as const, files: s.files, sizeBytes: sizeOf(s), updatedAt: BUILTIN_AT })))
    .onConflictDoNothing({ target: [skills.companyId, skills.name] });
  await giveBuiltinsToTemplates(db, companyId, missing.map((s) => s.name));
}

/** Adds one built-in to a company on demand (e.g. a CEO gives it), if it isn't there yet. */
export async function ensureBuiltin(db: Db, companyId: string, name: string) {
  const skill = builtinSkill(name);
  if (!skill) return false;
  const [have] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, name)));
  if (have) return true;
  const sizeBytes = skill.files.reduce((n, f) => n + Buffer.from(f.content, "base64").length, 0);
  await db
    .insert(skills)
    .values({ companyId, name: skill.name, description: skill.description, source: "builtin", files: skill.files, sizeBytes, updatedAt: BUILTIN_AT })
    .onConflictDoNothing({ target: [skills.companyId, skills.name] });
  await giveBuiltinsToTemplates(db, companyId, [name]);
  return true;
}

/**
 * Gives the named built-ins to each agent on the matching hire template. Only seeded built-ins reach
 * here, so a skill an agent was told to drop (take()) is not re-given: its row already existed.
 */
async function giveBuiltinsToTemplates(db: Db, companyId: string, names: string[]) {
  for (const name of names) {
    const skill = builtinSkill(name);
    // BOS-3259: a skill gated on a purpose toggle goes to new hires only; agents already hired are never given one.
    if (!skill || skill.when) continue;
    const templates = skillTemplates(skill);
    if (!templates.length) continue;
    const [row] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, name)));
    if (!row) continue;
    // The CEO is created with no template (its role is "ceo"), so the "ceo" template means the agent in that role.
    const holders = (await currentAgents(db, companyId)).filter((a) => templates.includes(a.template ?? "") || (templates.includes("ceo") && a.role === "ceo"));
    for (const a of holders) await db.insert(agentSkills).values({ agentId: a.id, skillId: row.id, assignedByAgentId: null }).onConflictDoNothing();
  }
}

/**
 * Gives a newly hired agent its template's built-in skills, whether the hire came from the proposal card,
 * the team plan or the owner's direct route (BOS-2631 review): built-ins belong to the template, not to
 * the hire path, so a product manager hired anywhere gets them before its first run. Seeding their rows
 * first means it works in a company whose library was never seeded (and doesn't re-give a skill the
 * agent's template no longer lists).
 */
export async function giveBuiltinsToAgent(db: Db, companyId: string, agentId: string, template: string | null | undefined) {
  if (!template) return;
  // BOS-3259: the company's purpose toggles decide which gated skills (code lessons, homelab) a new hire starts with.
  const toggles = togglesOf((await readPurpose(db, companyId))?.toggles);
  for (const skill of BUILTIN_SKILLS) {
    if (!skillTemplates(skill).includes(template) || !skillAllowed(skill, toggles)) continue;
    // Seeding is per matching skill, not the whole built-in set: hiring an engineer must not pull the
    // product manager's skills into the company's library.
    if (!(await ensureBuiltin(db, companyId, skill.name))) continue;
    const [row] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, skill.name)));
    if (!row) continue;
    await db.insert(agentSkills).values({ agentId, skillId: row.id, assignedByAgentId: null }).onConflictDoNothing();
  }
}

export function skillsService(
  db: Db,
  deps: {
    fetch?: typeof fetch;
    lookup?: (host: string) => Promise<string[]>;
    gitToken?: (companyId: string, runId?: string) => Promise<string | undefined>;
    onCall?: (event: GithubCallEvent) => Promise<void> | void;
    rateLimit?: Pick<GithubRateLimitGate, "active" | "record">;
    /** BOS-3614: told when the library changed, so skills that need attention reach the CEO. Never breaks the owner's action. */
    onLibraryChange?: (companyId: string, opts?: { upstream?: Record<string, UpstreamResult> }) => unknown;
    /** BOS-3614: persisted per-company last upstream check time, so a restart does not rescan every linked skill. */
    upstreamCheckedAt?: (companyId: string) => Promise<number | null>;
    markUpstreamChecked?: (companyId: string) => Promise<void>;
    log?: (message: string) => void;
    now?: () => Date;
  } = {},
) {
  const now = deps.now ?? (() => new Date());
  async function libraryChanged(companyId: string, opts?: { upstream?: Record<string, UpstreamResult> }) {
    if (!deps.onLibraryChange) return;
    try {
      await deps.onLibraryChange(companyId, opts);
    } catch (e) {
      deps.log?.(`skills needs-attention refresh failed for company ${companyId}: ${(e as Error).message}`);
    }
  }
  /** `url`: a link to another host doesn't read the secret at all (each read is an entry in the secrets' access log). */
  async function authFor(scope: FetchScope | undefined, url?: string): Promise<Auth> {
    const forGitHub = url === undefined || TOKEN_HOSTS.has(URL.canParse(url) ? new URL(url).hostname : "");
    const token = forGitHub && scope?.companyId && deps.gitToken ? ((await deps.gitToken(scope.companyId, scope.runId)) ?? null) : null;
    return { companyId: scope?.companyId, token, had: !!token, refused: false };
  }
  // A test that injects its own fetch never touches the network, so it needs no real DNS; production resolves every host.
  const lookup = deps.lookup ?? (deps.fetch ? undefined : realLookup);

  /**
   * BOS-3662: the guard and the download must see the same addresses. Each host is resolved once and kept for
   * 60 s; that same answer is what a connection may use, and only while every address in it is public.
   * BOS-3610: a failed DNS lookup is not a private answer. The old guard read both as "isn't a public address", so
   * one slow lookup among the hundreds a big skill makes refused a real public host. A lookup that fails is tried
   * again (up to 3 times); one that still fails stays refused (fail closed), but says so.
   */
  type HostVerdict = { ok: true } | { ok: false; why: "private"; address: string } | { ok: false; why: "lookup"; code: string };
  // Only an answer with every address public is kept, never a refusal or a failure, so a fixed DNS answer counts at once.
  // shortcut: one entry per distinct public host a skill link or redirect named, cleared past 200 entries; lost on restart, harmless because a fresh process just resolves each host again (BOS-3662).
  const hostCache = new Map<string, { at: number; addrs: string[] }>();
  const HOST_TTL_MS = 60_000;
  const LOOKUP_TRIES = 3;
  const NO_RETRY = new Set(["ENOTFOUND", "ENODATA"]);
  const codeOf = (e: unknown) => String((e as { code?: unknown }).code ?? (e instanceof Error ? e.message : "error")).slice(0, 40);

  /** The host's addresses, from the 60 s answer if there is one; throws (with a `code`) when the lookup still fails after the tries. */
  async function publicAddresses(host: string): Promise<string[]> {
    const h = host.replace(/^\[|\]$/g, "");
    if (isIP(h)) return [h];
    if (!lookup) return [];
    const hit = hostCache.get(h);
    if (hit && Date.now() - hit.at < HOST_TTL_MS) return hit.addrs;
    let addrs: string[];
    for (let attempt = 1; ; attempt++) {
      try {
        addrs = await lookup(h);
        break;
      } catch (e) {
        if (attempt >= LOOKUP_TRIES || NO_RETRY.has(codeOf(e))) throw Object.assign(new Error(`lookup of ${h} failed`), { code: codeOf(e) });
        await new Promise((r) => setTimeout(r, 200 * attempt));
      }
    }
    if (addrs.length && !addrs.some(isPrivateAddress)) {
      if (hostCache.size >= 200) hostCache.clear();
      hostCache.set(h, { at: Date.now(), addrs });
    }
    return addrs;
  }

  /** Loopback, private, link-local and other addresses a public skill link has no business on; names the first one found. */
  async function checkHost(host: string): Promise<HostVerdict> {
    // No lookup means a test injected its own fetch (no real DNS): the address check is skipped, as before.
    if (!lookup && !isIP(host.replace(/^\[|\]$/g, ""))) return { ok: true };
    let addrs: string[];
    try {
      addrs = await publicAddresses(host);
    } catch (e) {
      return { ok: false, why: "lookup", code: codeOf(e) };
    }
    // An empty answer is refused too: a host with no address has nothing to prove it public.
    if (!addrs.length) return { ok: false, why: "private", address: "" };
    const bad = addrs.find(isPrivateAddress);
    return bad !== undefined ? { ok: false, why: "private", address: bad } : { ok: true };
  }

  /**
   * The dispatcher a download uses: its connect lookup answers only from the addresses the guard checked, and
   * refuses the connection when any of them is private, so a second DNS answer can't steer it elsewhere.
   */
  function guardDispatcher(host: string) {
    const h = host.replace(/^\[|\]$/g, "");
    return new Agent({ connect: { lookup: guardLookup(h, () => publicAddresses(h)) } as unknown as Record<string, unknown> });
  }

  /** Fetches an https address: no private hosts (also after each redirect), redirects followed by hand, and the body read with a cap. */
  async function fetchOk(url: string, as: "json" | "bytes", maxBytes = LIMITS.bytes, auth?: Auth, signal?: AbortSignal) {
    // Without an injected fetch, downloads go through undici so the connection is pinned to the checked address.
    const doFetch = deps.fetch ?? (undiciFetch as unknown as typeof fetch);
    const agents: Agent[] = [];
    try {
      return await fetchHops(url, as, maxBytes, auth, doFetch, agents, signal);
    } finally {
      for (const a of agents) await a.close().catch(() => {});
    }
  }

  async function fetchHops(url: string, as: "json" | "bytes", maxBytes: number, auth: Auth | undefined, doFetch: typeof fetch, agents: Agent[], outerSignal?: AbortSignal): Promise<unknown> {
    let res: Response | undefined;
    let at = url;
    for (let hop = 0; hop <= 5; hop++) {
      if (outerSignal?.aborted) throw new SkillError(504, "The request timed out.");
      const u = new URL(at);
      if (u.protocol !== "https:") throw new SkillError(400, "Only https links are supported.");
      const verdict = await checkHost(u.hostname);
      if (!verdict.ok && verdict.why === "private") {
        const literal = isIP(u.hostname.replace(/^\[|\]$/g, ""));
        throw new SkillError(400, `${u.host} isn't a public address${literal || !verdict.address ? "" : ` (it resolves to ${verdict.address}, a private or reserved address; a DNS proxy that answers with made-up addresses can cause this)`}; skill links must point to the public internet.`);
      }
      if (!verdict.ok) throw new SkillError(502, NO_RETRY.has(verdict.code) ? `${u.host} has no address (${verdict.code}); check the link.` : `Couldn't look up ${u.host} (${verdict.code}), so it wasn't fetched. That is a DNS problem on this server, not the link; try again in a minute.`);
      // Checked on every hop: a redirect to any other host (codeload, a CDN, anyone's server) goes without the token.
      const isGithubHost = TOKEN_HOSTS.has(u.hostname);
      const token = auth?.token && isGithubHost && !u.port ? auth.token : null;
      const ghRepo = isGithubHost ? githubRepoFromUrl(at) : null;
      if (ghRepo && deps.rateLimit) {
        const held = await deps.rateLimit.active(ghRepo).catch(() => null);
        if (held) {
          const untilText = `${held.until.slice(0, 16).replace("T", " ")} UTC`;
          throw new SkillError(429, `GitHub is rate-limiting requests to ${held.repo} until ${untilText}. Try again after that.`);
        }
      }
      const headers: Record<string, string> = { "user-agent": "Boss-Man", accept: as === "json" ? "application/vnd.github+json" : "*/*", ...(token ? { authorization: `Bearer ${token}` } : {}) };
      // The connection may only use the addresses checked above, even if DNS answers again.
      let dispatcher: Agent | undefined;
      if (!deps.fetch) {
        dispatcher = guardDispatcher(u.hostname);
        agents.push(dispatcher);
      }
      const reqSignal = outerSignal ? AbortSignal.any([AbortSignal.timeout(20_000), outerSignal]) : AbortSignal.timeout(20_000);
      try {
        res = await doFetch(at, { headers, signal: reqSignal, redirect: "manual", ...(dispatcher ? { dispatcher } : {}) } as RequestInit);
      } catch {
        if (outerSignal?.aborted) throw new SkillError(504, "The request timed out.");
        throw new SkillError(502, `Couldn't reach ${u.host}.`);
      }
      if (token && res.status === 401) {
        if (deps.onCall && auth?.companyId && TOKEN_HOSTS.has(u.hostname)) {
          await Promise.resolve(deps.onCall({ companyId: auth.companyId, projectId: null, tokenName: "GIT_TOKEN", kind: "read", result: "refused" })).catch(() => undefined);
        }
        // Expired or revoked: carry on without it (public links keep working); a later 404 says why.
        auth!.token = null;
        auth!.refused = true;
        await res.body?.cancel().catch(() => {});
        res = undefined;
        hop--;
        continue;
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        at = new URL(res.headers.get("location")!, at).toString();
        await res.body?.cancel().catch(() => {});
        res = undefined;
        continue;
      }
      let errMsg = "";
      if (isGithubHost && (res.status === 429 || res.status === 403)) {
        const raw = await res.text().catch(() => "");
        try {
          const parsed = raw ? (JSON.parse(raw) as { message?: unknown }) : null;
          errMsg = typeof parsed?.message === "string" ? parsed.message : raw.slice(0, 200);
        } catch {
          errMsg = raw.slice(0, 200);
        }
      }
      const ghResult = isGithubHost
        ? classifyGithubHttpResult(res.status, { headers: res.headers, message: errMsg, okStatuses: [404] })
        : null;
      if (deps.onCall && auth?.companyId && isGithubHost && ghResult) {
        await Promise.resolve(deps.onCall({
          companyId: auth.companyId,
          projectId: null,
          tokenName: token ? "GIT_TOKEN" : "anonymous",
          kind: "read",
          result: ghResult,
        })).catch(() => undefined);
      }
      if (isGithubHost && ghResult === "rate_limited") {
        const until = parseGithubRateLimitUntil(res.headers, now());
        if (deps.rateLimit && ghRepo) {
          await deps.rateLimit.record({
            repo: ghRepo,
            companyId: auth?.companyId ?? null,
            projectId: null,
            tokenName: token ? "GIT_TOKEN" : "anonymous",
            until,
            status: res.status,
            said: errMsg,
          }).catch(() => undefined);
        }
        const untilText = `${until.toISOString().slice(0, 16).replace("T", " ")} UTC`;
        throw new SkillError(429, `GitHub is rate-limiting requests from this server until ${untilText}. Try again after that.${auth?.token ? "" : " A git token in Settings → Secrets (GIT_TOKEN) raises GitHub's limit."}`);
      }
      break;
    }
    if (!res) throw new SkillError(502, "Too many redirects.");
    const host = new URL(at).host;
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      if (auth?.refused) throw new SkillError(404, "GitHub refused the company's git token (it may have expired or been revoked), and without it nothing is visible at that link. Replace it: Settings → Secrets, find GIT_TOKEN and press Rotate.");
      if (auth?.token) throw new SkillError(404, "Nothing found at that link, or the company's git token can't read that repository: give the token Contents: Read-only on it (GitHub → Settings → Developer settings → Personal access tokens), or check the link.");
      throw new SkillError(404, `Nothing found at that link. If it's a private repository, ${ADD_TOKEN}.`);
    }
    // Non-GitHub host rate limit fallback (GitHub hosts are handled and recorded above).
    if (res.status === 429 || (res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")))) {
      await res.body?.cancel().catch(() => {});
      throw new SkillError(429, `GitHub is rate-limiting requests from this server. Try again in an hour.${auth?.token ? "" : " A git token in Settings → Secrets (GIT_TOKEN) raises GitHub's limit."}`);
    }
    if (res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new SkillError(400, auth?.token ? "GitHub won't let the company's git token read that repository: give the token Contents: Read-only on it, or replace it in Settings → Secrets." : `${host} refused the request. If it's a private repository, ${ADD_TOKEN}.`);
    }
    if (!res.ok) throw new SkillError(502, `${host} answered ${res.status}.`);
    const tooBig = new SkillError(400, `That file is over ${Math.round(maxBytes / 1024 / 1024) || maxBytes / 1024 / 1024} MB.`);
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw tooBig;
    const chunks: Buffer[] = [];
    let n = 0;
    if (res.body) {
      for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
        n += c.length;
        if (n > maxBytes) {
          await res.body.cancel().catch(() => {});
          throw tooBig;
        }
        chunks.push(Buffer.from(c));
      }
    }
    const body = Buffer.concat(chunks);
    if (as !== "json") return body;
    try {
      return JSON.parse(body.toString("utf8")) as unknown;
    } catch {
      throw new SkillError(502, `${host} sent a reply Boss Man couldn't read.`);
    }
  }

  /**
   * `emptyOk`: only the Write form (whose empty-body save the owner confirms) and a proposal's install (checked when it
   * was proposed, and the owner has decided) may store a SKILL.md with no instructions; every import is refused (BOS-3613).
   */
  async function save(companyId: string, input: { files: SkillFile[]; source: "written" | "link" | "upload" | "retro"; sourceUrl?: string | null; sourceRef?: string | null; name?: string | null; replaceId?: string | null; pack?: string | null; packUrl?: string | null; emptyOk?: boolean; /** A batch import reports once after all its saves. */ skipAttention?: boolean }) {
    const n = normalise(input.files);
    if (!input.emptyOk) requireInstructions(n.files, n.folder ? `${n.folder}/SKILL.md` : "SKILL.md");
    const md = parseSkillMd(unb64(n.files[0]!.content).toString("utf8"));
    const name = skillName(input.name ?? md.name ?? n.folder ?? "");
    if (!NAME.test(name)) throw new SkillError(400, "A skill's name can only have lower-case letters, digits and hyphens.");
    const description = (md.description ?? "").slice(0, 1024);
    if (!description) throw new SkillError(400, "SKILL.md needs a description saying what the skill does and when to use it.");
    const values = { name, description, source: input.source, sourceUrl: input.sourceUrl ?? null, sourceRef: input.sourceRef ?? null, ...(input.pack !== undefined ? { pack: input.pack, packUrl: input.packUrl ?? null } : {}), files: n.files, sizeBytes: n.bytes, updatedAt: new Date() };
    const [clash] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, name)));
    if (clash && clash.id !== input.replaceId) throw new SkillError(409, `There's already a skill called ${name}.`);
    if (input.replaceId) {
      const [existing] = await db.select({ source: skills.source }).from(skills).where(and(eq(skills.id, input.replaceId), eq(skills.companyId, companyId)));
      // A built-in is Boss Man's reviewed text; an edit (save or the API's replace) must not relabel it (BOS-2631 security review).
      if (existing?.source === "builtin") throw new SkillError(400, "This skill is built in to Boss Man, so its text can't be edited here.");
      const [s] = await db.update(skills).set(values).where(and(eq(skills.id, input.replaceId), eq(skills.companyId, companyId))).returning();
      if (!s) throw new SkillError(404, "No such skill.");
      if (!input.skipAttention) await libraryChanged(companyId);
      return s;
    }
    const [s] = await db.insert(skills).values({ companyId, ...values }).returning();
    if (!input.skipAttention) await libraryChanged(companyId);
    return s!;
  }

  /** Reads every skill under a GitHub link, pinned to the commit the link points at now. */
  /**
   * `cache`: one import that reads many skills of the same repository (a company package's pointers, BOS-3613) passes a
   * map so each repository's commit and tree are asked for once: GitHub allows 60 API calls an hour without a token.
   * `opts.exactDir`: read only the skill sitting directly at `gh.path` (including `""` for a repo-root SKILL.md), never
   * discovering or downloading nested skills in the rest of the repository.
   */
  async function readGitHub(url: string, at?: string, scope?: FetchScope, cache?: Map<string, Promise<unknown>>, opts?: { exactDir?: boolean; signal?: AbortSignal }) {
    const gh = parseGitHub(url);
    if (!gh) return null;
    const auth = await authFor(scope);
    const signal = opts?.signal;
    const api = `https://api.github.com/repos/${gh.owner}/${gh.repo}`;
    const once = <T,>(key: string, load: () => Promise<T>): Promise<T> => {
      if (!cache) return load();
      if (!cache.has(key)) cache.set(key, load());
      return cache.get(key) as Promise<T>;
    };
    const ref = gh.ref ?? (await once(`${api}#default`, async () => ((await fetchOk(api, "json", LIMITS.bytes, auth, signal)) as { default_branch: string }).default_branch));
    const commit = at ?? (await once(`${api}@${ref}`, async () => ((await fetchOk(`${api}/commits/${encodeURIComponent(ref)}`, "json", LIMITS.bytes, auth, signal)) as { sha: string }).sha));
    const tree = await once(`${api}^${commit}`, async () => (await fetchOk(`${api}/git/trees/${commit}?recursive=1`, "json", LIMITS.bytes, auth, signal)) as { tree: Array<{ path: string; type: string; size?: number }>; truncated?: boolean });
    const under = (p: string) => !gh.path || p === gh.path || p.startsWith(`${gh.path}/`);
    const all = tree.tree.filter((e) => e.type === "blob" && (e.path === "SKILL.md" || e.path.endsWith("/SKILL.md"))).map((e) => e.path.slice(0, -"SKILL.md".length).replace(/\/$/, ""));
    const isClaude = (d: string) => /(^|\/)\.claude\/skills\/[^/]+$/.test(d);
    let dirs = opts?.exactDir ? all.filter((d) => d === gh.path) : all.filter((d) => under(`${d ? `${d}/` : ""}SKILL.md`));
    if (!dirs.length) {
      // Point at where the repository's skills really are, Claude Code's copies first.
      const elsewhere = [...all.filter(isClaude), ...all.filter((d) => !isClaude(d))].slice(0, 5);
      throw new SkillError(
        404,
        elsewhere.length
          ? `There's no SKILL.md ${gh.path ? `in ${gh.path}/` : "in that repository"}. This repository has skills in: ${elsewhere.map((d) => d || "the top folder").join(", ")}. Link to one of those, e.g. https://github.com/${gh.owner}/${gh.repo}/tree/${ref}/${elsewhere[0]}`
          : "There's no SKILL.md in that repository.",
      );
    }
    // Repositories that ship a copy of each skill per tool (.claude, .cursor, .codex, …): take
    // Claude Code's copies when there are any, and one skill per folder name.
    const claude = dirs.filter(isClaude);
    if (claude.length && claude.length < dirs.length) dirs = claude;
    const seen = new Set<string>();
    dirs = dirs.filter((d) => {
      const name = d.split("/").at(-1) || gh.repo;
      return seen.has(name) ? false : (seen.add(name), true);
    });
    if (dirs.length > LIMITS.skillsPerLink) throw new SkillError(400, `That link holds ${dirs.length} skills; link to a folder with at most ${LIMITS.skillsPerLink}.`);
    const found: Array<{ folder: string; files: SkillFile[]; url: string }> = [];
    for (const dir of dirs) {
      // A skill's files are everything in its folder, except other skills nested inside it.
      const nested = all.filter((d) => d !== dir && (dir === "" || d.startsWith(`${dir}/`)));
      const blobs = tree.tree.filter((e) => e.type === "blob" && (dir === "" || e.path.startsWith(`${dir}/`)) && !nested.some((d) => e.path.startsWith(`${d}/`)));
      if (blobs.length > LIMITS.files) throw new SkillError(400, `${dir || "That skill"} has ${blobs.length} files; a skill can have at most ${LIMITS.files}.`);
      if (blobs.reduce((n, b) => n + (b.size ?? 0), 0) > LIMITS.bytes) throw new SkillError(400, `${dir || "That skill"} is over ${LIMITS.bytes / 1024 / 1024} MB.`);
      const files: SkillFile[] = [];
      // Eight downloads at a time: big skills have hundreds of files.
      for (let i = 0; i < blobs.length; i += 8) {
        const batch = await Promise.all(blobs.slice(i, i + 8).map((b) => fetchOk(`https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${commit}/${b.path.split("/").map(encodeURIComponent).join("/")}`, "bytes", LIMITS.bytes, auth, signal) as Promise<Buffer>));
        batch.forEach((bytes, j) => files.push({ path: dir ? blobs[i + j]!.path.slice(dir.length + 1) : blobs[i + j]!.path, content: bytes.toString("base64") }));
      }
      found.push({ folder: dir.split("/").at(-1) || gh.repo, files, url: `https://github.com/${gh.owner}/${gh.repo}/tree/${ref}${dir ? `/${dir}` : ""}` });
    }
    return { commit, found };
  }

  /** Refuses when giving the skill would take an agent over its skills allowance. */
  async function fits(agentIds: string[], skillId: string) {
    const [s] = await db.select({ size: skills.sizeBytes }).from(skills).where(eq(skills.id, skillId));
    for (const agentId of agentIds) {
      const held = await db.select({ size: skills.sizeBytes, id: skills.id }).from(agentSkills).innerJoin(skills, eq(skills.id, agentSkills.skillId)).where(eq(agentSkills.agentId, agentId));
      const total = held.filter((h) => h.id !== skillId).reduce((n, h) => n + h.size, 0) + (s?.size ?? 0);
      if (total > LIMITS.perAgentBytes) throw new SkillError(400, `An agent's skills can be at most ${LIMITS.perAgentBytes / 1024 / 1024} MB in all; take another skill away first.`);
    }
  }

  // lost on restart, harmless because it only means one more GitHub call; no file or row depends on it (BOS-2410).
  const upstreamCache = new Map<string, { at: number; result: UpstreamResult }>();

  /** The latest commit that touched a skill's folder, on the source's branch and as of the pinned commit. Read-only. */
  async function checkUpstream(companyId: string, s: { sourceUrl: string; sourceRef: string }): Promise<UpstreamResult> {
    const gh = parseGitHub(s.sourceUrl);
    if (!gh) return { status: "unchecked" };
    const key = `${companyId}|${s.sourceUrl}|${s.sourceRef}`;
    const hit = upstreamCache.get(key);
    if (hit && Date.now() - hit.at < UPSTREAM_TTL_MS) return hit.result;
    let result: UpstreamResult;
    try {
      const auth = await authFor({ companyId });
      const api = `https://api.github.com/repos/${gh.owner}/${gh.repo}/commits`;
      const last = async (sha: string | null) => {
        const q = `per_page=1${sha ? `&sha=${encodeURIComponent(sha)}` : ""}${gh.path ? `&path=${encodeURIComponent(gh.path)}` : ""}`;
        const rows = (await fetchOk(`${api}?${q}`, "json", LIMITS.bytes, auth)) as Array<{ sha: string; commit?: { committer?: { date?: string }; author?: { date?: string } } }>;
        return rows[0] ?? null;
      };
      const latest = await last(gh.ref);
      if (!latest) throw new SkillError(404, "Nothing found at that link any more.");
      // The pin is the repository's head when the skill was added, so compare the folder's last commit then and now.
      const pinned = latest.sha === s.sourceRef ? latest : await last(s.sourceRef);
      result = pinned && pinned.sha === latest.sha ? { status: "current" } : { status: "newer", commit: latest.sha, date: latest.commit?.committer?.date ?? latest.commit?.author?.date ?? null };
    } catch (e) {
      result = e instanceof SkillError ? { status: "error", reason: e.message, code: e.status, ...(e.status === 429 ? { rateLimited: true as const } : {}) } : { status: "error", reason: "GitHub didn't answer." };
    }
    // A rate limit is temporary and carries a clock time in its message: never cache it, so the skill is retried
    // after the limit ends (and a real error keeps its stable code instead of a changing sentence).
    if (!isUpstreamRateLimited(result)) upstreamCache.set(key, { at: Date.now(), result });
    return result;
  }

  return {
    /** Tells the needs-attention tracker that the library changed (BOS-3614); for callers that batched their writes. */
    async refreshAttention(companyId: string) {
      await libraryChanged(companyId);
    },
    /** BOS-3614: the background check that reaches the CEO with the owner away: active companies with linked skills, at most once per 6 hours each. */
    async upstreamAll(): Promise<{ companies: number; failed: number }> {
      const rows = await db
        .selectDistinct({ companyId: skills.companyId })
        .from(skills)
        .innerJoin(companies, eq(companies.id, skills.companyId))
        .where(and(eq(skills.source, "link"), eq(companies.paused, false)));
      let failed = 0;
      let checked = 0;
      for (const r of rows) {
        try {
          const last = await deps.upstreamCheckedAt?.(r.companyId);
          if (last !== null && last !== undefined && Date.now() - last < UPSTREAM_TTL_MS) continue;
          checked++;
          await this.upstream(r.companyId);
        } catch (e) {
          failed++;
          deps.log?.(`skills upstream check failed for company ${r.companyId}: ${(e as Error).message}`);
        }
      }
      return { companies: checked, failed };
    },
    /** For each skill added from a GitHub link: has its source moved on? Cached 6 hours per source; one bad source never fails the rest. */
    async upstream(companyId: string): Promise<Record<string, UpstreamResult>> {
      const rows = await db.select({ id: skills.id, sourceUrl: skills.sourceUrl, sourceRef: skills.sourceRef }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.source, "link")));
      const out: Record<string, UpstreamResult> = {};
      const sig = (r: UpstreamResult | undefined) => (!r ? "none" : r.status === "newer" ? `newer:${r.commit}:${r.date ?? ""}` : r.status === "error" ? `error:${r.code ?? ""}:${r.reason}` : r.status);
      let changed = false;
      let rateLimitedAny = false;
      for (const r of rows) {
        if (!r.sourceUrl || !r.sourceRef || !/^[0-9a-f]{40}$/.test(r.sourceRef)) continue;
        const prev = upstreamCache.get(`${companyId}|${r.sourceUrl}|${r.sourceRef}`)?.result;
        const res = await checkUpstream(companyId, { sourceUrl: r.sourceUrl, sourceRef: r.sourceRef });
        out[r.id] = res;
        if (isUpstreamRateLimited(res)) {
          rateLimitedAny = true;
          continue;
        }
        if (sig(prev) !== sig(res)) changed = true;
      }
      // Only on a real change, so the page's poll never re-wakes the CEO for a state it already reported.
      if (changed) await libraryChanged(companyId, { upstream: out });
      // Do not start the 6-hour clock while GitHub is rate-limiting: the next pass retries the skills it did not reach.
      if (!rateLimitedAny && deps.markUpstreamChecked) {
        try {
          await deps.markUpstreamChecked(companyId);
        } catch (e) {
          deps.log?.(`could not record the last skills upstream check for company ${companyId}: ${(e as Error).message}`);
        }
      }
      return out;
    },
    /** For the proposals flow: read a link, optionally at an exact commit (never re-resolving a branch). */
    readGitHub,
    /** For the proposals flow: the bytes at a non-GitHub link. */
    fetchBytes: async (url: string, scope?: FetchScope, signal?: AbortSignal) => fetchOk(url, "bytes", 1_000_000, await authFor(scope, url), signal) as Promise<Buffer>,
    save,

    async list(companyId: string) {
      await seedBuiltins(db, companyId);
      const rows = await db
        .select({ id: skills.id, name: skills.name, description: skills.description, source: skills.source, sourceUrl: skills.sourceUrl, sourceRef: skills.sourceRef, pack: skills.pack, packUrl: skills.packUrl, sizeBytes: skills.sizeBytes, files: skills.files, requiresAddons: skills.requiresAddons, updatedAt: skills.updatedAt })
        .from(skills)
        .where(eq(skills.companyId, companyId))
        .orderBy(asc(skills.name));
      const held = rows.length
        ? await db
            .select({ skillId: agentSkills.skillId, agentId: agents.id, agent: agents.name })
            .from(agentSkills)
            .innerJoin(agents, eq(agents.id, agentSkills.agentId))
            .where(and(inArray(agentSkills.skillId, rows.map((r) => r.id)), notRetired()))
        : [];
      // A skill that came through a proposal was reviewed as the owner's rule requires, but only while
      // its bytes are still the exact bytes that review covered: an edit makes the reviewed mark stale.
      const installed = rows.length
        ? await db
            .select({ skillId: skillProposals.installedSkillId, bundleHash: skillProposals.bundleHash })
            .from(skillProposals)
            .where(inArray(skillProposals.installedSkillId, rows.map((r) => r.id)))
        : [];
      const reviewed = new Set(installed.filter((p) => p.skillId).map((p) => `${p.skillId}\0${p.bundleHash}`));
      return rows.map(({ files, ...r }) => {
        const instructions = skillInstructions(files);
        return { ...r, fileCount: files.length, hasInstructions: !instructions.empty, instructionsPath: instructions.path, instructionsUnreadable: instructions.unreadable, hasScripts: scriptFilesOf(files).length > 0, addedByOwner: !reviewed.has(`${r.id}\0${hashFiles(files).bundleHash}`), agents: held.filter((h) => h.skillId === r.id).map((h) => ({ id: h.agentId, name: h.agent })) };
      });
    },

    /** Skills of the owner's other companies, to add here instead of importing again. */
    async searchElsewhere(companyId: string, q: string) {
      const like = `%${q.trim().replace(/[\\%_]/g, "\\$&")}%`;
      return db
        .select({
          id: skills.id,
          name: skills.name,
          description: skills.description,
          companyName: companies.name,
          requiresAddons: skills.requiresAddons,
          fileCount: sql<number>`jsonb_array_length(${skills.files})::int`,
          hasScripts: sql<boolean>`exists (select 1 from jsonb_array_elements(${skills.files}) f where f->>'path' ~ '(^|/)scripts/|\\.(sh|py|js|mjs|ts|rb|ps1)$')`,
        })
        .from(skills)
        .innerJoin(companies, eq(companies.id, skills.companyId))
        .where(and(ne(skills.companyId, companyId), q.trim() ? or(ilike(skills.name, like), ilike(skills.description, like)) : undefined))
        .orderBy(asc(companies.name), asc(skills.name))
        .limit(50);
    },

    /** Copies a skill from another company: its files and details, not which agents hold it. */
    async copyFrom(companyId: string, skillId: string) {
      const [src] = await db.select().from(skills).where(eq(skills.id, skillId));
      if (!src) throw new SkillError(404, "No such skill.");
      if (src.companyId === companyId) throw new SkillError(400, "That skill is already in this company.");
      const [clash] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, src.name)));
      if (clash) throw new SkillError(409, `There's already a skill called ${src.name}.`);
      // BOS-3613: never copy a body-less skill (such as a legacy frontmatter-only row) into another company.
      requireInstructions(src.files, `${src.name}/SKILL.md`);
      // Not the pack: the copy is one skill, so a pack's update and give-all don't reach it.
      const { id: _id, companyId: _company, pack: _pack, packUrl: _packUrl, createdAt: _created, ...values } = src;
      const [s] = await db.insert(skills).values({ ...values, companyId, updatedAt: new Date() }).returning({ id: skills.id, name: skills.name });
      await libraryChanged(companyId);
      const note = needsLine(s!.name, src.files);
      return { ...s!, ...(note ? { notes: [note] } : {}) };
    },

    /** One skill with its files; text files are decoded for reading. */
    async get(companyId: string, id: string) {
      const [s] = await db.select().from(skills).where(and(eq(skills.id, id), eq(skills.companyId, companyId)));
      if (!s) throw new SkillError(404, "No such skill.");
      const held = await db.select({ id: agents.id, name: agents.name }).from(agentSkills).innerJoin(agents, eq(agents.id, agentSkills.agentId)).where(and(eq(agentSkills.skillId, id), notRetired()));
      return {
        ...s,
        agents: held,
        // The same fingerprint the reviewed mark and the log use, so a reader can pin exact bytes.
        bundleHash: hashFiles(s.files).bundleHash,
        hasScripts: scriptFilesOf(s.files).length > 0,
        instructions: skillInstructions(s.files),
        files: s.files.map((f) => {
          const bytes = unb64(f.content);
          const text = bytes.includes(0) ? null : bytes.toString("utf8");
          return { path: f.path, size: bytes.length, sha256: sha256(bytes), text };
        }),
      };
    },

    /** The runner add-ons a skill needs (docs/12); only add-ons Boss Man knows. */
    async setRequires(companyId: string, id: string, requires: string[]) {
      const unknown = requires.filter((r) => !addonById(r));
      if (unknown.length) throw new SkillError(400, `Unknown add-on: ${unknown.join(", ")}.`);
      const [s] = await db.update(skills).set({ requiresAddons: requires.length ? [...new Set(requires)] : null }).where(and(eq(skills.id, id), eq(skills.companyId, companyId))).returning({ id: skills.id });
      if (!s) throw new SkillError(404, "No such skill.");
    },

    /** A skill written in Boss Man: its SKILL.md is built from the form. */
    async write(companyId: string, input: { name: string; description: string; body: string; replaceId?: string | null; confirmEmptyBody?: boolean; /** "retro" marks a playbook a workflow retro made. */ source?: "written" | "retro" }) {
      const name = skillName(input.name);
      // An empty editor must never quietly wipe real instructions: the page asks first, then
      // sends confirmEmptyBody, so only an explicit answer replaces a body with nothing.
      if (input.replaceId && !input.body.trim() && !input.confirmEmptyBody) {
        const [old] = await db.select({ files: skills.files }).from(skills).where(and(eq(skills.id, input.replaceId), eq(skills.companyId, companyId)));
        const before = old ? skillInstructions(old.files) : null;
        if (before?.body || before?.unreadable) throw new SkillError(409, "This skill has instructions. Saving an empty Instructions box would delete them; confirm the change to remove them.");
      }
      const md = skillMarkdown(input);
      return save(companyId, { files: [{ path: "SKILL.md", content: b64(md) }], source: input.source ?? "written", name, replaceId: input.replaceId, emptyOk: true });
    },

    async upload(companyId: string, files: SkillFile[], name?: string | null) {
      return save(companyId, { files, source: "upload", name });
    },

    /**
     * Adds every skill under a GitHub link (or a link straight to one SKILL.md file). In a link with several skills, one
     * whose SKILL.md has no instructions is left out and named in `skipped` (BOS-3613); a link whose every skill is
     * empty is refused, naming the files.
     */
    async fromLink(companyId: string, url: string) {
      if (!/^https:\/\//.test(url)) throw new SkillError(400, "Give an https link to a GitHub repository, folder or SKILL.md.");
      const gh = await readGitHub(url, undefined, { companyId });
      if (gh) {
        const skipped: string[] = [];
        const found = gh.found.filter((f) => {
          const why = noInstructionsReason(f.files, `${f.folder}/SKILL.md`);
          if (why) skipped.push(why);
          return !why;
        });
        if (!found.length) throw new SkillError(400, skipped.join(" "));
        // Several skills from one link are a pack, given and updated together (e.g. obra/superpowers).
        const p = parseGitHub(url)!;
        const pack = found.length > 1 ? `${p.owner}/${p.repo}` : null;
        const [taken] = pack ? await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.pack, pack))) : [];
        if (taken) throw new SkillError(409, `The ${pack} pack is already in the library; check it for updates instead.`);
        const names = found.map((f) => skillNameOf(f));
        const clashes = names.length ? await db.select({ name: skills.name }).from(skills).where(and(eq(skills.companyId, companyId), inArray(skills.name, names))) : [];
        if (clashes.length) throw new SkillError(409, `There's already a skill called ${clashes.map((c) => c.name).join(", ")}.`);
        const added = [];
        for (const f of found) added.push(await save(companyId, { files: f.files, source: "link", sourceUrl: f.url, sourceRef: gh.commit, name: skillNameOf(f), pack, packUrl: pack ? url : null, skipAttention: true }));
        await libraryChanged(companyId);
        return { added, skipped };
      }
      // Anything else must be a single SKILL.md file.
      const bytes = (await fetchOk(url, "bytes", LIMITS.bytes, await authFor({ companyId }, url))) as Buffer;
      // Nothing versions a plain link, so it is pinned by its content: a later check can tell if it changed.
      const added = await save(companyId, { files: [{ path: "SKILL.md", content: bytes.toString("base64") }], source: "link", sourceUrl: url, sourceRef: `sha256:${sha256(bytes)}`, skipAttention: true });
      await libraryChanged(companyId);
      return { added: [added], skipped: [] as string[] };
    },

    // No refresh here: a new version of a skill goes through a proposal (services/skill-proposals.ts), so it is reviewed and the owner decides.

    /**
     * Takes a skill out of the library (BOS-3616). Refused while any working agent has it: the owner takes it from them
     * first, so no agent loses a skill by a click on the library row. The check and the delete are one statement, so an
     * agent given the skill a moment earlier is not missed. A retired agent no longer works and does not hold it back.
     */
    async remove(companyId: string, id: string, opts: { skipAttention?: boolean } = {}) {
      const [s] = await db.select({ name: skills.name, source: skills.source, pack: skills.pack }).from(skills).where(and(eq(skills.id, id), eq(skills.companyId, companyId)));
      if (!s) throw new SkillError(404, "No such skill.");
      if (s.source === "builtin") throw new SkillError(400, "This skill is built in to Boss Man, so it has to stay in the library. To stop an agent using it, take it from that agent instead.");
      const gone = await db
        .delete(skills)
        .where(and(eq(skills.id, id), eq(skills.companyId, companyId), sql`not exists (select 1 from ${agentSkills} join ${agents} on ${agents.id} = ${agentSkills.agentId} where ${agentSkills.skillId} = ${skills.id} and ${notRetired()})`))
        .returning({ id: skills.id });
      if (!gone.length) {
        const held = await db.select({ id: agents.id, name: agents.name }).from(agentSkills).innerJoin(agents, eq(agents.id, agentSkills.agentId)).where(and(eq(agentSkills.skillId, id), notRetired())).orderBy(asc(agents.name));
        // Deleted by someone else between the two reads: nothing is left to remove.
        if (!held.length) throw new SkillError(404, "No such skill.");
        const names = held.length > 3 ? `${held.slice(0, 3).map((a) => a.name).join(", ")} and ${held.length - 3} more` : held.map((a) => a.name).join(held.length === 2 ? " and " : ", ");
        throw new SkillError(409, `${s.name} can't be removed yet: ${names} still ${held.length === 1 ? "has" : "have"} it. Open the skill, untick ${held.length === 1 ? "that agent" : "those agents"} under "Who has it", save, then remove it.`);
      }
      if (!opts.skipAttention) await libraryChanged(companyId);
      return { name: s.name, source: s.source, pack: s.pack };
    },

    /**
     * BOS-3819: the skills the CEO asks to remove, from exact skill names. Nothing is removed here: this only says what
     * the owner would be asked about, and why a name can't be asked about yet. A skill any working agent still holds is refused (take it from them first), so the owner's one
     * press never takes a skill away from an agent. Every problem is listed at once, not only the first.
     */
    async removalPlan(companyId: string, names: string[]): Promise<{ skills: { id: string; name: string; source: string; pack: string | null }[]; problems: string[] }> {
      const found = new Map<string, { id: string; name: string; source: string; pack: string | null }>();
      const problems: string[] = [];
      for (const raw of names) {
        const n = raw.trim();
        // Exact skill names only, never a pack's name: a name that also matched a pack (or part of a name) must not take more than was named.
        const rows = await db.select({ id: skills.id, name: skills.name, source: skills.source, pack: skills.pack }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, n)));
        if (!rows.length) problems.push(`No skill called ${n}.`);
        for (const r of rows) found.set(r.id, r);
      }
      const ids = [...found.keys()];
      const held = ids.length ? await db.select({ skillId: agentSkills.skillId, agent: agents.name }).from(agentSkills).innerJoin(agents, eq(agents.id, agentSkills.agentId)).where(and(inArray(agentSkills.skillId, ids), isNull(agents.retiredAt))).orderBy(asc(agents.name)) : [];
      for (const s of found.values()) {
        if (s.source === "builtin") problems.push(`${s.name} is built in to Boss Man, so it stays in the library. To stop an agent using it, take it from that agent.`);
        const who = held.filter((h) => h.skillId === s.id).map((h) => h.agent);
        if (who.length) problems.push(`${s.name} is still held by ${who.length > 3 ? `${who.slice(0, 3).join(", ")} and ${who.length - 3} more` : who.join(", ")}. Take it from them first (skills action take), then ask again.`);
      }
      return { skills: [...found.values()], problems };
    },

    /**
     * BOS-3819: removes the skills of an approved removal card, one by one, the same way the Skills page's Remove button
     * does (so a skill an agent was given since the card was raised is left, with the reason, never taken from them).
     */
    async removeApproved(companyId: string, ids: string[], opts: { skipAttention?: boolean } = {}): Promise<{ removed: { id: string; name: string; source: string; pack: string | null }[]; left: { name: string; why: string }[] }> {
      const removed: { id: string; name: string; source: string; pack: string | null }[] = [];
      const left: { name: string; why: string }[] = [];
      for (const id of ids) {
        const [row] = await db.select({ name: skills.name }).from(skills).where(and(eq(skills.id, id), eq(skills.companyId, companyId)));
        try {
          removed.push({ id, ...(await this.remove(companyId, id, { skipAttention: true })) });
        } catch (err) {
          if (!(err instanceof SkillError)) throw err;
          left.push({ name: row?.name ?? id, why: err.status === 404 ? "it was already gone" : err.message });
        }
      }
      if (removed.length && !opts.skipAttention) await libraryChanged(companyId);
      return { removed, left };
    },

    /** Sets exactly which agents of the company have a skill. */
    /** Sets exactly which agents have every skill in a pack. */
    async setPackHolders(companyId: string, pack: string, agentIds: string[], by: string | null = null, opts: { skipAttention?: boolean } = {}) {
      const rows = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.pack, pack)));
      if (!rows.length) throw new SkillError(404, "No such pack.");
      for (const r of rows) await this.setHolders(companyId, r.id, agentIds, by, { skipAttention: true });
      if (!opts.skipAttention) await libraryChanged(companyId);
    },

    async removePack(companyId: string, pack: string) {
      const gone = await db.delete(skills).where(and(eq(skills.companyId, companyId), eq(skills.pack, pack))).returning({ id: skills.id });
      if (!gone.length) throw new SkillError(404, "No such pack.");
      await libraryChanged(companyId);
    },

    async setHolders(companyId: string, skillId: string, agentIds: string[], by: string | null = null, opts: { skipAttention?: boolean } = {}) {
      const [s] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.id, skillId), eq(skills.companyId, companyId)));
      if (!s) throw new SkillError(404, "No such skill.");
      const team = agentIds.length ? await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds))) : [];
      if (team.length !== new Set(agentIds).size) throw new SkillError(400, "Every agent must be in this company.");
      await fits(team.map((a) => a.id), skillId);
      await db.transaction(async (tx) => {
        await tx.delete(agentSkills).where(eq(agentSkills.skillId, skillId));
        if (team.length) await tx.insert(agentSkills).values(team.map((a) => ({ agentId: a.id, skillId, assignedByAgentId: by })));
      });
      if (!opts.skipAttention) await libraryChanged(companyId);
    },

    async give(companyId: string, skillName_: string, agentId: string, by: string | null, opts: { skipAttention?: boolean } = {}) {
      // A pack's name gives every skill in it.
      const inPack = await db.select({ name: skills.name }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.pack, skillName_)));
      if (inPack.length) {
        for (const p of inPack) await this.give(companyId, p.name, agentId, by, { skipAttention: true });
        if (!opts.skipAttention) await libraryChanged(companyId);
        return;
      }
      // A built-in is in every company, so giving one never needs a proposal: seed it here if it isn't yet.
      await ensureBuiltin(db, companyId, skillName_);
      const [s] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, skillName_)));
      const [a] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
      if (!s || !a) throw new SkillError(404, !s ? `No skill called ${skillName_}.` : "No such agent in this company.");
      await fits([agentId], s.id);
      await db.insert(agentSkills).values({ agentId, skillId: s.id, assignedByAgentId: by }).onConflictDoNothing();
      if (!opts.skipAttention) await libraryChanged(companyId);
    },

    async take(companyId: string, skillName_: string, agentId: string, opts: { skipAttention?: boolean } = {}) {
      const inPack = await db.select({ name: skills.name }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.pack, skillName_)));
      if (inPack.length) {
        for (const p of inPack) await this.take(companyId, p.name, agentId, { skipAttention: true });
        if (!opts.skipAttention) await libraryChanged(companyId);
        return;
      }
      const [s] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, skillName_)));
      if (!s) throw new SkillError(404, `No skill called ${skillName_}.`);
      await db.delete(agentSkills).where(and(eq(agentSkills.agentId, agentId), eq(agentSkills.skillId, s.id)));
      if (!opts.skipAttention) await libraryChanged(companyId);
    },

  };
}

/** The skills an agent's run loads, as folders of files. */
/** An agent's skills for a run; a skill needing an add-on the runner lacks is held back (docs/12). */
export async function skillsForRun(db: Db, agentId: string, addons: AddonReport[] | null = null) {
  // Seed the company's built-in skills first, so a product manager's first run has them (BOS-2631).
  const [owner] = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId));
  if (owner) await seedBuiltins(db, owner.companyId);
  const rows = await db
    .select({ name: skills.name, files: skills.files, requiresAddons: skills.requiresAddons })
    .from(agentSkills)
    .innerJoin(skills, eq(skills.id, agentSkills.skillId))
    .where(eq(agentSkills.agentId, agentId))
    .orderBy(asc(skills.name));
  const give: Array<{ name: string; files: SkillFile[] }> = [];
  const withheld: Array<{ name: string; missing: string[] }> = [];
  for (const { requiresAddons, ...s } of rows) {
    const missing = missingAddons(requiresAddons, addons);
    if (missing.length) withheld.push({ name: s.name, missing });
    else give.push(s);
  }
  return { give, withheld };
}
