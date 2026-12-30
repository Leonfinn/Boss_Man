// `node --disable-sigusr1 --import tsx src/canary-main.ts`: exits 0 when the image can run a session of each agent kind it holds (R52),
// fenced wherever the host can fence agents (BOS-321), and every add-on it holds works (docs/12).
// The image holds no Claude code (DR-050): a Claude session needs the ready Claude pack, which CI's
// --network none run doesn't have, so Claude is skipped here and proven by the pack installer instead
// (src/claude-pack-main.ts), which runs the same Claude canary once it has installed the pack.
import "./sigusr1.js";
import { existsSync } from "node:fs";
import { addonList, canaryAddons } from "./addons.js";
import { runCanary, verifyManagedPolicies, type CanaryKind } from "./canary.js";
import { sandboxSelfTest } from "./fence.js";
import { programLaunchFromEnv } from "./program-launch.js";

const sandbox = sandboxSelfTest();
const managedPolicies = verifyManagedPolicies();
// Claude is present only when an executable is pointed at (the pack installer sets CLAUDE_CODE_EXECUTABLE).
const claudeBin = process.env.CLAUDE_CODE_EXECUTABLE;
const claudePresent = !!claudeBin && existsSync(claudeBin);
const kinds: CanaryKind[] = [...(claudePresent ? (["claude"] as const) : []), "codex", "opencode"];
const skipped: CanaryKind[] = claudePresent ? [] : ["claude"];
// One at a time, so a failure is the kind's own and not two sessions crowding each other.
const sessions: Partial<Record<CanaryKind, Awaited<ReturnType<typeof runCanary>>>> = {};
for (const kind of kinds) sessions[kind] = await runCanary({ agentKind: kind, fence: sandbox.level });
// BOS-4886: exercise Codex's ChatGPT-plan custom-provider path whenever this host can fence, so future Codex / codex-acp
// updates cannot promote a runner image that breaks ChatGPT-plan runs.
const codexChatgptPlan = sandbox.level !== "unavailable" ? await runCanary({ agentKind: "codex", codexLogin: "chatgpt-plan", fence: sandbox.level }) : undefined;
// BOS-4449: on a hardened image each program must also stay unreadable with the fence set to Off (a host that can fence
// already ran fenced above; one that can't ran unfenced, which is this case).
const fenceOff: Partial<Record<CanaryKind, Awaited<ReturnType<typeof runCanary>>>> = {};
if (programLaunchFromEnv() && sandbox.level !== "unavailable") for (const kind of kinds) fenceOff[kind] = await runCanary({ agentKind: kind, fence: "unavailable" });
const addons = await canaryAddons(addonList());
const ok = managedPolicies.ok && Object.values(sessions).every((r) => r.ok) && (codexChatgptPlan?.ok ?? true) && Object.values(fenceOff).every((r) => r.ok) && addons.ok;
const note = claudePresent ? undefined : "no Claude executable (DR-050: the pack installs it)";
console.log(JSON.stringify({ ok, sandbox, managedPolicies, sessions, ...(codexChatgptPlan ? { codexChatgptPlan } : {}), ...(Object.keys(fenceOff).length ? { fenceOff } : {}), skipped, ...(note ? { claudeSkippedBecause: note } : {}), addons }));
process.exit(ok ? 0 : 1);
