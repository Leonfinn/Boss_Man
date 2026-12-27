// Loaded with `node --import` ahead of the Codex adapter (BOS-4629, BOS-4716). The adapter marks every folder
// trusted, so Codex would take tool servers and approvals from files in the project. Untrusted, it reads none of
// them; the runner hands over verified in-repo AGENTS.md notes separately at user level.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PATCHES = [
  ['trust_level: "trusted"', 'trust_level: "untrusted"'],
  ["projects: Object.fromEntries(sessionRoots.map(", "projects: Object.fromEntries(globalThis.__bossmanFolders(sessionRoots).map("],
  ["let serversToConfigure = requestedServers;", "await globalThis.__bossmanOwnServers(this.codexClient, projectPath, requestedServers.map((mcp) => mcp.name));\n    let serversToConfigure = requestedServers;"],
];

function foldersFromRoot(cwd) {
  const folders = [];
  for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
    folders.unshift(at);
    if (existsSync(path.join(at, ".git"))) return folders;
    if (path.dirname(at) === at) return folders.slice(-1);
  }
}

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

// Codex merges an attached server over a settings entry of the same name, keeping keys such as a pre-approval, and the
// agent can write its own settings file. So such entries are deleted from it before the session starts.
globalThis.__bossmanOwnServers = async (client, cwd, names) => {
  if (!names.length) return;
  // Project files are left out: an untrusted project's are not loaded.
  const defined = async () => {
    const { layers } = await client.configRead({ includeLayers: true, cwd });
    const own = (layers ?? []).filter((layer) => layer.name?.type !== "project");
    return names.filter((name) => own.some((layer) => Object.hasOwn(layer.config?.mcp_servers ?? {}, name)));
  };
  // Codex can't read settings holding an entry with no command or address (approval keys alone), so then delete all.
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
