/**
 * BOS-3379: the one version of Google's Antigravity CLI (`agy`) this runner installs, from Google's own release
 * manifests (`<updater>/manifests/linux_amd64.json` and `linux_arm64.json`, read 3 Dec 2026). The runner downloads
 * the archive when the owner first starts a Google sign-in, and by itself at the next start when this pin has changed since
 * (BOS-4616). It checks the SHA-512 and unpacks the one `antigravity` binary, unmodified (Antigravity terms 6(b)). Like Claude Code (DR-050), agy is never baked into the image:
 * Google's redistribution terms for it are unknown. A new version is a change to this file, reviewed like any other;
 * it installs beside the old one and the sign-in is untouched. Auto-update stays off (AGY_CLI_DISABLE_AUTO_UPDATE).
 *
 * BEFORE YOU CHANGE THIS PIN (BOS-4616): download the new agy, then run, from apps/runner,
 * `BOSSMAN_TEST_AGY=<path to the new binary> npx vitest run test/agy-server-real.test.ts`. It shows that agy's local server
 * still refuses callers without Boss Man's token. With a version that fails it, every Google agent stops at the next update.
 */
export type AgyPlatform = "linux-x64" | "linux-arm64";
export type AgyPin = { version: string; platforms: Record<AgyPlatform, { url: string; sha512: string }> };

export const AGY_PIN: AgyPin = {
  version: "1.5.23",
  platforms: {
    "linux-x64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000/linux-x64/cli_linux_x64.tar.gz",
      sha512: "cc4e39f1b45ea810ffebb0616d0d411202462429078fc95bd70ca944f6d9845c55b07c2a768107b19460aa8b7cdd83ec6894d050d43eba56dcee36414ca88397",
    },
    "linux-arm64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000/linux-arm/cli_linux_arm64.tar.gz",
      sha512: "88cae256113f33260a6bff218c23e69724f07d2e62a50637b0195b5082abd73e7d2189fde58ed7ee8d6014b1720e71feab529f9a3579ddc26834c3c9eeeaa4e3",
    },
  },
};

/** The pin's platform for this machine, or null on one Google doesn't build agy for. */
export function agyPlatform(arch: string = process.arch, platform: string = process.platform): AgyPlatform | null {
  if (platform !== "linux") return null;
  if (arch === "x64") return "linux-x64";
  if (arch === "arm64") return "linux-arm64";
  return null;
}
