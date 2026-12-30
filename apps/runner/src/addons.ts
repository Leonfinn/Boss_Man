// Runner add-ons (docs/12): the image lists what it baked in as BOSSMAN_ADDONS="id@version,…".
// Each one's check proves it still runs; a failure only holds back the skills that need it.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddonReport } from "@boss-man/shared";

export function installedAddons(list: string | undefined): Array<{ id: string; version: string }> {
  return (list ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const at = s.lastIndexOf("@");
      return at > 0 ? { id: s.slice(0, at), version: s.slice(at + 1) } : { id: s, version: "" };
    });
}

/** What the image holds: BOSSMAN_ADDONS if set, else the list the Dockerfile wrote. */
export function addonList(env: NodeJS.ProcessEnv = process.env, file = "/etc/bossman-addons"): string {
  if (env.BOSSMAN_ADDONS !== undefined) return env.BOSSMAN_ADDONS;
  try {
    return readFileSync(file, "utf8").split("\n").join(",");
  } catch {
    return "";
  }
}

type Exec = (cmd: string, args: string[], timeoutMs: number) => Promise<void>;
const exec: Exec = (cmd, args, timeoutMs) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: timeoutMs }, (err) => (err ? reject(err) : resolve())));

// What the Add-ons list shows in red (Settings → Server and runner → Runner). The plain sentence comes first with the
// next step; the tool's own error text follows after "Details:" so a person helping can still read it.
const REBUILD = "rebuild the runner (Settings → Server and runner → Updates → Build and update runners)";
export const UNKNOWN_ADDON_DETAIL = `This runner doesn't recognise this add-on, so it can't check it. Please ${REBUILD}.`;
export const addonNotWorkingDetail = (title: string, raw: string) =>
  `${title} isn't answering on this runner. Press Restart runner in Settings → Server and runner; if it stays red, ${REBUILD}. Details: ${raw}`.slice(0, 500);

export async function checkAddons(list: string | undefined, run: Exec = exec): Promise<AddonReport[]> {
  const { addonById } = await import("@boss-man/shared");
  return Promise.all(
    installedAddons(list).map(async ({ id, version }) => {
      const addon = addonById(id);
      if (!addon) return { id, version, ok: false, detail: UNKNOWN_ADDON_DETAIL };
      try {
        await run(addon.check[0]!, addon.check.slice(1), 30_000);
        return { id, version, ok: true };
      } catch (err) {
        return { id, version, ok: false, detail: addonNotWorkingDetail(addon.title, String((err as Error).message ?? err)) };
      }
    }),
  );
}

/** The image canary's add-on step: each installed add-on does its real work, or the build isn't promoted. */
export async function canaryAddons(list: string | undefined, run: Exec = exec): Promise<{ ok: boolean; failures: string[] }> {
  const { addonById } = await import("@boss-man/shared");
  const failures: string[] = [];
  for (const { id } of installedAddons(list)) {
    const addon = addonById(id);
    if (!addon) {
      failures.push(`${id}: unknown add-on`);
      continue;
    }
    for (const [cmd, ...args] of addon.canary) {
      try {
        await run(cmd!, args, 60_000);
      } catch (err) {
        failures.push(`${id}: ${[cmd, ...args].join(" ")} failed: ${String((err as Error).message ?? err).slice(0, 300)}`);
        break;
      }
    }
  }
  return { ok: !failures.length, failures };
}
