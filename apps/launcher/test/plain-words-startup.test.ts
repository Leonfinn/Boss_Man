// BOS-3769 (plain-words sweep part 2, P3a): the launcher's startup messages that the owner only sees in a
// container log (a damaged key, a bad allowed-address line) say what to do in plain words. The setup
// key lines and the launcher's guard messages are tested where they are thrown (image-install, launcher).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

describe("launcher startup messages (BOS-3769)", () => {
  it("tells the owner a damaged key file is replaced, without the file's path", () => {
    const main = source("main.ts");
    expect(main).toContain("The launcher's key file is damaged. Delete it and start the launcher again; it makes a new one.");
    expect(main).not.toContain("is too short.");
  });

  it("gives the allowed-address check the setting's name, so its error names it", () => {
    expect(source("main.ts")).toContain('parseAllow(env.BOSSMAN_NETGUARD_ALLOW, "BOSSMAN_NETGUARD_ALLOW")');
  });

  it("does not print 'Setup failed:' in front of setup's plain sentence", () => {
    const setup = source("setup.ts");
    expect(setup).not.toContain("Setup failed:");
    expect(setup).toContain("Setup couldn't find its storage folder.");
  });
});
