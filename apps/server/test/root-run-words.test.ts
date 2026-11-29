// Row 79 (BOS-2992): direct tests for `rootRunWords` in self-deploy.ts (BOS-2884).
// It is the sentence on a deploy card that names the scripts the host's deployer runs as
// administrator, and warns about the old deployer copy being put back when the swap fails.
// Pure: it only reads its argument; no database, host, filesystem or clock.
import { describe, expect, it } from "vitest";
import { rootRunWords } from "../src/services/self-deploy.js";

const PUT_BACK =
  " If the new deployer script fails twice after it is swapped in, the old copy is put back and Boss Man tells you which version failed.";
const rest = (list: string) =>
  `This update changes a script that runs as administrator (root) on your server: ${list}. Deploy puts it in with the rest.`;

describe("rootRunWords: a single root-run script", () => {
  it("says 'a script that runs' and 'it', and strips the scripts/ prefix", () => {
    expect(rootRunWords(["scripts/backup.sh"])).toBe(rest("backup.sh"));
  });

  it("uses the singular even when the path is not under scripts/", () => {
    expect(rootRunWords(["deploy/scripts/backup.sh"])).toBe(rest("deploy/scripts/backup.sh"));
  });

  it("adds the old-deployer put-back sentence only for scripts/host-deployer.sh", () => {
    expect(rootRunWords(["scripts/host-deployer.sh"])).toBe(rest("host-deployer.sh") + PUT_BACK);
  });

  it("leaves the put-back sentence off a differently named deployer script", () => {
    expect(rootRunWords(["scripts/host-deployer-old.sh"])).not.toContain("old copy is put back");
  });
});

describe("rootRunWords: several root-run scripts", () => {
  it("says 'scripts that run' and 'them', joining two names with 'and'", () => {
    expect(rootRunWords(["scripts/backup.sh", "scripts/restore.sh"])).toBe(
      "This update changes scripts that run as administrator (root) on your server: backup.sh and restore.sh. Deploy puts them in with the rest.",
    );
  });

  it("joins three names with commas and a final 'and'", () => {
    expect(rootRunWords(["scripts/a.sh", "scripts/b.sh", "scripts/c.sh"])).toBe(
      "This update changes scripts that run as administrator (root) on your server: a.sh, b.sh and c.sh. Deploy puts them in with the rest.",
    );
  });

  it("names every script and keeps the put-back sentence when the deployer is among them", () => {
    const words = rootRunWords(["scripts/host-deployer.sh", "scripts/backup.sh"]);
    expect(words).toBe(
      "This update changes scripts that run as administrator (root) on your server: host-deployer.sh and backup.sh. Deploy puts them in with the rest." +
        PUT_BACK,
    );
  });

  it("adds the put-back sentence when the deployer is last", () => {
    expect(rootRunWords(["scripts/backup.sh", "scripts/host-deployer.sh"])).toBe(
      "This update changes scripts that run as administrator (root) on your server: backup.sh and host-deployer.sh. Deploy puts them in with the rest." +
        PUT_BACK,
    );
  });

  it("leaves the put-back sentence off several scripts that do not include the deployer", () => {
    const words = rootRunWords(["scripts/backup.sh", "scripts/restore.sh"]);
    expect(words).not.toContain("old copy is put back");
  });
});
