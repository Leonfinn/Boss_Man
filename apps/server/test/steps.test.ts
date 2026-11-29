import { describe, expect, it } from "vitest";
import { commandProblem, lintOwnerSteps, NOT_OVERRIDABLE, parseStep, sh, step, whereFence, type HostFacts } from "../src/services/steps.js";

describe("copy-safe owner steps (BOS-269)", () => {
  it("puts each command in its own block under the sentence", () => {
    const t = step("Run this:", sh("ls -l"), "Then this:", sh("pwd"));
    expect(t).toBe("Run this:\n\n```sh\nls -l\n```\n\nThen this:\n\n```sh\npwd\n```");
    expect(parseStep(t)).toEqual([
      { type: "text", text: "Run this:" },
      { type: "command", text: "ls -l" },
      { type: "text", text: "Then this:" },
      { type: "command", text: "pwd" },
    ]);
  });

  it("leaves a step without commands as plain text", () => {
    expect(step("Open Settings.")).toBe("Open Settings.");
    expect(parseStep("Open Settings.")).toEqual([{ type: "text", text: "Open Settings." }]);
  });

  it.each([
    ["$ ls", "prompt"],
    ["ls.", "punctuation"],
    ["ls,", "punctuation"],
    ["docker compose kill server-<colour>", "placeholder"],
    ["ls\npwd", "line"],
    [" ls", "spaces"],
    ["", "empty"],
  ])("refuses %j", (cmd) => {
    expect(commandProblem(cmd)).not.toBeNull();
    expect(() => step("x", sh(cmd))).toThrow(/copy-safe/);
  });

  it("accepts a command with quotes, arrows and redirections", () => {
    expect(commandProblem(`docker exec x node -e "fetch('u').then(async r=>console.log(await r.text()))"`)).toBeNull();
    expect(commandProblem("cat a > b")).toBeNull();
  });
});

describe("where a command runs (BOS-427)", () => {
  it("writes the host and account on the fence line, not in what the owner pastes", () => {
    const t = step("List the backups:", sh("ls -l /mnt/backups", { host: "nas01", as: "root" }));
    expect(t).toBe("List the backups:\n\n```sh host=\"nas01\" as=\"root\"\nls -l /mnt/backups\n```");
    expect(parseStep(t)).toEqual([
      { type: "text", text: "List the backups:" },
      { type: "command", text: "ls -l /mnt/backups", where: { host: "nas01", as: "root" } },
    ]);
  });

  it("reads as=login too", () => {
    expect(parseStep(step("Check:", sh("id", { host: "nas01", as: "login" })))[1]).toEqual({ type: "command", text: "id", where: { host: "nas01", as: "login" } });
  });

  it("refuses a host name that isn't a plain name, and an account that isn't root or login", () => {
    expect(() => whereFence({ host: "nas 01", as: "root" })).toThrow(/plain name/);
    expect(() => whereFence({ host: "<host>", as: "root" })).toThrow(/plain name/);
    expect(() => whereFence({ host: "nas01", as: "admin" as "root" })).toThrow(/root or login/);
  });

  it("a fence line that isn't the expected form carries no host (so R6 refuses it rather than guessing)", () => {
    expect(parseStep("```sh host=nas01\nls\n```")).toEqual([{ type: "command", text: "ls" }]);
  });
});

describe("the lint and the card read fences the same way (BOS-550)", () => {
  const hosts: HostFacts[] = [{ name: "app01", login: "owner", ownership: [] }];

  it("a labelled fence the lint accepts is a command block, never sentence text", () => {
    const steps = ['Go to the install folder. This prints nothing:\n```sh host="app01" as="root"\ncd /srv/app\n```', '1. List it:\n   ```sh host="app01" as="root"\n   ls -l /srv/app\n   ```'];
    expect(lintOwnerSteps(steps, hosts).refuse).toEqual([]);
    for (const s of steps) {
      const p = parseStep(s);
      expect(p.filter((x) => x.type === "command")).toHaveLength(1);
      expect(p.filter((x) => x.type === "text").map((x) => x.text).join("\n")).not.toContain("```");
    }
  });

  it("checks the command inside an indented fence, as the card will show it", () => {
    const r = lintOwnerSteps(['1. Check:\n   ```sh host="app01" as="root"\n   $ ls\n   ```'], hosts).refuse;
    expect(r.map((f) => f.rule)).toContain("R3");
    expect(r.find((f) => f.rule === "R3")!.problem).toMatch(/prompt character/);
  });

  it("refuses a ``` the card would show as raw text, and the CEO can't override it", () => {
    for (const bad of ["Run this: ```sh\nls\n```", 'Run:\n```sh host="app01" as="root"\nls', "Run:\n```sh\nls\n``` then Enter"]) {
      const r = lintOwnerSteps([bad], hosts).refuse;
      expect(r.some((f) => f.rule === "R3" && /raw text/.test(f.problem))).toBe(true);
    }
    expect(NOT_OVERRIDABLE.has("R3")).toBe(true);
  });
});

describe("R15: no runner recreate that skips the drain (BOS-594)", () => {
  const block = (cmd: string) => `Do it.\n\n\`\`\`sh host="boss-man" as="root"\n${cmd}\n\`\`\``;
  it("also refuses a direct restart of a runner named for a non-default install (BOS-3014)", () => {
    const block2 = (cmd: string) => `Do it.\n\n\`\`\`sh host="boss-man" as="root"\n${cmd}\n\`\`\``;
    const r = lintOwnerSteps([block2("docker restart boss-man-staging-runner-app-co"), block2("docker rm -f boss-man-ab12cd-runner-app-co")]).refuse.filter((f) => f.rule === "R15");
    expect(r.map((f) => f.step)).toEqual([1, 2]);
  });
  it("refuses the 6 Nov 16:00 card's recreate-all step, --now and a direct container restart", () => {
    const steps = [
      block(`docker exec "$(docker ps -q --filter label=com.docker.compose.project=boss-man --filter label=com.docker.compose.service=launcher)" node dist/main.js recreate-all`),
      block("scripts/update-runner.sh --settings --now"),
      block("docker restart boss-man-runner-app-co"),
    ];
    const r = lintOwnerSteps(steps).refuse.filter((f) => f.rule === "R15");
    expect(r.map((f) => f.step)).toEqual([1, 2, 3]);
    expect(r[0]!.problem).toContain("scripts/update-runner.sh --settings");
  });

  it("lets the draining paths through", () => {
    const steps = [block("scripts/update-runner.sh --settings"), block("scripts/update-runner.sh"), block("docker compose up -d --no-deps launcher")];
    expect(lintOwnerSteps(steps).refuse.filter((f) => f.rule === "R15")).toEqual([]);
  });
});
