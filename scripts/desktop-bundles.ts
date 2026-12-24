import path from "node:path";
import type { BuildOptions } from "esbuild";

export const root = path.resolve(import.meta.dirname, "..");
export const desktop = path.join(root, "packages", "desktop");

/** The two Electron bundles. Shared by the development and the release build. */
export const electronBundles: BuildOptions = {
  absWorkingDir: root,
  entryPoints: { main: path.join(desktop, "src/main/main.ts"), preload: path.join(desktop, "src/main/preload.ts") },
  outdir: path.join(desktop, "dist"),
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  // ws uses these only when they are installed.
  external: ["electron", "bufferutil", "utf-8-validate"],
  logLevel: "info",
};
