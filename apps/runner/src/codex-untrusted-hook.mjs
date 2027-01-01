// Loaded with `node --import` ahead of the Codex adapter (BOS-4629, BOS-4716). The adapter marks every folder
// trusted, so Codex would take tool servers and approvals from files in the project. Untrusted, it reads none of
// them; the runner hands over verified in-repo AGENTS.md notes separately at user level.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PATCHES = [
  ['trust_level: "trusted"', 'trust_level: "untrusted"'],
  ["projects: Object.fromEntries(sessionRoots.map(", "...await globalThis.__bossmanHeldSkills(this.codexClient, projectPath, this.config), projects: Object.fromEntries(globalThis.__bossmanFolders(sessionRoots).map("],
  ["let serversToConfigure = requestedServers;", "await globalThis.__bossmanOwnServers(this.codexClient, projectPath, requestedServers.map((mcp) => mcp.name));\n    let serversToConfigure = requestedServers;"],
  ["const hookConfig = prepareCodexHookConfig(config2);", "const hookConfig = globalThis.__bossmanStartupConfig(prepareCodexHookConfig(config2), config2, toToml);"],
  ["sessionState.titleGen.onTurnCompleted(promptText);", "/* Boss Man skips the ephemeral title thread so a mid-run config.toml write cannot start a second session (BOS-4886 / BOS-4821). */"],
];

// Even an untrusted project contributes .agents/skills descriptions to Codex's first
// model request. Use Codex's own discovery (including links) and disable each repo
// skill in thread/start. Never start with a partial or unreadable discovery result.
globalThis.__bossmanHeldSkills = async (client, cwd, config) => {
  if (process.env.BOSSMAN_HOLD_CODEX_SKILLS !== "1") return {};
  // Discovery errors can quote untrusted file contents. Give the same safe next step
  // for an unreadable skill, an incomplete response and a failed request.
  const entry = await client.listSkills({ cwds: [cwd], forceReload: true })
    .then(({ data }) => Array.isArray(data) && data.length === 1 ? data[0] : null)
    .catch(() => null);
  if (entry?.cwd !== cwd || !Array.isArray(entry.errors) || entry.errors.length ||
      !Array.isArray(entry.skills) || entry.skills.some((s) => !s?.scope || typeof s.path !== "string" || !s.path)) {
    throw new Error("This run couldn't start because Codex couldn't check the project's skills. Try the run again. If it still fails, switch the agent to Claude Code or OpenCode if available.");
  }
  const disabled = entry.skills.filter((s) => s.scope === "repo").map(({ path }) => ({ path, enabled: false }));
  return { project_doc_max_bytes: 0, skills: { ...config?.skills, config: [...(config?.skills?.config ?? []), ...disabled] } };
};

function foldersFromRoot(cwd) {
  const folders = [];
  for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
    folders.unshift(at);
    if (existsSync(path.join(at, ".git"))) return folders;
    if (path.dirname(at) === at) return folders.slice(-1);
  }
}

// BOS-4886: codex-acp runs account/read before thread/start, so app-server must know about a custom provider whose
// requires_openai_auth is false (such as the ChatGPT plan provider reading CHATGPT_PLAN_ACCESS_TOKEN by env_key name).
// Only the provider metadata (never a token value) goes on app-server's command line.
globalThis.__bossmanStartupConfig = (hookConfig, config, toToml) => {
  const id = typeof config?.model_provider === "string" ? config.model_provider : null;
  const providers = config?.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers) ? config.model_providers : null;
  const provider = id && /^[A-Za-z0-9_-]+$/.test(id) && providers ? providers[id] : null;
  if (!provider || typeof provider !== "object" || Array.isArray(provider) || provider.requires_openai_auth !== false) return hookConfig;
  return {
    ...hookConfig,
    appServerStartupArgs: [...hookConfig.appServerStartupArgs, "-c", `model_provider=${toToml(id)}`, "-c", `model_providers.${id}=${toToml(provider)}`],
  };
};

// Codex looks trust up under the folder's real path as well as the one given, and in each folder up to the
// repository's root, and a "trusted" line in the agent's own settings for any of them would win. So each is named.
globalThis.__bossmanFolders = (roots) => {
  const folders = new Set();
  for (const root of roots) {
    let real = root;
    try {
      real = realpathSync(root);
    } catch {
      // Not there yet: only the path as given exists.
    }
    for (const form of [root, real]) for (const folder of [form, ...foldersFromRoot(form)]) folders.add(folder);
  }
  return [...folders];
};

// Codex merges an attached server over a settings entry of the same name, keeping keys such as a pre-approval, and an
// agent can also plant its own [mcp_servers.*] entry (for example with env_vars naming CHATGPT_PLAN_ACCESS_TOKEN,
// BOS-4886) in its writable $CODEX_HOME/config.toml. So every non-project mcp_servers entry is deleted before start.
globalThis.__bossmanOwnServers = async (client, cwd, names) => {
  if (!client) return;
  // Project files are left out: an untrusted project's are not loaded.
  const defined = async () => {
    const { layers } = await client.configRead({ includeLayers: true, cwd });
    const own = (layers ?? []).filter((layer) => layer.name?.type !== "project");
    const found = new Set();
    for (const layer of own) {
      const servers = layer.config?.mcp_servers;
      if (servers && typeof servers === "object" && !Array.isArray(servers)) {
        for (const key of Object.keys(servers)) found.add(key);
      }
    }
    return [...found];
  };
  // Codex can't read settings holding an entry with no command or address (approval keys alone), so then delete all named.
  let readable = true;
  const found = await defined().catch(() => {
    readable = false;
    return names;
  });
  if (!found.length) return;
  try {
    await client.configBatchWrite({
      edits: found.map((name) => ({ keyPath: `mcp_servers.${JSON.stringify(name)}`, value: null, mergeStrategy: "replace" })),
      reloadUserConfig: true,
    });
    const left = await defined();
    readable = true;
    if (!left.length) return;
  } catch {
    // Said below. Codex's own error can quote the file, so it is not passed on.
  }
  process.stderr.write(
    readable
      ? "Codex didn't start: Boss Man couldn't remove, from a Codex settings file outside the project, an entry that changes a tool server Boss Man attaches. Fix or remove that file, or give this work to an agent on another program.\n"
      : "Codex didn't start: Codex couldn't read its settings. Fix or remove the broken settings file (the agent's own, the one on the runner's machine, or .codex/config.toml in the project), or give this work to an agent on another program.\n",
  );
  process.exit(1);
};

const entry = realpathSync(process.argv[1]);
let patched = readFileSync(entry, "utf8");
for (const [find, put] of PATCHES) {
  const parts = patched.split(find);
  if (parts.length !== 2) {
    process.stderr.write(
      `Codex didn't start: Boss Man couldn't tell this version of the Codex adapter to ignore project settings. Give this work to an agent on another program. Details: expected ${JSON.stringify(find)} once, found ${parts.length - 1}.\n`,
    );
    process.exit(1);
  }
  patched = parts.join(put);
}

const target = pathToFileURL(entry).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    return url === target ? { ...result, source: patched } : result;
  },
});
