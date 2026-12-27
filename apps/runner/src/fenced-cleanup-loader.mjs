// BOS-4417: tiny synchronous ESM resolve hook so the fenced clean-up child runs on Node 22's built-in
// `--experimental-transform-types` (~40 ms startup instead of ~1.5 s with tsx) with zero /tmp usage.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith("file://") && (specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js")) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: pathToFileURL(fileURLToPath(candidate)).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});
