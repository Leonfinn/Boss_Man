// Row 79 (BOS-2992): direct tests for `rootRunWords` in self-deploy.ts (BOS-2884).
// It is the sentence on a deploy card that names the scripts the host's deployer runs as
// administrator, and warns about the old deployer copy being put back when the swap fails.
// BOS-2974: it also says plainly that only the deployer script has a way back.
// Pure: it only reads its argument; no database, host, filesystem or clock.
import { describe, expect, it } from "vitest";
import { rootRunWords } from "../src/services/self-deploy.js";

const PUT_BACK =
  " If the new deployer script fails twice after it is swapped in, the old copy is put back and Boss Man tells you which version failed.";
const HAND_BACK = "go back by hand: Boss Man can't tell the install folder or the running version here, so no command is shown. Ask us on this ticket.";
const FROM = "0123456789abcdef0123456789abcdef01234567";

describe("rootRunWords: the hand-back command (BOS-3022)", () => {
  it("names the running commit and the install folder, with no placeholder", () => {
    const words = rootRunWords(["scripts/deploy.sh"], { from: FROM, src: "/srv/bm/src" });
    expect(words).toContain(`go back by hand on the machine that runs Boss Man, as root: (cd /srv/bm/src && git reset --hard ${FROM}) (01234567 is the version running now, before this update).`);
    expect(words).not.toMatch(/<|first version on this card/);
  });

  it("gives no command, and says so, when the folder or version is unknown", () => {
    expect(rootRunWords(["scripts/deploy.sh"])).toContain(HAND_BACK);
  });

  it("gives no hand-back for the deployer script alone", () => {
    expect(rootRunWords(["scripts/host-deployer.sh"], { from: FROM, src: "/srv/bm/src" })).not.toContain("git reset");
  });
});
const ONE_OTHER = ` The other script is checked to parse before it goes in, but has no automatic way back (BOS-2974): if it breaks and later updates stop, ${HAND_BACK}`;
const MANY_OTHERS = ` The other scripts are checked to parse before they go in, but have no automatic way back (BOS-2974): if one breaks and later updates stop, ${HAND_BACK}`;
const rest = (list: string) =>
  `This update changes a script that runs as administrator (root) on your server: ${list}. Deploy puts it in with the rest.`;

describe("rootRunWords: a single root-run script", () => {
  it("says 'a script that runs' and 'it', and strips the scripts/ prefix", () => {
    expect(rootRunWords(["scripts/backup.sh"])).toBe(rest("backup.sh") + ONE_OTHER);
  });

  it("uses the singular even when the path is not under scripts/", () => {
    expect(rootRunWords(["deploy/scripts/backup.sh"])).toBe(rest("deploy/scripts/backup.sh") + ONE_OTHER);
  });

  it("adds the old-deployer put-back sentence for scripts/host-deployer.sh, and no hand-back sentence (it has a way back)", () => {
    const words = rootRunWords(["scripts/host-deployer.sh"]);
    expect(words).toBe(rest("host-deployer.sh") + PUT_BACK);
    expect(words).not.toContain("no automatic way back");
  });

  it("leaves the put-back sentence off a differently named deployer script", () => {
    expect(rootRunWords(["scripts/host-deployer-old.sh"])).not.toContain("old copy is put back");
  });
});

describe("rootRunWords: several root-run scripts", () => {
  it("says 'scripts that run' and 'them', joining two names with 'and'", () => {
    expect(rootRunWords(["scripts/backup.sh", "scripts/restore.sh"])).toBe(
      "This update changes scripts that run as administrator (root) on your server: backup.sh and restore.sh. Deploy puts them in with the rest." +
        MANY_OTHERS,
    );
  });

  it("joins three names with commas and a final 'and'", () => {
    expect(rootRunWords(["scripts/a.sh", "scripts/b.sh", "scripts/c.sh"])).toBe(
      "This update changes scripts that run as administrator (root) on your server: a.sh, b.sh and c.sh. Deploy puts them in with the rest." +
        MANY_OTHERS,
    );
  });

  it("names every script and says the one other script has no way back when the deployer is among them", () => {
    const words = rootRunWords(["scripts/host-deployer.sh", "scripts/backup.sh"]);
    expect(words).toBe(
      "This update changes scripts that run as administrator (root) on your server: host-deployer.sh and backup.sh. Deploy puts them in with the rest." +
        PUT_BACK +
        ONE_OTHER,
    );
  });

  it("adds the put-back sentence when the deployer is last", () => {
    expect(rootRunWords(["scripts/backup.sh", "scripts/host-deployer.sh"])).toBe(
      "This update changes scripts that run as administrator (root) on your server: backup.sh and host-deployer.sh. Deploy puts them in with the rest." +
        PUT_BACK +
        ONE_OTHER,
    );
  });

  it("leaves the put-back sentence off several scripts that do not include the deployer", () => {
    const words = rootRunWords(["scripts/backup.sh", "scripts/restore.sh"]);
    expect(words).not.toContain("old copy is put back");
  });
});
