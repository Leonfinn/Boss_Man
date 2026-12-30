// BOS-4810: "take charge" and "stand down" are kept on the container's own disk, so a blue/green copy that restarts does
// what it was last told, not what BOSSMAN_ROLE said when the container was created. A new container has no file.
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type ToldRole = "leader" | "standby";

export function createRoleMemory(env: NodeJS.ProcessEnv, log: (m: string) => void) {
  const file = env.BOSSMAN_COLOUR ? path.join(homedir(), ".bossman-role") : null;
  return {
    /** How this process starts: the saved instruction if there is one, else BOSSMAN_ROLE. */
    startRole(): "auto" | "standby" {
      const fallback = env.BOSSMAN_ROLE === "standby" ? "standby" : "auto";
      if (!file) return fallback;
      try {
        const told = readFileSync(file, "utf8").trim();
        if (told === "leader" || told === "standby") {
          log(`LEADER: this copy was last told to ${told === "leader" ? "take charge" : "stand down"}; starting that way.`);
          return told === "leader" ? "auto" : "standby";
        }
        log(`LEADER: ${file} holds no instruction this server knows; starting from BOSSMAN_ROLE.`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`LEADER: could not read ${file} (${(err as Error).message}); starting from BOSSMAN_ROLE.`);
      }
      return fallback;
    },
    /** Written whole before the server acts on the instruction. A failed write clears any earlier file so a restart never acts on the opposite instruction. */
    save(told: ToldRole): void {
      if (!file) return;
      try {
        writeFileSync(`${file}.tmp`, told);
        renameSync(`${file}.tmp`, file);
      } catch (err) {
        try {
          unlinkSync(`${file}.tmp`);
        } catch {
          /* ignore */
        }
        try {
          unlinkSync(file);
        } catch (rmErr) {
          if ((rmErr as NodeJS.ErrnoException).code !== "ENOENT") {
            log(`LEADER: could not save the instruction to ${file} (${(err as Error).message}) or clear the earlier one (${(rmErr as Error).message}).`);
            return;
          }
        }
        log(`LEADER: could not save the instruction to ${file} (${(err as Error).message}); a restart will not remember it.`);
      }
    },
  };
}
