// BOS-4417: tiny ESM resolve hook so the fenced clean-up child runs on Node 22's built-in
// `--experimental-transform-types` (~40 ms startup instead of ~1.5 s with tsx) with zero /tmp usage.
// Uses synchronous `module.registerHooks` on Node >= 22.15 and falls back to `module.register` on Node 22.12–22.14.
import { existsSync } from "node:fs";
import * as mod from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

export function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.startsWith("file://") && (specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js")) {
    const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(candidate))) {
      return { url: pathToFileURL(fileURLToPath(candidate)).href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}

if (isMainThread && !import.meta.url.endsWith("?hook")) {
  if (typeof mod.registerHooks === "function") {
    mod.registerHooks({ resolve });
  } else if (typeof mod.register === "function") {
    mod.register(new URL("?hook", import.meta.url));
  }
}
