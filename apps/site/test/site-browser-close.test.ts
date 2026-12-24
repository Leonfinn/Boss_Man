// BOS-4779: closing the shared browsers. One after the other, under a hook limit no longer than Playwright's own 30 s
// force-kill, failed main's CI with every test passed. Fake browsers: no engine is needed for these.
import { describe, expect, it } from "vitest";
import { closeEngines, type Browser, type Engine } from "./site-browser";

const fake = (name: Engine["name"], close: () => Promise<void>): Promise<Engine> =>
  Promise.resolve({ name, browser: { close } as unknown as Browser, reason: "" });

describe("closeEngines (BOS-4779)", () => {
  it("closes the engines at once, so one slow engine does not delay the other's close", async () => {
    let release = () => {};
    const chromiumStuckUntilWebkitCloses = new Promise<void>((resolve) => (release = resolve));
    await closeEngines([fake("chromium", () => chromiumStuckUntilWebkitCloses), fake("webkit", async () => release())], 5_000);
  });

  it("fails, naming the engine, for a browser that never closes", async () => {
    const launches = [fake("chromium", async () => {}), fake("webkit", () => new Promise<void>(() => {}))];
    await expect(closeEngines(launches, 50)).rejects.toThrow("WebKit did not close within 0.05 s");
  });

  it("has nothing to close for an engine that never started", async () => {
    await closeEngines([Promise.resolve({ name: "webkit", browser: null, reason: "none" })], 50);
  });
});
