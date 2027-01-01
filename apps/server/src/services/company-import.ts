// Company import (docs/11, step 2): reads a "bossman-company/1" package, shows what it would
// create, and applies it as a NEW company in one transaction. The package is untrusted: every
// path, size and field is checked, imported agents start paused, and no secret is created or
// granted (the owner adds each value; the checklist decision lists them).
import { eq } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import { z } from "zod";
import { SYSTEM_STATES, withWatchingColumn, ruleProblems, RuleMatchSchema,type PolicyMatch, type PolicyOutcome, columnProblems, DEFAULT_REVIEW_POLICY, noLooserThan, normalisePolicyMarked, REVIEW_KINDS, ReviewPolicySchema, repoUrlAllowed, findCredential, DAEMON_ONLY_SECRET_REFUSAL, isDaemonOnlySecret,THINKING_LEVELS, TICKET_PREFIX, defaultTicketPrefix, harnessLabel, harnessProviderProblem, providerLabel, type ReviewKind, type ReviewPolicy } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { endpointProblem } from "./deploys.js";
import { agentAvatars, agentSkills, agents, companies, deployTargets, features, fundingSources, policyRules, keyResults, keyResultReadings, mcpServers, milestones, objectives, projects, settings, skills, ticketMessages, tickets, wikiPages, wikiRevisions, workflowColumns, type ImportWishes } from "../db/schema.js";
import { NEW_COMPANY_TOKEN_CHECKS, tokenChecksKey } from "./setup.js";
import { EXPORT_FORMAT } from "./company-export.js";
import { initialiseImportedMilestones } from "./milestone-history.js";
import { unchosenGithubCi } from "./github-ci-setting.js";
import { fromAgentCompanies, isAgentCompanies } from "./import-agent-companies.js";
import { connectPendingState, stateKey as instructionStateKey } from "./instruction-reviews.js";
import { COMPANY_LESSONS_SLUG, MAX_BODY, LESSON_MAX, LESSONS_CAP, companyLessonsWriteProblem, normalizeLesson, slugify } from "./wiki.js";
import { cleanPath, LIMITS, needsLine, noInstructionsReason, normalise, parseSkillMd, pointerUrl, skillName, SkillError, skillPointer, type SkillFile, type SkillPointer, type skillsService } from "./skills.js";
import { sha256 } from "./skill-files.js";
import { allowsPrivate, gitHostAddress, reachesStack, sendableAddress } from "./launcher.js";
import { normalizeStandingRules, standingRulesError } from "./standing-rules.js";
import { fittingSubscriptionForCompany } from "./company-funding.js";
import { addTicketDependency } from "./ticket-links.js";
import { applySettings, PackageSettings, screenSettings } from "./company-settings-package.js";
import { AGENT_NOTES_FILE, applyNotes, notesLine, screenNotes, screenWatchdog } from "./company-way-of-working.js";
import { oldToolLines, resolveChoice, rewriteTicket, suggestTemplate, templateChoices, templateInstructions } from "./import-role-templates.js";
import { markSystemTicket } from "./system-tickets.js";
import { DEFAULT_MAX_RUN_MINUTES } from "./run-time-limit.js";

export class ImportError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const IMPORT_LIMITS = { zipBytes: 48 * 1024 * 1024, unpackedBytes: 256 * 1024 * 1024, files: 20_000, avatarBytes: 256 * 1024 };

const str = (max: number) => z.string().max(max);
const opt = (max: number) => str(max).nullable().optional();
const Uuidish = z.string().max(100);
const Company = z.object({ name: z.string().trim().min(1).max(80), mission: opt(2000), reviewPolicy: z.unknown().optional(), goalCheckDays: z.number().int().min(1).max(365).optional(), ownerApprovesEngagements: z.boolean().optional(), ticketPrefix: z.string().regex(TICKET_PREFIX).nullable().optional().catch(null), standingRules: opt(100_000), /** BOS-3464: the switch and the limits; each is read on its own in screenWatchdog, so one bad limit doesn't fail the import. */ watchdog: z.record(z.string(), z.unknown()).optional().catch(undefined) });
const Agent = z.object({
  ref: Uuidish.optional(),
  name: z.string().trim().min(1).max(80),
  role: z.enum(["ceo", "manager", "worker"]),
  title: opt(120),
  template: opt(64),
  /** BOS-3268: set by the Paperclip adapter. Its instructions were written for another tool, so the import offers a role template. */
  imported: z.literal("paperclip").nullable().optional().catch(null),
  duty: opt(32),
  reviewKind: opt(32),
  agentKind: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).default("claude"),
  model: opt(200),
  thinking: z.enum(THINKING_LEVELS).nullable().optional().catch(null),
  reportsTo: opt(120),
  instructions: opt(100_000),
});
const SkillMeta = z.object({ name: z.string().max(64), source: z.enum(["written", "link", "upload", "retro"]).catch("upload").optional(), sourceUrl: opt(2000), sourceRef: opt(200), pack: opt(200), packUrl: opt(2000), requiresAddons: z.array(str(64)).max(20).nullable().optional(), agents: z.array(str(120)).max(500).default([]) });
const Column = z.object({ name: z.string().trim().min(1).max(60), systemState: z.enum(SYSTEM_STATES), wipLimit: z.number().int().positive().nullable().optional() });
const Project = z.object({
  name: z.string().trim().min(1).max(80),
  repoUrl: str(500).refine(repoUrlAllowed, "a repo address Boss Man doesn't accept").refine((u) => !findCredential(u), "a repo address with a credential in it").nullable().optional(),
  defaultBranch: z.string().trim().min(1).max(200).default("main"),
  landing: z.enum(["merge", "pull_request"]).default("merge"),
  gitHost: z.enum(["github", "gitea"]).nullable().optional(),
  gitApiBase: opt(500),
  verifyCommand: opt(1000),
  deepVerifyCommand: opt(1000),
  ticketCostCapMicros: z.number().int().nonnegative().nullable().optional(),
  monthlyCapMicros: z.number().int().nonnegative().nullable().optional(),
  reviewPolicy: z.unknown().optional(),
  // DR-080 (BOS-3108): a package saved before the Watching state has no Watching column; it gets one, so it still loads.
  columns: z
    .array(Column)
    .min(1)
    .max(30)
    .transform((cols) => withWatchingColumn(cols))
    .superRefine((cols, ctx) => columnProblems(cols).forEach((message) => ctx.addIssue({ code: "custom", message }))),
});
const Plan = z.object({
  objectives: z
    .array(
      z.object({
        ref: Uuidish,
        title: z.string().trim().min(1).max(500),
        priority: z.number().int().min(1).max(5).default(2),
        status: str(32).default("active"),
        project: opt(120),
        keyResults: z.array(z.object({ title: z.string().trim().min(1).max(500), target: z.number().nullable().optional(), current: z.number().nullable().optional(), unit: opt(32), method: z.enum(["manual", "agent", "check"]).default("manual"), checkSpec: z.unknown().optional(), readings: z.array(z.object({ at: z.string().datetime(), value: z.number(), by: z.string().max(200) })).max(100).default([]) })).max(50).default([]),
        milestones: z.array(z.object({ ref: Uuidish, title: z.string().trim().min(1).max(500), targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), horizon: z.enum(["now", "next", "later"]).nullable().optional() })).max(100).default([]),
      }),
    )
    .max(500)
    .default([]),
  features: z
    .array(z.object({ ref: Uuidish, title: z.string().trim().min(1).max(500), description: opt(20_000), status: z.enum(["idea", "considering", "planned", "in_progress", "released", "declined"]).default("idea"), effort: z.number().int().min(1).max(5).nullable().optional(), parent: opt(100), objective: opt(100), milestone: opt(100) }))
    .max(5000)
    .default([]),
});
const ToolServer = z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine((n) => n !== "bossman"), url: str(500).refine((u) => /^https?:\/\//.test(u)), transport: z.enum(["http", "sse"]), headerName: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/).default("Authorization"), headerValue: str(200).default("Bearer {secret}"), secretEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).refine((n) => !isDaemonOnlySecret(n), DAEMON_ONLY_SECRET_REFUSAL).nullable().optional() }).refine((v) => !v.secretEnv || v.headerValue.includes("{secret}"), "the header value must contain {secret}");
const Secret = z.object({ name: z.string().trim().min(1).max(200), kind: str(64), envName: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), agents: z.array(str(120)).max(500).default([]) });
const DeployTarget = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(["ssh", "docker", "git"]),
  endpoint: str(500),
  isProduction: z.boolean().default(false),
  rules: z.object({ requiresApproval: z.boolean().optional(), liveTag: z.object({ project: str(120), name: str(200) }).nullable().optional() }).partial().default({}),
  secrets: z.array(Secret).max(100).default([]),
});
const PermissionRule = z.object({ name: z.string().trim().min(1).max(200), trigger: str(64).default("permission"), condition: z.record(z.string(), z.unknown()).default({}), outcome: z.enum(["allow", "ceo", "owner", "deny"]), position: z.number().int().min(0).max(100_000).default(0) });
const WikiMeta = z.object({
  slug: z.string().min(1).max(300),
  title: z.string().trim().min(1).max(300),
  folder: str(300).default(""),
  ticket: opt(100),
  /** BOS-3462: company-wide lessons in the reserved page's front matter, capped and one-line like a saved list. */
  companyLessons: z.array(z.string()).max(LESSONS_CAP).optional(),
});
const Ticket = z.object({
  ref: z.string().min(1).max(100),
  /** Its number in the company's sequence, kept so references like HOL-12 still point at it. */
  number: z.number().int().positive().max(999_999_999).nullable().optional().catch(null),
  project: z.string().max(120),
  title: z.string().trim().min(1).max(500),
  body: opt(100_000),
  state: Column.shape.systemState.default("backlog"),
  outcome: opt(10_000),
  risk: z.enum(["trivial", "low", "medium", "high", "critical"]).nullable().optional(),
  parent: opt(100),
  feature: opt(100),
  milestone: opt(100),
  assignee: opt(120),
  acceptanceCriteria: z.array(z.string().max(1000)).max(10).default([]),
  branch: opt(300),
  waitsOn: z.array(str(100)).max(100).default([]),
  createdAt: z.string().max(40).optional(),
  conversation: z.array(z.object({ author: z.enum(["owner", "agent", "system"]), agent: opt(120), from: opt(60), text: z.string().max(100_000), at: z.string().max(40).optional() })).max(5000).default([]),
});

export type Package = {
  company: z.infer<typeof Company>;
  agents: Array<z.infer<typeof Agent> & { slug: string; avatar: { bytes: Uint8Array; type: string } | null }>;
  skills: Array<{ name: string; folder: string; description: string; files: SkillFile[]; bytes: number; meta: z.infer<typeof SkillMeta> | null }>;
  /**
   * BOS-3613: skills whose SKILL.md is only a pointer to their source (Paperclip exports third-party and bundled skills
   * so, with an empty body). fetchPointedSkills reads each from that source into `skills`; one it can't read stays here.
   */
  pointedSkills: Array<{ name: string; folder: string; description: string; pointer: SkillPointer; meta: z.infer<typeof SkillMeta> | null }>;
  /** BOS-3613: one line per skill left out (no instructions, or its source couldn't be read), for the preview and the checklist. */
  skillsLeftOut: string[];
  /**
   * BOS-3613: skills fetched from their source pointers on the way in. They are never inserted directly into
   * `skills` or given to agents: the import routes each through `skillProposals.proposeImported` so it goes
   * through security review and the owner's decision first.
   */
  fetchedSkills: Array<{ name: string; folder: string; description: string; files: SkillFile[]; bytes: number; sourceUrl: string; sourceRef: string; agents: string[] }>;
  projects: Array<z.infer<typeof Project> & { slug: string }>;
  plan: z.infer<typeof Plan>;
  toolServers: Array<z.infer<typeof ToolServer>>;
  secrets: Array<z.infer<typeof Secret>>;
  /** BOS-2169: absent in packages made before it. */
  deployTargets: Array<z.infer<typeof DeployTarget>>;
  permissionRules: Array<z.infer<typeof PermissionRule>>;
  /** BOS-2242: the company's own settings; empty in packages made before it. */
  settings: PackageSettings;
  /** BOS-3464: each agent's lasting notes, already matched to the package's agents, and the lines for those that can't be kept. Empty in packages made before it. */
  agentNotes: ReturnType<typeof screenNotes>;
  wiki: Array<z.infer<typeof WikiMeta> & { body: string }>;
  tickets: Array<z.infer<typeof Ticket>>;
  /** What an adapter changed or left out on the way in. */
  notes: string[];
};

/** The picture's type from its first bytes, as the upload route checks it: PNG, JPEG or WebP only, never what the name claims. */
export const pictureType = (b: Uint8Array) => {
  const head = Buffer.from(b.subarray(0, 12));
  return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? "image/png"
    : head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff ? "image/jpeg"
    : head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp"
    : null;
};
const SCRIPT = /(^|\/)scripts?\/|\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd|exe|bin)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One line per problem (at most 20, then a count), so the owner fixes everything in one go. */
function problemLines(where: string, issues: Array<{ path: PropertyKey[]; message: string }>): string[] {
  const lines = issues.slice(0, 20).map((i) => `${where}: ${i.path.join(".") || "the file"} — ${i.message}`);
  if (issues.length > 20) lines.push(`…and ${issues.length - 20} more problems.`);
  return lines;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new ImportError(400, problemLines(where, r.error.issues).join("\n"));
  }
  return r.data;
}

/** Unpacks and checks a package without writing anything. */
export function readPackage(zip: Uint8Array): Package {
  if (zip.length > IMPORT_LIMITS.zipBytes) throw new ImportError(413, `A package can be at most ${IMPORT_LIMITS.zipBytes / 1024 / 1024} MB.`);
  let total = 0;
  let count = 0;
  let raw: Record<string, Uint8Array>;
  try {
    // The sizes are checked before anything is inflated, and each file inflates into a buffer of its stated size.
    raw = unzipSync(zip, {
      filter: (f) => {
        total += f.originalSize;
        if (++count > IMPORT_LIMITS.files || total > IMPORT_LIMITS.unpackedBytes) throw new ImportError(413, "The package unpacks to too many files or too many bytes.");
        return !f.name.endsWith("/");
      },
    });
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError(400, "That isn't a zip file Boss Man can read.");
  }
  let files = new Map<string, Uint8Array>(); // lost on restart, harmless because it lives only for this one import call.
  for (const [name, bytes] of Object.entries(raw)) {
    const path = cleanPath(name);
    if (!path || path !== name.replace(/\\/g, "/")) throw new ImportError(400, `"${name}" isn't a safe path inside the package.`);
    // What a Mac adds when it zips a folder.
    if (!path.startsWith("__MACOSX/") && !path.endsWith(".DS_Store")) files.set(path, bytes);
  }
  // A zipped folder puts everything under one top folder.
  const tops = new Set([...files.keys()].map((p) => p.split("/")[0]));
  const [top] = [...tops];
  if (tops.size === 1 && !files.has("manifest.json") && !files.has("COMPANY.md") && (files.has(`${top}/manifest.json`) || files.has(`${top}/COMPANY.md`)))
    files = new Map([...files].map(([p, b]) => [p.slice(top!.length + 1), b]));
  let notes: string[] = [];
  if (isAgentCompanies(files)) ({ files, notes } = fromAgentCompanies(files));
  const text = (p: string) => (files.has(p) ? strFromU8(files.get(p)!) : null);
  const json = (p: string) => {
    const t = text(p);
    if (t === null) return undefined;
    try {
      return JSON.parse(t) as unknown;
    } catch {
      throw new ImportError(400, `${p} isn't valid JSON.`);
    }
  };

  const manifest = parse(z.object({ format: z.string() }), json("manifest.json") ?? {}, "manifest.json");
  if (manifest.format !== EXPORT_FORMAT) throw new ImportError(400, `This isn't a Boss Man company package (format "${manifest.format}", expected "${EXPORT_FORMAT}").`);
  const company = parse(Company, json("company.json"), "company.json");
  // Standing rules come in as plain text only (DR-041): same trimming and length cap as the owner's own
  // save, and nothing else in the package can turn them into a permission rule. Text that is too long
  // or holds a credential is left out, with a warning, rather than failing the whole import.
  const rules = normalizeStandingRules(company.standingRules ?? "");
  company.standingRules = rules || null;
  if (rules && standingRulesError(rules)) {
    notes.push(`The standing rules in the package were left out: ${standingRulesError(rules)}`);
    company.standingRules = null;
  } else if (rules && findCredential(rules)) {
    notes.push("The standing rules in the package were left out because they look like they hold a password or key.");
    company.standingRules = null;
  }

  const under = (dir: string) => [...files.keys()].filter((p) => p.startsWith(`${dir}/`));
  const folders = (dir: string) => [...new Set(under(dir).map((p) => p.split("/")[1]!))].sort();

  const pkgAgents = folders("agents").map((slug) => {
    const a = parse(Agent, { ...(json(`agents/${slug}/agent.json`) as object), instructions: text(`agents/${slug}/INSTRUCTIONS.md`) }, `agents/${slug}`);
    const pic = under(`agents/${slug}`).find((p) => /\/avatar\.[a-z]+$/.test(p));
    const bytes = pic ? files.get(pic)! : null;
    const type = bytes ? pictureType(bytes) : null;
    return { ...a, slug, avatar: type && bytes && bytes.length <= IMPORT_LIMITS.avatarBytes ? { bytes, type } : null };
  });
  if (pkgAgents.filter((a) => a.role === "ceo").length > 1) throw new ImportError(400, "The package has more than one CEO.");
  const duties = pkgAgents.map((a) => a.duty).filter(Boolean);
  if (new Set(duties).size !== duties.length) throw new ImportError(400, "The package gives the same duty to two agents.");

  const metas = parse(z.array(SkillMeta).max(1000), json("skills.json") ?? [], "skills.json");
  const pkgSkills: Package["skills"] = [];
  const pointedSkills: Package["pointedSkills"] = [];
  const skillsLeftOut: string[] = [];
  for (const folder of folders("skills")) {
    const own = under(`skills/${folder}`).map((p) => ({ path: p.slice(`skills/${folder}/`.length), content: Buffer.from(files.get(p)!).toString("base64") }));
    try {
      const n = normalise(own);
      const text = Buffer.from(n.files[0]!.content, "base64").toString("utf8");
      const md = parseSkillMd(text);
      const description = (md.description ?? "").slice(0, 1024);
      if (!description) throw new SkillError(400, "SKILL.md needs a description.");
      const meta = metas.find((m) => m.name === folder) ?? null;
      const name = skillName(meta?.name ?? md.name ?? folder);
      // BOS-3613: a SKILL.md with no instructions is never stored. A pointer to its source is fetched from there by
      // fetchPointedSkills; any other is left out and named, and the rest of the package still comes in.
      if (noInstructionsReason(n.files)) {
        const pointer = skillPointer(text);
        if (pointer) pointedSkills.push({ name, folder, description, pointer, meta });
        else skillsLeftOut.push(`The skill ${name} was left out: skills/${folder}/SKILL.md has a name and description but no instructions, so it would do nothing when loaded.`);
        continue;
      }
      pkgSkills.push({ name, folder, description, files: n.files, bytes: n.bytes, meta });
    } catch (err) {
      if (err instanceof SkillError) throw new ImportError(400, `skills/${folder}: ${err.message}`);
      throw err;
    }
  }
  const skillNames = [...pkgSkills, ...pointedSkills].map((s) => s.name);
  if (new Set(skillNames).size !== skillNames.length) throw new ImportError(400, "Two skills in the package end up with the same name.");

  for (const a of pkgAgents) {
    const held = pkgSkills.filter((s) => s.meta?.agents.includes(a.slug)).reduce((n, s) => n + s.bytes, 0);
    if (held > LIMITS.perAgentBytes) throw new ImportError(400, `${a.name}'s skills come to more than ${LIMITS.perAgentBytes / 1024 / 1024} MB.`);
  }

  const pkgProjects = folders("projects").map((slug) => ({ ...parse(Project, json(`projects/${slug}/project.json`), `projects/${slug}`), slug }));
  const wiki = under("wiki")
    .filter((p) => p.endsWith(".md"))
    .map((p) => {
      const m = /^---\n(.*)\n---\n([\s\S]*)$/.exec(text(p)!);
      if (!m) throw new ImportError(400, `${p} has no frontmatter.`);
      let meta: unknown;
      try {
        meta = JSON.parse(m[1]!);
      } catch {
        throw new ImportError(400, `${p}'s frontmatter isn't valid JSON.`);
      }
      if (m[2]!.length > MAX_BODY) throw new ImportError(400, `${p} is over ${MAX_BODY} characters.`);
      const parsed = parse(WikiMeta, meta, p);
      const problem = companyLessonsWriteProblem(parsed.companyLessons ?? []);
      if (problem) throw new ImportError(400, `${p}: ${problem}`);
      const companyLessons = (parsed.companyLessons ?? []).map(normalizeLesson).filter((x) => x.length > 0 && x.length <= LESSON_MAX);
      return { ...parsed, ...(parsed.companyLessons ? { companyLessons } : {}), body: m[2]! };
    });
  const lines = (text("tickets.jsonl") ?? "").split("\n").filter((l) => l.trim());
  // Every bad line is reported together (up to 20 problems), not just the first.
  const ticketProblems: string[] = [];
  const pkgTickets: Array<z.infer<typeof Ticket>> = [];
  lines.forEach((l, i) => {
    let value: unknown;
    try {
      value = JSON.parse(l);
    } catch {
      ticketProblems.push(`tickets.jsonl line ${i + 1} isn't valid JSON.`);
      return;
    }
    const r = Ticket.safeParse(value);
    if (r.success) pkgTickets.push(r.data);
    else ticketProblems.push(...problemLines(`tickets.jsonl line ${i + 1}`, r.error.issues));
  });
  if (ticketProblems.length) throw new ImportError(400, ticketProblems.slice(0, 20).join("\n") + (ticketProblems.length > 20 ? `\n…and ${ticketProblems.length - 20} more problems.` : ""));

  // A setting the package holds in a shape Boss Man can't use is left out, and said, rather than failing the import.
  const rawSettings = json("settings.json");
  const pkgSettings = PackageSettings.parse(rawSettings);
  if (rawSettings && typeof rawSettings === "object" && !Array.isArray(rawSettings)) {
    const labels: Record<string, string> = { agentApprovals: "who approves agent changes", gitTemplates: "the commit and PR message templates", retroAgent: "who runs the retro", secondOpinion: "the second opinion", workKinds: "how much of each kind of work outside tickets runs" };
    for (const [k, label] of Object.entries(labels))
      if ((rawSettings as Record<string, unknown>)[k] != null && (pkgSettings as Record<string, unknown>)[k] === undefined) notes.push(`The package's setting for ${label} couldn't be read and was left out; the default is used.`);
  }

  const agentNotes = screenNotes(json(AGENT_NOTES_FILE), pkgAgents);
  if (agentNotes.problem) notes.push(agentNotes.problem);

  return {
    company,
    settings: pkgSettings,
    agentNotes,
    agents: pkgAgents,
    skills: pkgSkills,
    pointedSkills,
    skillsLeftOut,
    fetchedSkills: [],
    projects: pkgProjects,
    plan: parse(Plan, json("plan.json") ?? {}, "plan.json"),
    toolServers: parse(z.array(ToolServer).max(100), json("tool-servers.json") ?? [], "tool-servers.json"),
    secrets: parse(z.array(Secret).max(500), json("secrets.json") ?? [], "secrets.json"),
    deployTargets: parse(z.array(DeployTarget).max(100), json("deploy-targets.json") ?? [], "deploy-targets.json"),
    permissionRules: parse(z.array(PermissionRule).max(500), json("permission-rules.json") ?? [], "permission-rules.json"),
    wiki,
    tickets: pkgTickets,
    notes,
  };
}

type SkillReader = Pick<ReturnType<typeof skillsService>, "readGitHub" | "fetchBytes">;

/**
 * BOS-3613: reads each pointed-at skill from its source, at the pinned commit when the pointer has one (the Agent
 * Companies spec's resolution rule), into `pkg.fetchedSkills` so the import can route each through security review
 * and owner decision (never straight into `skills` or `agentSkills`). One whose source can't be read, holds no
 * instructions, or would take an agent over its skills allowance stays out and is named in `pkg.skillsLeftOut`, so one
 * bad pointer never fails the whole import. Bounded concurrency and an overall time budget keep large imports from
 * hanging past proxy timeouts, and a GitHub 429 rate limit short-circuits remaining GitHub pointers.
 */
export async function fetchPointedSkills(pkg: Package, reader: SkillReader, opts: { concurrency?: number; budgetMs?: number } = {}) {
  const cache = new Map<string, Promise<unknown>>(); // lost on restart, harmless: one import call's GitHub answers
  const held = new Map<string, number>(); // agent slug → bytes of skills held; local to this call
  for (const s of pkg.skills) for (const slug of s.meta?.agents ?? []) held.set(slug, (held.get(slug) ?? 0) + s.bytes);

  const concurrency = Math.max(1, opts.concurrency ?? 5);
  const budgetMs = opts.budgetMs ?? 60_000;
  const deadline = Date.now() + budgetMs;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), budgetMs);
  let githubRateLimited: string | null = null;

  type Outcome =
    | { ok: true; files: SkillFile[]; bytes: number; description: string; sourceUrl: string; sourceRef: string }
    | { ok: false; why: string };
  const outcomes = new Array<Outcome>(pkg.pointedSkills.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= pkg.pointedSkills.length) return;
      const p = pkg.pointedSkills[idx]!;
      const from = pointerUrl(p.pointer);
      if (ac.signal.aborted || Date.now() >= deadline) {
        outcomes[idx] = { ok: false, why: "reading it timed out (the import's time limit was reached)." };
        continue;
      }
      if (p.pointer.kind === "github" && githubRateLimited) {
        outcomes[idx] = { ok: false, why: `reading it failed: ${githubRateLimited}` };
        continue;
      }
      try {
        let files: SkillFile[];
        let sourceRef: string;
        const gh = p.pointer.kind === "github" ? await reader.readGitHub(from, p.pointer.commit ?? undefined, undefined, cache, { exactDir: true, signal: ac.signal }) : null;
        if (gh) {
          // readGitHub names each skill by the same tree link the pointer gives, so the pointed folder is an exact match.
          const hit = gh.found.find((f) => f.url === from);
          if (!hit) {
            outcomes[idx] = { ok: false, why: "that source has no single skill there." };
            continue;
          }
          files = normalise(hit.files).files;
          sourceRef = gh.commit;
        } else {
          const bytes = await reader.fetchBytes(from, undefined, ac.signal);
          files = normalise([{ path: "SKILL.md", content: bytes.toString("base64") }]).files;
          sourceRef = `sha256:${sha256(bytes)}`;
        }
        if (noInstructionsReason(files)) {
          outcomes[idx] = { ok: false, why: "the SKILL.md there has no instructions either." };
          continue;
        }
        const bytes = files.reduce((n, f) => n + Buffer.from(f.content, "base64").length, 0);
        const md = parseSkillMd(Buffer.from(files[0]!.content, "base64").toString("utf8"));
        outcomes[idx] = { ok: true, files, bytes, description: (md.description ?? p.description).slice(0, 1024), sourceUrl: pointerUrl(p.pointer, "branch"), sourceRef };
      } catch (err) {
        if (err instanceof SkillError) {
          if (p.pointer.kind === "github" && err.status === 429 && !githubRateLimited) githubRateLimited = err.message;
          outcomes[idx] = { ok: false, why: `reading it failed: ${err.message}` };
        } else if (ac.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          outcomes[idx] = { ok: false, why: "reading it timed out (the import's time limit was reached)." };
        } else {
          outcomes[idx] = { ok: false, why: "reading it failed unexpectedly." };
        }
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, pkg.pointedSkills.length) }, () => worker()));
  } finally {
    clearTimeout(timer);
  }

  for (let i = 0; i < pkg.pointedSkills.length; i++) {
    const p = pkg.pointedSkills[i]!;
    const from = pointerUrl(p.pointer);
    const out = (why: string) => void pkg.skillsLeftOut.push(`The skill ${p.name} was left out: skills/${p.folder}/SKILL.md holds only a pointer to ${from}, and ${why} Add it from that link on the Skills page.`);
    const r = outcomes[i];
    if (!r || !r.ok) {
      out(r?.why ?? "reading it failed.");
      continue;
    }
    const agentsList = p.meta?.agents ?? [];
    const over = agentsList.find((slug) => (held.get(slug) ?? 0) + r.bytes > LIMITS.perAgentBytes);
    if (over) {
      out(`with it ${pkg.agents.find((a) => a.slug === over)?.name ?? over}'s skills would come to more than ${LIMITS.perAgentBytes / 1024 / 1024} MB.`);
      continue;
    }
    for (const slug of agentsList) held.set(slug, (held.get(slug) ?? 0) + r.bytes);
    pkg.fetchedSkills.push({ name: p.name, folder: p.folder, description: r.description, files: r.files, bytes: r.bytes, sourceUrl: r.sourceUrl, sourceRef: r.sourceRef, agents: agentsList });
  }
  // Every pointer is settled now: fetched into `fetchedSkills` (for proposal/review), or named in `skillsLeftOut`.
  pkg.pointedSkills = [];
}

/** The owner's lines about the package's skills (BOS-3613): what was left out, what was fetched, what each leans on. */
function skillLines(pkg: Package, when: "preview" | "done") {
  return [
    // Pointers not read (an apply with no fetchPointedSkills first) are named, never dropped silently.
    ...(pkg.pointedSkills.length && when === "done" ? [`Left out, because the package held only a pointer to their source and it wasn't read: ${pkg.pointedSkills.map((p) => `${p.name} (${pointerUrl(p.pointer)})`).join(", ")}. Add each from its link on the Skills page.`] : []),
    ...(pkg.pointedSkills.length && when === "preview" ? [`${pkg.pointedSkills.length} skill${pkg.pointedSkills.length === 1 ? " holds" : "s hold"} only a pointer to ${pkg.pointedSkills.length === 1 ? "its" : "their"} source, not ${pkg.pointedSkills.length === 1 ? "its" : "their"} instructions (the export left third-party skills out). Boss Man reads each from that source when you import and sends it for security review and your decision before any agent gets it: ${pkg.pointedSkills.map((p) => `${p.name} (${pointerUrl(p.pointer)})`).join(", ")}.`] : []),
    ...pkg.skillsLeftOut,
    ...[...pkg.skills, ...pkg.fetchedSkills].map((s) => needsLine(s.name, s.files)).filter((l): l is string => !!l),
  ];
}

/**
 * What of the package's deploy targets and permission rules can be imported (BOS-2169), and what the owner is told
 * about the rest. Pure, so the preview and the apply agree. An Allow rule comes in as "Ask me" (owner), a rule that
 * names agents the package doesn't hold is left out rather than widened to every agent, and an endpoint the deploy
 * target form would refuse is skipped.
 */
export function screenExtras(pkg: Package) {
  const lines: string[] = [];
  const seenTargets = new Set<string>(); // shortcut: local to one call, gone when it returns, so nothing to lose on restart
  const targets: Array<z.infer<typeof DeployTarget>> = [];
  for (const t of pkg.deployTargets) {
    const problem = endpointProblem(t.kind, t.endpoint);
    if (problem) {
      lines.push(`Deploy target "${t.name}" was not imported: ${problem}`);
      continue;
    }
    if (seenTargets.has(t.name.toLowerCase())) {
      lines.push(`Deploy target "${t.name}" appears twice in the package; only the first was imported.`);
      continue;
    }
    seenTargets.add(t.name.toLowerCase());
    const lt = t.rules.liveTag ?? null;
    // The live tag is not carried: saving one makes Boss Man check the tag name against the repo's branches through a runner,
    // and an import has no runner yet. The owner sets it again once the company's runner is up.
    if (lt) lines.push(`Deploy target "${t.name}" had a live tag "${lt.name}" for project "${lt.project}"; it was not carried over. Set it again on the target once the company's runner is running.`);
    targets.push(t);
    for (const s of t.secrets) lines.push(`Add the secret "${s.name}" and grant it as ${s.envName} to deploy target "${t.name}"${s.agents.length ? `, for ${s.agents.map((slug) => pkg.agents.find((a) => a.slug === slug)?.name ?? slug).join(", ")}` : ""}.`);
  }
  const agentNames = new Set(pkg.agents.map((a) => a.name));
  const rules: Array<{ name: string; match: PolicyMatch; outcome: PolicyOutcome; agentNames: string[] | null }> = [];
  for (const r of [...pkg.permissionRules].sort((a, b) => a.position - b.position)) {
    if (r.trigger !== "permission") {
      lines.push(`Rule "${r.name}" was not imported: it is a "${r.trigger}" rule and only permission rules are carried.`);
      continue;
    }
    const { agents: named, ...rest } = r.condition as Record<string, unknown> & { agents?: unknown };
    // Agent ids from another server mean nothing here; a rule that carries them can't be placed, and dropping them would widen it.
    if ("agentIds" in rest) {
      lines.push(`Rule "${r.name}" was not imported: it names agents by id, which can't be placed in this company.`);
      continue;
    }
    let wanted: string[] | null = null;
    if (named !== undefined) {
      wanted = Array.isArray(named) ? named.filter((n): n is string => typeof n === "string") : [];
      const missing = wanted.filter((n) => !agentNames.has(n));
      const kept = wanted.filter((n) => agentNames.has(n));
      if (!kept.length) {
        lines.push(`Rule "${r.name}" names ${wanted.length ? `${listJoin(wanted)}, who ${wanted.length > 1 ? "aren't" : "isn't"}` : "agents that aren't"} in this company; it was not imported.`);
        continue;
      }
      if (missing.length) lines.push(`Rule "${r.name}" also named ${listJoin(missing)}, who ${missing.length > 1 ? "aren't" : "isn't"} in this company; it applies to ${listJoin(kept)} only.`);
      wanted = kept;
    }
    // Only what the owner's rule form can set; the schema strips anything else, so a package can't carry built-in-only
    // conditions (bossmanCall, destructive, pushing, ...), and a wrong type fails here.
    const unknownKeys = Object.keys(rest).filter((k) => !(k in RuleMatchSchema.shape));
    const parsed = RuleMatchSchema.safeParse(rest);
    if (unknownKeys.length || !parsed.success) {
      lines.push(`Rule "${r.name}" was not imported: its condition isn't one the rule form can set${unknownKeys.length ? ` (${unknownKeys.join(", ")})` : ""}.`);
      continue;
    }
    const match: PolicyMatch = parsed.data;
    const problems = ruleProblems({ ...match, ...(wanted ? { agentIds: ["x"] } : {}) });
    if (problems.length) {
      lines.push(`Rule "${r.name}" was not imported: ${problems.join(" ")}`);
      continue;
    }
    // A package can't hand out permissions or move the owner's approvals to the CEO (a CEO routing rule beats the built-in
    // owner gates for destructive requests and pushes), so Allow and Ask-the-CEO both come in as Ask me.
    const softened = r.outcome === "allow" || r.outcome === "ceo";
    if (softened) lines.push(`Rule "${r.name}" was ${r.outcome === "allow" ? "Allow" : "Ask the CEO"} in the export; it asks you now. If you trust it, change it back in Settings → Permissions.`);
    rules.push({ name: r.name, match, outcome: softened ? "owner" : r.outcome, agentNames: wanted });
  }
  return { targets, rules, lines };
}
const listJoin = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]!);

/** What applying the package would create, and what the owner should look at first. */
export async function previewPackage(db: Db, pkg: Package, name = pkg.company.name) {
  const [taken] = await db.select({ id: companies.id }).from(companies).where(eq(companies.name, name));
  const warnings: string[] = [...pkg.notes];
  if (!pkg.agents.some((a) => a.role === "ceo")) warnings.push("The package has no CEO; hire one after importing.");
  const extras = screenExtras(pkg);
  warnings.push(...extras.lines.filter((l) => !l.startsWith("Add the secret")));
  const companySettings = await screenSettings(db, pkg.settings, pkg.agents);
  const watchdog = screenWatchdog(pkg.company.watchdog);
  // BOS-3464: the lasting notes that can't come in are named up front, the ones that can are counted.
  warnings.push(...pkg.agentNotes.skipped);
  warnings.push(...skillLines(pkg, "preview"));
  return {
    settings: [...companySettings.lines, ...companySettings.todo, ...watchdog.lines, ...(notesLine(pkg.agentNotes.keep) ? [notesLine(pkg.agentNotes.keep)!] : [])],
    company: { name, nameTaken: !!taken },
    counts: { agentNotes: pkg.agentNotes.keep.length, agents: pkg.agents.length, skills: pkg.skills.length + pkg.pointedSkills.length, projects: pkg.projects.length, objectives: pkg.plan.objectives.length, features: pkg.plan.features.length, toolServers: pkg.toolServers.length, wikiPages: pkg.wiki.length, tickets: pkg.tickets.length, deployTargets: extras.targets.length, permissionRules: extras.rules.length },
    agents: pkg.agents.map((a) => ({
      name: a.name,
      role: a.role,
      title: a.title ?? null,
      agentKind: a.agentKind,
      model: a.model ?? null,
      instructions: a.instructions ?? null,
      // BOS-3268: for an agent from another tool, the template that fits it (null: none) and the old-tool lines in its instructions.
      imported: a.imported === "paperclip",
      suggestedTemplate: a.imported === "paperclip" ? suggestTemplate(a) : null,
      oldToolLines: a.imported === "paperclip" ? oldToolLines(a.instructions) : [],
    })),
    templates: templateChoices(),
    skills: [
      ...pkg.skills.map((s) => ({ name: s.name, renamedFrom: s.name !== s.folder ? s.folder : null, description: s.description, scripts: s.files.map((f) => f.path).filter((p) => SCRIPT.test(p)) })),
      // BOS-3613: read from their source at import and sent through review; scripts aren't known yet, so leave `scripts` out rather than claiming `[]`.
      ...pkg.pointedSkills.map((s) => ({ name: s.name, renamedFrom: s.name !== s.folder ? s.folder : null, description: s.description, fetchedFrom: pointerUrl(s.pointer) })),
    ],
    secrets: pkg.secrets.map((s) => ({ name: s.name, envName: s.envName, agents: s.agents })),
    // Each tool server and the host:port the runner's network guard would let through for it (null: none it can allow).
    // Each project's verify commands word for word: they run on the runner during checks (BOS-818). Shown, not judged.
    projects: pkg.projects.map((p) => ({ name: p.name, verifyCommand: p.verifyCommand ?? null, deepVerifyCommand: p.deepVerifyCommand ?? null })),
    toolServers: await Promise.all(pkg.toolServers.map(async (t) => ({ name: t.name, url: t.url, opens: sendableAddress(t.url), stackService: await reachesStack(t.url) }))),
    // Each project's git address and whether it would reach a private or stack address, so the owner sees it and ticks for it (BOS-708).
    gitHosts: await Promise.all(
      pkg.projects
        .filter((p) => p.repoUrl)
        .map(async (p) => ({ project: p.name, url: p.repoUrl!, opens: gitHostAddress(p.repoUrl!), stackService: await reachesStack(p.repoUrl!) })),
    ),
    warnings,
  };
}

/**
 * Swaps the package's agent ids in a review policy for the new ones; a single id it can't place
 * becomes the CEO, and a list keeps the agents it can place (the CEO when none). A legacy "marked"
 * cell becomes the package's agents marked for that kind (marks: their new ids).
 */
function remapPolicy(policy: unknown, ids: Map<string, string>, marks: Partial<Record<ReviewKind, string[]>>): ReviewPolicy {
  if (policy === undefined || policy === null) return DEFAULT_REVIEW_POLICY;
  const swap = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const placed = [...new Set(v.flatMap((x) => (typeof x === "string" && ids.has(x) ? [ids.get(x)!] : [])))];
      return placed.length ? placed : "ceo";
    }
    if (typeof v === "string" && UUID.test(v)) return ids.get(v) ?? "ceo";
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
    return v;
  };
  const r = ReviewPolicySchema.safeParse(swap(policy));
  return r.success ? normalisePolicyMarked(r.data, marks) : DEFAULT_REVIEW_POLICY;
}

/** Cheap DB preconditions checked before any external pointer fetches or writes (BOS-3613). */
export async function checkImportPreconditions(db: Db, pkg: Package, opts: { name?: string; fundingSourceId?: string | null } = {}) {
  const name = opts.name?.trim() || pkg.company.name;
  if (opts.fundingSourceId) {
    const [source] = await db.select({ name: fundingSources.name, provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, opts.fundingSourceId));
    if (!source) throw new ImportError(400, "No such funding source.");
    // BOS-4794: the chosen account must fit every imported agent's program, the same rule the agent form saves with.
    const misfits = pkg.agents.filter((a) => harnessProviderProblem(a.agentKind, source.provider, source.kind));
    if (misfits.length) {
      const names = misfits.map((a) => `${a.name} (${harnessLabel(a.agentKind)})`).join(", ");
      const first = harnessProviderProblem(misfits[0]!.agentKind, source.provider, source.kind);
      throw new ImportError(400, `The account ${source.name} (${providerLabel(source.provider)}) can't run these agents: ${names}. ${first} Pick an account that fits them, or import without an account and set each agent's account afterwards.`);
    }
  }
  if ((await db.select({ id: companies.id }).from(companies).where(eq(companies.name, name))).length) throw new ImportError(409, `There's already a company called ${name}. Pick another name.`);
}

/** Creates the package as a new company in one transaction. Every agent starts paused. */
export async function applyPackage(db: Db, pkg: Package, opts: { name?: string; fundingSourceId?: string | null; allowStackServices?: boolean; /** BOS-3268: agent name → template id or "keep", for agents from another tool; no entry takes the suggestion. */ templates?: Record<string, string> } = {}) {
  const name = opts.name?.trim() || pkg.company.name;
  // BOS-3268: each agent from another tool gets a template's instructions (its own kept on a wiki page) or, kept as is, a ticket for the CEO.
  const plans = pkg.agents.map((a) => {
    if (a.imported !== "paperclip" || !a.instructions) return { a, templateId: null as string | null, rewrite: false };
    const templateId = resolveChoice(a, opts.templates?.[a.name]).templateId;
    // Kept as is: a ticket only when its instructions name the old tool, so a CEO with plain instructions isn't given busywork.
    return { a, templateId, rewrite: !templateId && oldToolLines(a.instructions, 1).length > 0 };
  });
  const rewrites = plans.filter((p) => p.rewrite);
  const ticked = opts.allowStackServices === true;
  const flags = await Promise.all(pkg.toolServers.map((t) => reachesStack(t.url)));
  // The tick says the owner allows private addresses for the servers the preview flagged, and only those: a public name
  // the package also lists stays untrusted, so re-pointing it later can't open the stack network (BOS-708). A server the
  // preview didn't flag stays untrusted even when ticked, and so does one whose host isn't really meant for a private
  // address (allowsPrivate fails closed on a lookup error).
  const trustPrivate = await Promise.all(
    pkg.toolServers.map(async (t, i) => ticked && flags[i] === true && (await allowsPrivate(t.url))),
  );
  const onStack = pkg.toolServers.filter((_, i) => flags[i]);
  if (!ticked && onStack.length)
    throw new ImportError(400, `Tool server${onStack.length > 1 ? "s" : ""} ${onStack.map((t) => `"${t.name}" (${sendableAddress(t.url) ?? t.url})`).join(", ")} point${onStack.length > 1 ? "" : "s"} at Boss Man's own services or a private-network address, which could give the company's runner a direct path to them. Tick the box to allow it, or remove ${onStack.length > 1 ? "them" : "it"} from the package.`);
  // A project's git address in a package is treated the same way (BOS-708, Jane's finding): the preview flags the ones that
  // reach the stack, and only the tick lets them keep a private address. The owner's own git address stays trusted.
  const gitFlags = await Promise.all(pkg.projects.map((p) => (p.repoUrl ? reachesStack(p.repoUrl) : false)));
  const onStackGit = pkg.projects.filter((_, i) => gitFlags[i]);
  if (!ticked && onStackGit.length)
    throw new ImportError(400, `Project git address${onStackGit.length > 1 ? "es" : ""} ${onStackGit.map((p) => `"${p.name}" (${gitHostAddress(p.repoUrl!) ?? p.repoUrl})`).join(", ")} point${onStackGit.length > 1 ? "" : "s"} at Boss Man's own services or a private-network address, which could give the company's runner a direct path to them. Tick the box to allow ${onStackGit.length > 1 ? "them" : "it"}, or remove ${onStackGit.length > 1 ? "them" : "it"} from the package.`);
  // Trust a package's git host for private only when the preview flagged it, the owner ticked, and it really resolves private.
  const gitTrust = await Promise.all(pkg.projects.map(async (p, i) => ticked && gitFlags[i] === true && !!p.repoUrl && (await allowsPrivate(p.repoUrl))));
  await checkImportPreconditions(db, pkg, opts);
  // BOS-2242: the company's own settings, screened the same way as for the preview.
  const companySettings = await screenSettings(db, pkg.settings, pkg.agents);
  // BOS-3464: the watchdog's limits from the package, screened like the other safeguards.
  const watchdog = screenWatchdog(pkg.company.watchdog);

  return db.transaction(async (tx) => {
    // Source ids and folder names → new ids. lost on restart, harmless because they live only for this one import call.
    const agentId = new Map<string, string>();
    const agentRef = new Map<string, string>();
    const projectId = new Map<string, string>();
    const objectiveId = new Map<string, string>();
    const milestoneId = new Map<string, string>();
    const featureId = new Map<string, string>();
    const ticketId = new Map<string, string>();
    const columnsOf = new Map<string, Array<{ id: string; systemState: string }>>();

    // Tickets keep their numbers (a repeat gets a new one); tickets without one are numbered after the highest.
    const seen = new Set<number>();
    const numberOf = new Map(pkg.tickets.map((t) => [t.ref, t.number && !seen.has(t.number) && seen.add(t.number) ? t.number : null]));
    // A package may tighten the owner's safeguards but never loosen them (BOS-754, BOS-762): approving
    // engagements keeps its default (on), each review policy keeps the default's owner sign-offs and plan
    // approvals, and the watchdog starts on for a new company. The checklist says what the package asked
    // for, so the owner can loosen it on purpose.
    const tightened: string[] = [];
    if (pkg.company.ownerApprovesEngagements === false) tightened.push("Kept on: your approval before this company takes on work for another company. The package had it switched off.");
    if (pkg.company.watchdog?.enabled === false) tightened.push("Kept on: the Scrum Master watchdog, which checks the board for stuck work. The package had it switched off. To change it, use Settings → Watchdog.");
    const listed = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]!);
    // The company's policy is floored against the default; each project's override against the company's
    // (BOS-818). The default has a security review at high and critical (BOS-824); the company's own
    // policy adds whatever else it has, which is what a project override would otherwise drop.
    const floored = (policy: ReviewPolicy, project?: { name: string; floor: ReviewPolicy }) => {
      const r = noLooserThan(policy, project?.floor);
      if (r.tightened.length)
        tightened.push(
          `Kept on${project ? ` in project ${project.name}` : ""}: ${listed(r.tightened)}. The package had ${r.tightened.length > 1 ? "them" : "it"} switched off. To change ${r.tightened.length > 1 ? "them" : "it"}, use ${project ? "the project's review settings" : "Settings → Reviews"}.`,
        );
      return r.policy;
    };
    const [c] = await tx
      .insert(companies)
      // BOS-3269: importedAt marks this as an import after the "Finish moving in" list existed, so the list shows and no
      // separate card is raised. importWishes is written below, once the parked tickets have their new ids.
      .values({ name, mission: pkg.company.mission ?? null, goalCheckDays: pkg.company.goalCheckDays, ticketPrefix: pkg.company.ticketPrefix ?? defaultTicketPrefix(name), ...(pkg.company.standingRules ? { standingRules: pkg.company.standingRules, standingRulesBy: "import", standingRulesAt: new Date() } : {}), nextTicketNumber: Math.max(0, ...seen) + 1 + (pkg.projects.length ? rewrites.length : 0), importedAt: new Date(), watchdog: watchdog.settings, maxRunMinutes: DEFAULT_MAX_RUN_MINUTES })
      .returning();
    // companies.id is the database's own default (gen_random_uuid), so a missing row means the insert did not
    // take at all, not that the id was blank. Say so plainly instead of dereferencing undefined and letting
    // the caller read a generic failure or a company with no id (BOS-927).
    if (!c) throw new ImportError(500, "The import could not create the company: the database returned no row for it, so nothing was saved. Try the import again.");
    const companyId = c.id;
    // BOS-5087 review: an imported company is a new company too, so its tokens need a real test before they tick.
    await tx.insert(settings).values({ key: tokenChecksKey(companyId), value: NEW_COMPANY_TOKEN_CHECKS }).onConflictDoNothing();

    // BOS-3586: when the owner names no account for the import, each imported agent is saved paid from a
    // subscription that can run it when one is connected, so none starts unpaid. A named account is kept as given;
    // a pay-as-you-go account is never linked automatically. BOS-3586 review: only an account the imported company
    // can use is linked (the import grants no secrets, so a source with another company's secret is not usable).
    const fundingRows = opts.fundingSourceId ? [] : await tx.select().from(fundingSources);
    for (const { a, templateId } of plans) {
      const fundingSourceId = opts.fundingSourceId ?? (await fittingSubscriptionForCompany(tx, companyId, a.agentKind, a.model ?? "", fundingRows))?.id ?? null;
      const [row] = await tx
        .insert(agents)
        .values({ companyId, name: a.name, role: a.role, title: a.title ?? null, template: templateId ?? a.template ?? null, duty: a.duty ?? null, agentKind: a.agentKind, model: a.model ?? null, thinking: a.thinking ?? null, instructions: (templateId && templateInstructions(templateId)) || (a.instructions ?? null), fundingSourceId, paused: true, avatarAt: a.avatar ? new Date() : null })
        .returning();
      agentId.set(a.slug, row!.id);
      if (a.ref) agentRef.set(a.ref, row!.id);
      if (a.avatar) await tx.insert(agentAvatars).values({ agentId: row!.id, bytes: Buffer.from(a.avatar.bytes), type: a.avatar.type });
    }
    for (const a of pkg.agents) if (a.reportsTo && agentId.has(a.reportsTo)) await tx.update(agents).set({ reportsTo: agentId.get(a.reportsTo)! }).where(eq(agents.id, agentId.get(a.slug)!));
    // An older package marks reviewers on the agent; its "marked" cells name them instead (BOS-198).
    const marks: Partial<Record<ReviewKind, string[]>> = {};
    for (const a of pkg.agents) if (a.reviewKind && (REVIEW_KINDS as readonly string[]).includes(a.reviewKind)) (marks[a.reviewKind as ReviewKind] ??= []).push(agentId.get(a.slug)!);
    const companyPolicy = floored(remapPolicy(pkg.company.reviewPolicy, agentRef, marks));
    await tx.update(companies).set({ reviewPolicy: companyPolicy }).where(eq(companies.id, companyId));

    for (const s of pkg.skills) {
      const m = s.meta;
      // A package is a file from outside, so it can never claim a skill is Boss Man's built-in text (BOS-2631
      // security review): only seeding writes source "builtin". Anything it asks for is stored as a normal upload.
      const source = m?.source === "link" || m?.source === "retro" || m?.source === "written" ? m.source : "upload";
      const [row] = await tx
        .insert(skills)
        .values({ companyId, name: s.name, description: s.description, source, sourceUrl: m?.sourceUrl ?? null, sourceRef: m?.sourceRef ?? null, pack: m?.pack ?? null, packUrl: m?.packUrl ?? null, requiresAddons: m?.requiresAddons ?? null, files: s.files, sizeBytes: s.bytes })
        .returning();
      const holders = (m?.agents ?? []).map((slug) => agentId.get(slug)).filter((x): x is string => !!x);
      if (holders.length) await tx.insert(agentSkills).values(holders.map((id) => ({ agentId: id, skillId: row!.id })));
    }

    const githubCi = await unchosenGithubCi(tx as unknown as Db, companyId);
    for (const [pi, p] of pkg.projects.entries()) {
      const { slug, columns, reviewPolicy, ...fields } = p;
      const [row] = await tx
        .insert(projects)
        .values({ companyId, githubCi, ...fields,allowPrivate: gitTrust[pi] === true, reviewPolicy: reviewPolicy === undefined || reviewPolicy === null ? null : floored(remapPolicy(reviewPolicy, agentRef, marks), { name: fields.name, floor: companyPolicy }) })
        .returning();
      projectId.set(slug, row!.id);
      // BOS-3670: imported projects with a repository are marked connecting inside the import transaction so runs fail
      // closed until the repository's instruction files are scanned, reviewed and answered (never baselined as existing).
      if (row!.repoUrl) await tx.insert(settings).values({ key: instructionStateKey(row!.id), value: connectPendingState() }).onConflictDoNothing();
      columnsOf.set(row!.id, await tx.insert(workflowColumns).values(columns.map((col, i) => ({ projectId: row!.id, name: col.name, systemState: col.systemState, wipLimit: col.wipLimit ?? null, position: i }))).returning({ id: workflowColumns.id, systemState: workflowColumns.systemState }));
    }

    for (const o of pkg.plan.objectives) {
      const [row] = await tx.insert(objectives).values({ companyId, title: o.title, priority: o.priority, status: o.status, projectId: (o.project && projectId.get(o.project)) || null }).returning();
      objectiveId.set(o.ref, row!.id);
      if (o.keyResults.length) {
        const made = await tx.insert(keyResults).values(o.keyResults.map((k) => ({ objectiveId: row!.id, title: k.title, target: k.target ?? null, current: k.current ?? null, unit: k.unit ?? null, method: k.method, checkSpec: k.checkSpec ?? null }))).returning({ id: keyResults.id });
        // History comes along; agents are not portable, so an agent's reading keeps no agent (BOS-2458).
        const history = o.keyResults.flatMap((k, i) => k.readings.map((r) => ({ keyResultId: made[i]!.id, value: r.value, at: new Date(r.at), byKind: r.by === "the owner" ? "owner" : r.by === "automatic check" ? "check" : "agent", agentId: null })));
        if (history.length) await tx.insert(keyResultReadings).values(history);
      }
      for (const m of o.milestones) {
        const [ms] = await tx.insert(milestones).values({ objectiveId: row!.id, title: m.title, targetDate: m.targetDate ?? null, horizon: m.horizon ?? null }).returning();
        milestoneId.set(m.ref, ms!.id);
      }
    }
    // Parents first, since a subfeature points at its parent.
    const feats = [...pkg.plan.features].sort((a, b) => Number(!!a.parent) - Number(!!b.parent));
    for (const f of feats) {
      const [row] = await tx
        .insert(features)
        .values({ companyId, title: f.title, description: f.description ?? null, status: f.status, effort: f.effort ?? null, parentId: (f.parent && featureId.get(f.parent)) || null, objectiveId: (f.objective && objectiveId.get(f.objective)) || null, milestoneId: (f.milestone && milestoneId.get(f.milestone)) || null })
        .returning();
      featureId.set(f.ref, row!.id);
    }

    // The import tick lets a packaged tool server point at a private address, so trust it for private from then on
    // (BOS-708): the guard keeps its private addresses instead of dropping them when its name is re-pointed.
    if (pkg.toolServers.length) await tx.insert(mcpServers).values(pkg.toolServers.map((t, i) => ({ companyId, ...t, secretEnv: t.secretEnv ?? null, allowPrivate: trustPrivate[i] === true })));

    // Deploy targets and the company's own permission rules (BOS-2169). No secret is created or granted; the checklist lists them.
    const extras = screenExtras(pkg);
    if (extras.targets.length)
      await tx.insert(deployTargets).values(
        extras.targets.map((t) => ({ companyId, name: t.name, kind: t.kind, endpoint: t.endpoint.trim(), isProduction: t.isProduction, rules: t.rules.requiresApproval === true ? { requiresApproval: true } : {} })),
      );
    const agentByName = new Map(pkg.agents.map((a) => [a.name, agentId.get(a.slug)!]));
    if (extras.rules.length)
      await tx.insert(policyRules).values(
        extras.rules.map((r, i) => ({ companyId, name: r.name, trigger: "permission", condition: { ...r.match, ...(r.agentNames ? { agentIds: r.agentNames.map((n) => agentByName.get(n)!) } : {}) }, outcome: r.outcome, position: i, createdAt: new Date(), createdBy: "import" })),
      );

    await applySettings(tx as unknown as Db, companyId, companySettings, (slug) => agentId.get(slug));
    await applyNotes(tx as unknown as Db, companyId, pkg.agentNotes.keep, (slug) => agentId.get(slug));

    const packageRefs = new Set(pkg.tickets.map((x) => x.ref));
    let parkedCount = 0;
    const parkedRows: Array<{ id: string; title: string; ref: string | null }> = [];
    for (const t of pkg.tickets) {
      const project = projectId.get(t.project);
      if (!project) throw new ImportError(400, `Ticket "${t.title}" is in project "${t.project}", which isn't in the package.`);
      // BOS-3254: an imported ticket must not start or raise cards by itself. Blocked is kept only when every blocker came
      // over as a link: otherwise nothing holds it, and the "nothing holds it any more" sweep (releaseStrandedBlocked) moves
      // it to Ready ten minutes later. Review is parked too: a Review ticket opens its reviews and the owner's "Approve and
      // merge" card, and an imported branch is not on this server. Both wait in Backlog with a note for the CEO to place.
      const unplacedBlock = t.state === "blocked" && (t.waitsOn.length === 0 || t.waitsOn.some((r) => !packageRefs.has(r) || r === t.ref));
      const parkWhy = unplacedBlock ? "It was Blocked in the old system, and what it waited on did not come over." : t.state === "review" ? "It was In review in the old system." : null;
      const state = parkWhy ? "backlog" : t.state;
      if (parkWhy) parkedCount++;
      // A ref like HOL-228 stays searchable; Boss Man's own ids mean nothing on another server.
      const body = UUID.test(t.ref) ? (t.body ?? null) : `${t.body ? `${t.body}\n\n` : ""}Imported from ${t.ref}`;
      const assignee = t.assignee && t.assignee !== "owner" ? (agentId.get(t.assignee) ?? null) : null;
      const created = t.createdAt && !Number.isNaN(Date.parse(t.createdAt)) ? new Date(t.createdAt) : undefined;
      const [row] = await tx
        .insert(tickets)
        .values({
          companyId,
          projectId: project,
          title: t.title,
          number: numberOf.get(t.ref) ?? null,
          body,
          systemState: state,
          ...(parkWhy ? { stateNote: `Parked in Backlog by the import: ${parkWhy} Check it, then move it to where it belongs.`, stateNoteAt: new Date() } : {}),
          outcome: t.outcome ?? null,
          risk: t.risk ?? null,
          columnId: columnsOf.get(project)!.find((col) => col.systemState === state)?.id ?? null,
          featureId: (t.feature && featureId.get(t.feature)) || null,
          milestoneId: (t.milestone && milestoneId.get(t.milestone)) || null,
          assigneeAgentId: assignee,
          assignedToOwner: t.assignee === "owner",
          acceptanceCriteria: t.acceptanceCriteria.filter((x) => x.trim()),
          branch: t.branch ?? null,
          ...(created ? { createdAt: created } : {}),
        })
        .returning();
      ticketId.set(t.ref, row!.id);
      if (parkWhy) parkedRows.push({ id: row!.id, title: t.title, ref: UUID.test(t.ref) ? null : t.ref });
    }
    await initialiseImportedMilestones(tx, [...milestoneId.values()]);
    for (const t of pkg.tickets) {
      const id = ticketId.get(t.ref)!;
      if (t.parent && ticketId.has(t.parent)) await tx.update(tickets).set({ parentTicketId: ticketId.get(t.parent)! }).where(eq(tickets.id, id));
      const blockers = t.waitsOn.map((r) => ticketId.get(r)).filter((x): x is string => !!x && x !== id);
      for (const b of blockers) await addTicketDependency(tx as unknown as Db, { companyId, blockedTicketId: id, blockerTicketId: b, actor: { type: "system" } });
      if (t.conversation.length)
        await tx.insert(ticketMessages).values(
          t.conversation.map((m) => ({ companyId, ticketId: id, author: m.author, agentId: (m.agent && agentId.get(m.agent)) || null, text: m.text, ...(m.author === "system" && m.from ? { delivery: `from:${m.from}` } : {}), ...(m.at && !Number.isNaN(Date.parse(m.at)) ? { createdAt: new Date(m.at) } : {}) })),
        );
    }

    // BOS-3268: an agent kept as is gets one ticket for the CEO, in the package's first project, numbered after the others.
    const noTicket: string[] = [];
    const firstProject = pkg.projects[0] ? projectId.get(pkg.projects[0].slug) : undefined;
    const ceoId = pkg.agents.find((x) => x.role === "ceo" && agentId.has(x.slug));
    let nextNumber = Math.max(0, ...seen) + 1;
    for (const { a } of rewrites) {
      if (!firstProject) {
        noTicket.push(a.name);
        continue;
      }
      const t = rewriteTicket(a.name, oldToolLines(a.instructions));
      const [rewrite] = await tx
        .insert(tickets)
        .values({
          companyId,
          projectId: firstProject,
          title: t.title,
          number: nextNumber++,
          body: t.body,
          systemState: "backlog",
          columnId: columnsOf.get(firstProject)!.find((col) => col.systemState === "backlog")?.id ?? null,
          assigneeAgentId: ceoId ? agentId.get(ceoId.slug)! : null,
          assignedToOwner: false,
          acceptanceCriteria: [],
        })
        .returning({ id: tickets.id });
      // BOS-4987 review: Boss Man opened this ticket on import, so it is not the owner's first task.
      if (rewrite) await markSystemTicket(tx as unknown as Db, companyId, rewrite.id);
    }
    // The old instructions of an agent that got a template stay on a wiki page, for reference.
    const oldPages = plans
      .filter((p) => p.templateId && p.a.instructions)
      .map((p) => ({ slug: `imported/${p.a.slug}-imported-instructions`, folder: "Imported", title: `Imported instructions: ${p.a.name}`, body: `The instructions ${p.a.name} came with, kept for reference. ${p.a.name} now works from the ${p.templateId} role template.\n\n${p.a.instructions}`.slice(0, MAX_BODY), ticket: null }));
    const pages = pkg.wiki.length + oldPages.length
      ? await tx
          .insert(wikiPages)
          .values(
            [...pkg.wiki, ...oldPages].map((w) => {
              const slug = w.slug.split("/").map(slugify).join("/");
              return {
                companyId,
                slug,
                folder: w.folder,
                title: w.title,
                body: w.body,
                // BOS-3462: restore the company-wide lessons only on their reserved row, never on an arbitrary page.
                ...(slug === COMPANY_LESSONS_SLUG && "companyLessons" in w && w.companyLessons ? { companyLessons: w.companyLessons } : {}),
                ticketId: (w.ticket && ticketId.get(w.ticket)) || null,
              };
            }),
          )
          .onConflictDoNothing()
          .returning({ id: wikiPages.id, title: wikiPages.title, body: wikiPages.body })
      : [];
    // An imported page keeps its imported text as its first version (BOS-430), so its first edit
    // doesn't make the original the one version nobody can get back.
    if (pages.length) await tx.insert(wikiRevisions).values(pages.map((p) => ({ pageId: p.id, title: p.title, body: p.body })));

    // BOS-3269: what the "Finish moving in" list will tick from live facts. Secrets by name and env name only. The
    // network step names the private or stack services the package brought (their rows are trusted when they came in
    // past the tick, so the step shows done), and the tickets step names every parked ticket with its new id.
    const slugName = (slug: string) => pkg.agents.find((a) => a.slug === slug)?.name ?? slug;
    const privateServices = [
      ...pkg.toolServers.filter((_, i) => flags[i]).map((t) => ({ name: t.name, address: sendableAddress(t.url) ?? t.url })),
      ...pkg.projects.filter((_, i) => gitFlags[i]).map((p) => ({ name: p.name, address: gitHostAddress(p.repoUrl!) ?? p.repoUrl! })),
    ];
    // Agents are matched by id, so renaming one doesn't lose its step (BOS-3269 review); the name is kept for the lines.
    const wishedAgents = plans.map((p) => ({ id: agentId.get(p.a.slug)!, name: p.a.name }));
    const wishes: ImportWishes = {
      secrets: pkg.secrets.map((s) => ({ name: s.name, envName: s.envName, agents: s.agents.map(slugName) })),
      funding: { agents: wishedAgents },
      unpause: { agents: wishedAgents },
      network: privateServices,
      parkedTickets: parkedRows,
    };
    await tx.update(companies).set({ importWishes: wishes }).where(eq(companies.id, companyId));

    // What the owner still has to do, for the company page's import summary. The "Finish moving in" list is raised
    // from importWishes above, not from this summary.
    const checklist = [
      ...(pkg.company.standingRules ? [`Standing rules came in as plain notes every run reads (they grant no permissions). Read them in Settings and change what doesn't fit:\n${pkg.company.standingRules}`] : []),
      ...pkg.secrets.map((s) => `Add the secret "${s.name}" and grant it as ${s.envName}${s.agents.length ? ` to ${s.agents.map(slugName).join(", ")}` : ""}.`),
      ...extras.lines,
      ...companySettings.lines,
      ...companySettings.todo,
      ...watchdog.lines,
      ...(notesLine(pkg.agentNotes.keep) ? [notesLine(pkg.agentNotes.keep)!] : []),
      ...pkg.agentNotes.skipped,
      ...(opts.fundingSourceId ? [] : ["Give each agent a funding source."]),
      ...pkg.skills.filter((s) => s.files.some((f) => SCRIPT.test(f.path))).map((s) => `Read the scripts in the skill ${s.name} before agents use it.`),
      ...skillLines(pkg, "done"),
      ...(parkedCount ? [`${parkedCount} imported ticket${parkedCount === 1 ? " was" : "s were"} parked in Backlog (they were Blocked with blockers that did not come over, or In review). Each has a note; move them on when you are ready.`] : []),
      ...(plans.some((p) => p.templateId) ? [`${plans.filter((p) => p.templateId).map((p) => p.a.name).join(", ")} now work from a Boss Man role template; the instructions they came with are on wiki pages under Imported.`] : []),
      ...(rewrites.length && firstProject ? [`${rewrites.map((p) => p.a.name).join(", ")} kept the instructions they came with. There is a ticket for the CEO to rewrite each one for Boss Man.`] : []),
      ...(noTicket.length ? [`${noTicket.join(", ")} kept the instructions they came with, and the package has no project to hold a ticket: ask the CEO to rewrite them.`] : []),
      "Every imported agent is paused: check its model and instructions, then unpause it.",
      ...tightened,
    ];
    const fetchedSkills = pkg.fetchedSkills.map((s) => ({
      name: s.name,
      folder: s.folder,
      sourceUrl: s.sourceUrl,
      sourceRef: s.sourceRef,
      files: s.files,
      agentIds: s.agents.map((slug) => agentId.get(slug)).filter((x): x is string => !!x),
    }));
    return { companyId, name, agentIds: [...agentId.values()], wikiPageIds: pages.map((p) => p.id), checklist, notesCame: pkg.agentNotes.keep.length, notesSkipped: pkg.agentNotes.skipped, fetchedSkills };
  });
}
