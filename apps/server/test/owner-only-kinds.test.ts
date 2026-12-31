import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";
import { ALERT_KIND_NAMES, ALERT_KINDS, type AlertKind } from "../src/services/alert-kinds.js";
import { CHECK_AGAIN, ceoAnswerRefusal, OWNER_ONLY_ANSWER_TYPES, OWNER_ONLY_KINDS, routeAgentCard, type OwnerOnlyKind } from "../src/services/card-check.js";

/**
 * BOS-4558: a card or alert may be the owner's alone only when it needs the owner's own hands. Every one of
 * them is listed here with its reason, and the kinds are read from the code, so a new one fails until it is
 * listed. Add a reason only if it is true; otherwise send the new kind to the CEO first.
 */
type Reason = "permission" | "money" | "secret" | "sign-off" | "host step";

/** Alert kinds that can reach the owner (`topRung: "owner"`). null: none of the five, see NO_REASON. */
const ALERTS: Partial<Record<AlertKind, Reason | null>> = {
  run_time_limit: "money",
  github_watch: "secret",
  release_result_watch_unreadable: "secret",
  account_limit: "secret",
  account_used_up_owner: "money",
  ceo_blocked_owner: "host step",
  no_progress: null,
  server_freezes: "host step",
  runner_memory_over: "host step",
  reserved_memory_near: "host step",
  google_signin: "secret",
  chatgpt_signin: "secret",
  google_agy_stopped_owner: null,
  idle_slots_owner: null,
  daily_backup_stale: "host step",
  host_warning_owner: "host step",
  sweep_step_failing: "host step",
  token_expiry: "secret",
  spend_rate: "money",
  review_hold_unreleased_owner: null,
  fault_owner: null,
  // The catch-all row. Its one use is the spending cap that can't be measured (pinned below).
  owner: "money",
};

/** The `ownerOnly` marks an agent may put on a question card. */
const MARKS: Record<OwnerOnlyKind, Reason | null> = {
  secret: "secret",
  money: "money",
  host: "host step",
  signoff: "sign-off",
  owner_setup: "host step",
  owner_choice: null,
};

/** Card types only the owner may answer, whatever tier the row is on. */
const ALWAYS_OWNER: Record<string, Reason | null> = {
  deploy: "sign-off",
  self_deploy: "host step",
  owner_todo: "host step",
  owner_setup: "host step",
  maintenance: "host step",
  deploy_wait: "host step",
  hire: "sign-off",
  instructions: "sign-off",
  rename: "sign-off",
  standing_rules: "sign-off",
  model_change: "sign-off",
  skill_removal: "sign-off",
  team_plan: "sign-off",
  risk_review: "sign-off",
  engagement: "sign-off",
  // Approving, accepting or signing off work with another company. Raised only once the owner chose to do that
  // themselves ("Straight to me", BOS-3538); at the default the CEO is woken and there is no card.
  engagement_step: "sign-off",
  goal_check: "sign-off",
  feature_portal_hold: "sign-off",
  budget_limit: "money",
  project_cap: "money",
  run_time_limit: "money",
  ticket_cap: "money",
  fence_default: "permission",
  fence_unavailable: "permission",
  guard_unavailable: "permission",
  rule_proposal: "permission",
  report_ready: null,
};

/** Card types that are the owner's alone when the row is on the owner's tier. A question card needs MARKS or steps. */
const OWNER_BY_TIER: Record<string, Reason | "per card"> = {
  permission: "permission",
  question: "per card",
  carried: "sign-off",
  lesson: "sign-off",
  lesson_replace: "sign-off",
  skill: "sign-off",
  workflow_change: "sign-off",
  workflow_check: "sign-off",
  milestone_date: "sign-off",
};

/** Team cards and alert contexts the CEO may settle. */
const TEAM = ["stale_blocker", "stalled_run", "review_loop", "review_stall", "check_stuck", "hung_run", "hung_drain_command"];

/** A place is named `file function-or-key`, so one that is swapped for another in the same file is seen. */
type Listed = Array<[site: string, reason: Reason | null | "per card" | "not a card"]>;

/**
 * Cards written straight into the table that can land on the owner's tier and whose type above doesn't already
 * say why. One entry per insert.
 */
const DIRECT_INSERTS: Listed = [
  ["services/data-health.ts checkWarnings", "host step"],
  ["services/decisions.ts onPermissionRequest", "permission"],
  // The CEO's rewording of a card: it takes the place of the card it rewords.
  ["services/decisions.ts advise", null],
  // "Your answer couldn't reach the runner".
  ["services/decisions.ts answer", null],
  // An agent's own question: it goes to the CEO unless its mark or steps (above) make it the owner's.
  ["services/decisions.ts raise", "per card"],
  // Merge-stuck card: goes to the CEO first by default, or straight to the owner when "Cards and your answers" is "Straight to me" (BOS-5039).
  ["services/decisions.ts raiseMergeStuck", "per card"],
  // `store.insert(entry)` writes the permission log; what it writes to can't be read from the call.
  ["services/permission-log.ts decision", "not a card"],
  // Disk cap, low host disk, scratch-total, OpenCode over-cap, prune-failure and combined total-over cards: each warns about host disk use and names the runner settings to change.
  ...Array<Listed[number]>(6).fill(["services/disk.ts onReport", "host step"]),
  // An engagement_step card (above): its fields are built just before the insert.
  ["services/engagement-cards.ts put", "sign-off"],
  // The repeated-failure and review-loop fallbacks (null) and the account-limit one: used only with no alert ladder.
  ["services/loop-guards.ts failure", "secret"],
  ["services/loop-guards.ts failure", null],
  ["services/loop-guards.ts reviewRound", null],
  // The stuck merge check: the CEO may answer it wherever it sits.
  ["services/review-common.ts raiseCheckStuck", null],
  ["services/runners.ts apply", "money"],
  ["services/self-deploy.ts raise", "host step"],
  // Straight-to-me alert card (BOS-5039): raised only when the owner chose "Straight to me" for update/host or security alerts.
  ["services/work-kind-settings.ts raiseStraightCard", "host step"],
];

/**
 * Alerts that start with the owner, whatever their row says: each `from: "owner"` and each kind passed to
 * ownerFollowUp, with the kind read from the code. A kind here must be in ALERTS above.
 */
const OWNER_STARTS: string[] = [
  "services/alert-ladder.ts ceo_blocked_owner",
  "app.ts google_agy_stopped_owner",
  "app.ts google_signin",
  "services/account-used-up.ts account_used_up_owner",
  "services/chatgpt-signin.ts chatgpt_signin",
  "services/daily-backup.ts daily_backup_stale",
  "services/github-watch.ts github_watch",
  "services/host-warnings.ts host_warning_owner",
  "services/idle-slots-alert.ts idle_slots_owner",
  "services/run-time-limit.ts run_time_limit",
  "services/server-health.ts server_freezes",
  "services/spend-rate.ts spend_rate",
  "services/stuck-ledger.ts fault_owner",
  "services/sweep-step-guard.ts sweep_step_failing",
  "services/token-expiry.ts token_expiry",
  // Not alerts of their own: a wait for the owner's reply, and the helper that raises its callers' kinds (read above).
  "services/event-waits.ts spec (no kind)",
  "services/owner-follow-up.ts ownerFollowUp (no kind)",
  // standInFor answers "scrum_master" or "ceo"; an "owner" added there is read as a start of its own.
  "services/owner-replies.ts standIn (from can't be read)",
  // Ticket moves, where `from` is a ticket state.
  ...Array<string>(3).fill("services/watching-state.ts watchingPlan (from can't be read)"),
];

/**
 * Every other place that can make a card the owner's: a stuck-work fault that goes to the owner (`toOwner`,
 * `blocksOwner`), a ladder lifted to the owner (`topRung`), and each use of a kind that has no reason or of the
 * catch-all `owner`.
 */
const OWNER_ROUTES: Array<[site: string, reason: Reason | null | "passes on" | "not a card"]> = [
  // A fault becomes the owner's kind, or keeps to the fixer.
  ["services/stuck-ledger.ts raiseFault kind fault_owner", "passes on"],
  ["services/idle-slots-alert.ts raise toOwner", null], // BOS-4872 takes this one out
  // BOS-4262: git-host push refusals (expired/revoked token, billing, permissions) start directly with the owner.
  ["services/review-ctx.ts ref toOwner", "secret"],
  ["services/review-holds.ts chaseReadyHolds toOwner", null],
  ["services/stuck-ledger-handover.ts signed-off-not-in-review blocksOwner", null],
  ["services/stuck-ledger-runs.ts plan-approved-no-run blocksOwner", null],
  ["services/stuck-ledger-runs.ts owner-answer-no-result blocksOwner", null],
  ["services/stuck-ledger.ts blocker-done-not-moved blocksOwner", null],
  ["services/stuck-ledger.ts found toOwner", "passes on"],
  ["services/stuck-ledger.ts regular-job-not-started blocksOwner", null],
  ["services/stuck-line-rules.ts eventRule blocksOwner", "passes on"],
  ["services/stuck-line-rules.ts shared-check-failure owner", null],
  ["services/stuck-line-rules.ts shared-gate-fault owner", "host step"],
  ["services/stuck-line-rules.ts no-landing blocksOwner", null],
  ["services/stuck-line-rules.ts queue-growing blocksOwner", null],
  // The ledger's own cards about itself.
  ...Array<[string, null]>(3).fill(["services/stuck-ledger.ts ladder kind fault_owner", null]),
  ...Array<[string, null]>(3).fill(["services/stuck-ledger.ts ladder topRung", null]),
  // The CEO hands a card up, or "Straight to me" (BOS-5039) lifts a CEO-ceiling card to the owner.
  ["services/alert-ladder.ts escalate topRung", "passes on"],
  ["services/alert-ladder.ts place topRung", "passes on"],
  ["services/alert-ladder.ts offerAgain topRung", "passes on"],
  ["app.ts googleSignin kind google_agy_stopped_owner", null],
  ["services/idle-slots-alert.ts alert kind idle_slots_owner", null],
  ...Array<[string, null]>(2).fill(["services/no-progress.ts raise kind no_progress", null]),
  // A spending cap Boss Man can't measure.
  ["services/scheduler.ts budgetCoverageNotices kind owner", "money"],
  ["services/permission-store.ts mostAskedCards toOwner", "not a card"],
  ["services/skill-proposals.ts skillProposalsService toOwner", "not a card"],
];

/** Owner-only today for none of the five reasons (named on BOS-4558). This list must not grow. */
const NO_REASON = [
  "alert fault_owner",
  "alert google_agy_stopped_owner",
  "alert idle_slots_owner",
  "alert no_progress",
  "alert review_hold_unreleased_owner",
  "card report_ready",
  "insert services/decisions.ts advise",
  "insert services/decisions.ts answer",
  "insert services/loop-guards.ts failure",
  "insert services/loop-guards.ts reviewRound",
  "insert services/review-common.ts raiseCheckStuck",
  "mark owner_choice",
  "route app.ts googleSignin kind google_agy_stopped_owner",
  "route services/idle-slots-alert.ts alert kind idle_slots_owner",
  "route services/idle-slots-alert.ts raise toOwner",
  "route services/no-progress.ts raise kind no_progress",
  "route services/no-progress.ts raise kind no_progress",
  "route services/review-holds.ts chaseReadyHolds toOwner",
  "route services/stuck-ledger-handover.ts signed-off-not-in-review blocksOwner",
  "route services/stuck-ledger-runs.ts owner-answer-no-result blocksOwner",
  "route services/stuck-ledger-runs.ts plan-approved-no-run blocksOwner",
  "route services/stuck-ledger.ts blocker-done-not-moved blocksOwner",
  ...Array<string>(3).fill("route services/stuck-ledger.ts ladder kind fault_owner"),
  ...Array<string>(3).fill("route services/stuck-ledger.ts ladder topRung"),
  "route services/stuck-ledger.ts regular-job-not-started blocksOwner",
  "route services/stuck-line-rules.ts no-landing blocksOwner",
  "route services/stuck-line-rules.ts queue-growing blocksOwner",
  "route services/stuck-line-rules.ts shared-check-failure owner",
];

const SRC = join(import.meta.dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const sources = files(SRC).map((file) => {
  const raw = readFileSync(file, "utf8");
  return { rel: file.slice(SRC.length + 1), raw, text: code(raw) };
});

type Node = { type: string; start: number; end: number; [key: string]: any };
type Seen = { rel: string; raw: string; node: Node; up: Node[] };

const isNode = (x: unknown): x is Node => !!x && typeof (x as Node).type === "string";
function visit(rel: string, raw: string, node: Node, up: Node[], out: Seen[]) {
  out.push({ rel, raw, node, up });
  const next = [node, ...up];
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(rel, raw, child, next, out);
  }
}
const nodes: Seen[] = [];
for (const { rel, raw } of sources) visit(rel, raw, parseAst(raw, { lang: "ts" }) as unknown as Node, [], nodes);

const WRAPPERS = ["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"];
const unwrap = (e: Node): Node => (WRAPPERS.includes(e.type) ? unwrap(e.expression) : e);
const keyOf = (p: Node): string | undefined => (p.computed ? undefined : (p.key?.name ?? p.key?.value));
const prop = (object: Node, name: string): Node | undefined => object.properties.find((p: Node) => p.type === "Property" && keyOf(p) === name);

/** The strings an expression can be; null when any branch can't be read. */
function values(expression: Node): string[] | null {
  const e = unwrap(expression);
  if (e.type === "Literal") return typeof e.value === "string" ? [e.value] : [];
  if (e.type !== "ConditionalExpression") return null;
  const a = values(e.consequent);
  const b = values(e.alternate);
  return a && b ? [...a, ...b] : null;
}
function mayBeOwner(expression: Node): boolean {
  const e = unwrap(expression);
  if (e.type === "ConditionalExpression") return mayBeOwner(e.consequent) || mayBeOwner(e.alternate);
  if (e.type === "LogicalExpression") return mayBeOwner(e.left) || mayBeOwner(e.right);
  return e.type === "Literal" && e.value === "owner";
}

/** The nearest function, method, variable or object key around a node. */
function nameOf(up: Node[]): string {
  for (const n of up) {
    if (n.type === "FunctionDeclaration") return n.id.name;
    if (n.type === "MethodDefinition" || n.type === "Property") return keyOf(n) ?? "?";
    if (n.type === "VariableDeclarator" && ["ArrowFunctionExpression", "FunctionExpression", "ObjectExpression"].includes(n.init?.type)) return n.id.name;
  }
  return "(top)";
}

/** The kinds a `from` that can be "owner" goes with: when both turn on the same test, only the owner's branch. */
function ownerKinds(raw: string, object: Node, from: Node): string[] | null {
  const kind = prop(object, "kind");
  if (!kind) return null;
  const src = (n: Node) => raw.slice(n.start, n.end);
  const either = (n: Node): string[] => (n.type === "LogicalExpression" && n.operator === "||" ? [...either(n.left), ...either(n.right)] : [src(n)]);
  let k = unwrap(kind.value);
  const f = unwrap(from);
  if (k.type === "ConditionalExpression" && f.type === "ConditionalExpression") {
    if (!mayBeOwner(f.alternate) && either(k.test).includes(src(f.test))) k = k.consequent;
    else if (!mayBeOwner(f.consequent) && src(k.test) === src(f.test)) k = k.alternate;
  }
  return values(k);
}

/** A value that can never send a fault to the owner: false, or a rule's own answer handed on. */
function neverOwner(expression: Node): boolean {
  const e = unwrap(expression);
  if (e.type === "Literal") return e.value === false;
  if (e.type === "ArrowFunctionExpression") return neverOwner(e.body);
  return e.type === "AwaitExpression" && e.argument.type === "CallExpression" && e.argument.callee.property?.name === "blocksOwner";
}

/** An object with an alert's fields, or one handed to something that raises. */
const isAlert = (object: Node, parent: Node | undefined) =>
  object.properties.some((p: Node) => p.type === "Property" && ["question", "why", "dedupeKey"].includes(keyOf(p)!)) ||
  (parent?.type === "CallExpression" && ["raise", "raiseFault", "alert", "fault"].includes(parent.callee.property?.name ?? parent.callee.name));

/** Each `from` that is, or may be, "owner", and the ones in an alert that can't be read. */
function ownerStarts(): string[] {
  const found: string[] = [];
  for (const { rel, raw, node, up } of nodes) {
    if (node.type !== "Property" || keyOf(node) !== "from" || up[0]!.type !== "ObjectExpression") continue;
    const object = up[0]!;
    if (mayBeOwner(node.value)) {
      const kinds = ownerKinds(raw, object, node.value);
      found.push(...(kinds ? kinds.map((k) => `${rel} ${k}`) : [`${rel} ${nameOf(up)} (no kind)`]));
    } else if (values(node.value) === null && isAlert(object, up[1])) {
      found.push(`${rel} ${nameOf(up)} (from can't be read)`);
    }
  }
  return [...found, ...followUps()];
}

/** The kind each caller of ownerFollowUp passes. Any use whose kind can't be read is listed as such. */
function followUps(): string[] {
  const calls = (rel: string, name: string) => nodes.filter((s) => s.rel === rel && s.node.type === "Identifier" && s.node.name === name && s.up[0]!.type !== "VariableDeclarator");
  const kindsOf = (rel: string, call: Node | undefined): string[] => {
    const spec = call?.arguments[0];
    const alert = spec?.type === "ObjectExpression" ? prop(spec, "alert")?.value : undefined;
    const kind = alert?.type === "ObjectExpression" && !alert.properties.some((p: Node) => p.type === "SpreadElement") ? prop(alert, "kind") : undefined;
    const read = kind ? values(kind.value) : null;
    return read ? read.map((k) => `${rel} ${k}`) : [`${rel} (a follow-up whose kind can't be read)`];
  };
  return nodes
    .filter((s) => s.node.type === "Identifier" && s.node.name === "ownerFollowUp" && !["ImportSpecifier", "FunctionDeclaration"].includes(s.up[0]!.type))
    .flatMap(({ rel, node, up }) => {
      const [made, holder] = up;
      if (made!.type !== "CallExpression" || made!.callee !== node) return kindsOf(rel, undefined);
      if (holder!.type === "CallExpression" && holder!.callee === made) return kindsOf(rel, holder);
      if (holder!.type !== "VariableDeclarator") return kindsOf(rel, undefined);
      const uses = calls(rel, holder!.id.name);
      return uses.length ? uses.flatMap((u) => kindsOf(rel, u.up[0]!.type === "CallExpression" && u.up[0]!.callee === u.node ? u.up[0] : undefined)) : kindsOf(rel, undefined);
    });
}

function ownerRoutes(): string[] {
  const pinned = ["owner", ...Object.entries(ALERTS).flatMap(([kind, reason]) => (reason === null ? [kind] : []))];
  const found: string[] = [];
  for (const { rel, node, up } of nodes) {
    const site = (what: string) => `${rel} ${nameOf(up)} ${what}`;
    if (node.type === "AssignmentExpression" && ["toOwner", "blocksOwner", "topRung"].includes(node.left.property?.name)) found.push(site(`${node.left.property.name} =`));
    if (node.type !== "Property" || up[0]!.type !== "ObjectExpression") continue;
    const key = keyOf(node);
    if ((key === "toOwner" || key === "blocksOwner") && !neverOwner(node.value)) found.push(site(key));
    // alert-kinds.ts is the table itself, covered by the first test.
    if (key === "topRung" && rel !== "services/alert-kinds.ts" && mayBeOwner(node.value)) found.push(site(key));
    // stuck-line-rules: eventRule's `owner` option is what its blocksOwner answers with.
    if (key === "owner" && up[1]?.type === "CallExpression" && up[1].callee.name === "eventRule") found.push(site(key));
    // `{ kind: "owner" }` and `{ kind: "owner", by }` name who did something; they raise nothing.
    if (key === "kind" && !up[0]!.properties.every((p: Node) => ["kind", "by"].includes(keyOf(p)!))) {
      for (const kind of values(node.value) ?? []) if (pinned.includes(kind)) found.push(site(`kind ${kind}`));
    }
  }
  return found;
}

const sites = (listed: ReadonlyArray<readonly [string, unknown]>) => listed.map(([site]) => site).sort();

/** The `type` of every member of the DecisionContext union. Throws on a member it can't read. */
function unionTypes(): string[] {
  const head = "export type DecisionContext =";
  const source = readFileSync(join(SRC, "services/decisions.ts"), "utf8");
  expect(source).toContain(head);
  const members: string[] = [];
  let member = "";
  let depth = 0;
  for (const ch of code(source.slice(source.indexOf(head) + head.length))) {
    if ("{([".includes(ch)) depth++;
    if ("})]".includes(ch)) depth--;
    if (depth === 0 && (ch === "|" || ch === ";")) {
      if (member.trim()) members.push(member.trim());
      member = "";
      if (ch === ";") break;
      continue;
    }
    member += ch;
  }
  return members.map((m) => {
    const type = /^\(?\s*\{\s*type:\s*"([a-z_]+)"/.exec(m)?.[1];
    if (!type) throw new Error(`Can't read this DecisionContext member: ${m.slice(0, 80)}`);
    return type;
  });
}

/** Card types: the union, plus any written straight into a card's context without being in it. */
function cardTypes(): string[] {
  const written = sources.flatMap((s) => [...s.text.matchAll(/context:\s*\{\s*type:\s*"([a-z_]+)"/g)].map((m) => m[1]!));
  return [...new Set([...unionTypes(), ...written])].sort();
}

/** What each name a file imports from db/schema stands for, so an alias of `decisions` is still that table. */
const imported = new Map(
  nodes
    .filter((s) => s.node.type === "ImportSpecifier" && /db\/schema(\.js)?$/.test(s.up[0]!.source.value))
    .map((s) => [`${s.rel} ${s.node.local.name}`, s.node.imported.name as string]),
);

/** Every value an object expression may give a key. undefined: it may be absent; null: it can't be read. */
function possible(expression: Node, name: string): Array<Node | null | undefined> {
  const e = unwrap(expression);
  if (e.type === "ConditionalExpression") return [...possible(e.consequent, name), ...possible(e.alternate, name)];
  if (e.type === "LogicalExpression" && e.operator === "&&") return [undefined, ...possible(e.right, name)];
  if (e.type !== "ObjectExpression") return [null];
  let found: Array<Node | null | undefined> = [undefined];
  for (const p of e.properties) {
    // Kept without repeats: a long row of optional spreads would otherwise double the list each time.
    if (p.type === "SpreadElement") found = [...new Set(possible(p.argument, name).flatMap((v) => (v === undefined ? found : [v])))];
    else if (p.computed) found = [null];
    else if (keyOf(p) === name) found = [p.value];
  }
  return found;
}

/** The strings a row can hold, one entry per possible value; null when any is absent or can't be read. */
function strings(expressions: Array<Node | null | undefined>): string[] | null {
  const read = expressions.map((e) => (e ? values(e) : null));
  return read.every((r) => r?.length) ? read.flatMap((r) => r!) : null;
}

/** True only when the row's own text shows it isn't an owner card that still needs listing. */
function needsNoListing(row: Node): boolean {
  const tiers = strings(possible(row, "tier"));
  if (tiers && !tiers.includes("owner")) return true;
  const types = strings(possible(row, "context").flatMap((c) => (c ? possible(c, "type") : [c])));
  return !!types && types.every((t) => t !== "question" && (t in ALWAYS_OWNER || t in OWNER_BY_TIER));
}

/** The rows `.values(...)` is given: one object, an array of them, or what a `.map` callback returns. */
function rowsOf(written: Node): Node[] {
  if (written.type === "ArrayExpression") return written.elements;
  const callback = written.type === "CallExpression" && written.callee.property?.name === "map" ? written.arguments[0] : undefined;
  return [callback?.type === "ArrowFunctionExpression" ? callback.body : written];
}

/**
 * Every insert that could put a card on the owner's tier: read from the insert's own `.values(...)`, and listed
 * whenever that, or the table it writes to, can't be read.
 */
function directInserts(): string[] {
  const found = sources.filter((s) => /insert\s+into\s+"?decisions\b/i.test(s.text)).map((s) => `${s.rel} (raw SQL)`);
  for (const { rel, node, up } of nodes) {
    if (node.type !== "CallExpression" || node.callee.property?.name !== "insert") continue;
    const table = imported.get(`${rel} ${node.arguments[0]?.name}`);
    if (table && table !== "decisions") continue;
    const [member, call] = up;
    const written = table && member!.property?.name === "values" && call!.type === "CallExpression" ? call!.arguments[0] : undefined;
    if (written && rowsOf(written).every(needsNoListing)) continue;
    found.push(`${rel} ${nameOf(up)}`);
  }
  return found;
}

describe("only a card that needs the owner's own hands is owner-only (BOS-4558)", () => {
  it("every alert kind that can reach the owner is listed with its reason", () => {
    const ownerKinds = ALERT_KIND_NAMES.filter((k) => ALERT_KINDS[k].topRung === "owner");
    expect(Object.keys(ALERTS).sort()).toEqual([...ownerKinds].sort());
  });

  it("every alert that starts with the owner is of a kind listed with its reason", () => {
    const starts = ownerStarts();
    for (const start of starts.filter((s) => !s.endsWith(")"))) expect(Object.keys(ALERTS), start).toContain(start.split(" ")[1]);
    expect(starts.sort()).toEqual([...OWNER_STARTS].sort());
  });

  it("every other route to the owner is listed", () => {
    expect(ownerRoutes().sort()).toEqual(sites(OWNER_ROUTES));
  });

  it("every ownerOnly mark is listed with its reason", () => {
    expect(Object.keys(MARKS).sort()).toEqual([...OWNER_ONLY_KINDS].sort());
  });

  it("every card type in the code is classed once, and the owner-only ones have a reason", () => {
    expect([...Object.keys(ALWAYS_OWNER), ...Object.keys(OWNER_BY_TIER), ...TEAM].sort()).toEqual(cardTypes());
    expect(Object.keys(ALWAYS_OWNER).sort()).toEqual([...OWNER_ONLY_ANSWER_TYPES].sort());
  });

  it("every card written straight onto the owner's tier is listed with its reason", () => {
    expect(directInserts().sort()).toEqual(sites(DIRECT_INSERTS));
  });

  it("nothing new is owner-only without one of the five reasons", () => {
    const without = [
      ...Object.entries(ALERTS).filter(([, r]) => r === null).map(([k]) => `alert ${k}`),
      ...Object.entries(MARKS).filter(([, r]) => r === null).map(([k]) => `mark ${k}`),
      ...Object.entries(ALWAYS_OWNER).filter(([, r]) => r === null).map(([k]) => `card ${k}`),
      ...DIRECT_INSERTS.filter(([, r]) => r === null).map(([site]) => `insert ${site}`),
      ...OWNER_ROUTES.filter(([, r]) => r === null).map(([site]) => `route ${site}`),
    ];
    expect(without.sort()).toEqual([...NO_REASON].sort());
  });
});

describe("permission, money, secret, sign-off and host-step cards reach only the owner (BOS-4558)", () => {
  const options = ["Yes", "No"];
  const raiser = { raiserRole: "developer", ceoAvailable: true };

  it("an agent's card with an ownerOnly mark, steps or ownerMustDo goes to the owner, and the CEO can't answer it", () => {
    const asks = [...OWNER_ONLY_KINDS.map((ownerOnly) => ({ ownerOnly })), { steps: ["Open Settings."] }, { ownerMustDo: true as const }];
    for (const ask of asks) {
      expect(routeAgentCard({ ...ask, ...raiser }).tier, JSON.stringify(ask)).toBe("owner");
      expect(ceoAnswerRefusal({ kind: "question", tier: "ceo", options, context: { type: "question", ...ask } }), JSON.stringify(ask)).not.toBeNull();
    }
  });

  it("the CEO can't answer an always-owner card even from the CEO's tier", () => {
    for (const type of Object.keys(ALWAYS_OWNER)) {
      for (const tier of ["ceo", "owner"]) expect(ceoAnswerRefusal({ kind: "approval", tier, options, context: { type } }), `${type} on ${tier}`).not.toBeNull();
    }
  });

  it("the CEO can't answer an owner-tier permission or sign-off card, or an alert that has reached the owner", () => {
    for (const type of Object.keys(OWNER_BY_TIER)) {
      expect(ceoAnswerRefusal({ kind: "approval", tier: "owner", options, context: { type } }), type).not.toBeNull();
    }
    for (const type of TEAM) {
      expect(ceoAnswerRefusal({ kind: "approval", tier: "owner", options: [CHECK_AGAIN], context: { type, ladder: { rung: "owner" } } }, CHECK_AGAIN), type).not.toBeNull();
    }
  });
});
