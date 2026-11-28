import { describe, expect, it } from "vitest";
import { sweepOwnVolumes } from "../src/volume-sweep.js";

const hex = (c: string) => c.repeat(64);

/** A fake Docker holding unused volumes; `busy` names ones Docker refuses to remove (409). */
function fakeDocker(volumes: { Name: string; Labels: Record<string, string> | null }[], busy: string[] = []) {
  const removed: string[] = [];
  return {
    removed,
    unusedVolumes: async () => volumes,
    removeVolume: async (name: string) => {
      if (busy.includes(name)) return false;
      removed.push(name);
      return true;
    },
  };
}

describe("sweepOwnVolumes", () => {
  const project = { "com.docker.compose.project": "bossman" };
  it("removes only unused anonymous volumes labelled as this stack's, never another app's or a named one", async () => {
    const d = fakeDocker([
      { Name: hex("a"), Labels: project },
      { Name: hex("b"), Labels: { "boss-man.stack": "blue" } },
      { Name: hex("c"), Labels: { "com.docker.compose.project": "other-app" } },
      { Name: hex("d"), Labels: null },
      { Name: "bossman_claude-pack", Labels: project },
      { Name: "other_db", Labels: { "com.docker.compose.project": "other-app" } },
    ]);
    const removed = await sweepOwnVolumes(d, { composeProject: "bossman", stack: "blue" });
    expect(removed).toEqual([hex("a"), hex("b")]);
    expect(d.removed).toEqual([hex("a"), hex("b")]);
  });

  it("removes nothing when nothing proves who it is", async () => {
    const d = fakeDocker([{ Name: hex("a"), Labels: project }]);
    expect(await sweepOwnVolumes(d, {})).toEqual([]);
    expect(d.removed).toEqual([]);
  });

  it("skips a volume Docker says is in use and carries on", async () => {
    const d = fakeDocker([{ Name: hex("a"), Labels: project }, { Name: hex("b"), Labels: project }], [hex("a")]);
    expect(await sweepOwnVolumes(d, { composeProject: "bossman" })).toEqual([hex("b")]);
  });
});
