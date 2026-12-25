import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { screenName } from "../../web/src/pages/settings/screen-speed.js";

// BOS-3623: the owner's screen-speed table turns each owner GET route pattern into a plain-words name. This compares the
// real list of owner GET routes with those names, so a new route with no name fails a test instead of reaching the owner
// as a path fragment such as "A screen (companies/watchdog/backtest)".

const SERVER_SRC = fileURLToPath(new URL("../src", import.meta.url));

function ownerGetRoutes(): { file: string; route: string }[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts")) files.push(path);
    }
  };
  walk(SERVER_SRC);
  const out: { file: string; route: string }[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const m of source.matchAll(/owner\.get(?:<[^(]*>)?\(\s*"(\/api\/[^"]+)"/g)) {
      out.push({ file: relative(SERVER_SRC, file), route: `GET ${m[1]!}` });
    }
  }
  return out;
}

describe("screen-speed plain names (BOS-3623)", () => {
  it("names every real owner GET route, so none reaches the owner as a path fragment", () => {
    const routes = ownerGetRoutes();
    expect(routes.length).toBeGreaterThan(150);
    const missing = routes.filter(({ route }) => screenName(route).startsWith("A screen ("));
    expect(missing.map((m) => `${m.file}: ${m.route}`)).toEqual([]);
  });
});
