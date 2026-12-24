/**
 * Release build. Everything the installer contains ends up in .stage:
 *   .stage/app        the Electron application
 *   .stage/resources  Node.js runtime, service, command line, plugins, templates and licenses
 * It targets the platform it runs on, because it copies the Node.js that runs it.
 */
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import type { BuildOptions } from "esbuild";
import { build as buildInterface } from "vite";
import { desktop, electronBundles, root } from "./desktop-bundles.ts";

const stage = path.join(root, ".stage");
const app = path.join(stage, "app");
const resources = path.join(stage, "resources");
const windows = process.platform === "win32";
const { version } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")) as { version: string };

await fs.rm(stage, { recursive: true, force: true });
await fs.rm(path.join(desktop, "dist"), { recursive: true, force: true });

const service: BuildOptions = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  logLevel: "info",
};
// Some libraries are CommonJS and call require() for Node.js modules.
const requireShim = 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);';

await build({ ...electronBundles, minifySyntax: true });
await buildInterface({ configFile: path.join(desktop, "vite.config.ts") });
await build({
  ...service,
  entryPoints: { service: path.join(root, "packages/core/src/service.ts"), cli: path.join(root, "packages/cli/src/main.ts") },
  outdir: path.join(resources, "service"),
  // The entry points must stay in this folder, next to the SDK that they look for.
  splitting: true,
  external: ["node-pty", "bufferutil", "utf-8-validate"],
  banner: { js: requireShim },
});
await build({
  ...service,
  entryPoints: { host: path.join(root, "packages/sdk/src/host.ts"), index: path.join(root, "packages/sdk/src/index.ts"), testing: path.join(root, "packages/sdk/src/testing.ts") },
  outdir: path.join(resources, "service", "sdk"),
  splitting: true,
});

// The application contains only bundles, so it needs no dependencies.
await fs.cp(path.join(desktop, "dist"), path.join(app, "dist"), { recursive: true });
await fs.writeFile(path.join(app, "package.json"), JSON.stringify({ name: "common", productName: "Common", version, description: "AI-first harness for game engines", author: "senecovian <senecovian@gmail.com>", license: "Apache-2.0", main: "dist/main.cjs" }, null, 2));

await copyPlugins();
await fs.cp(path.join(root, "templates"), path.join(resources, "templates"), { recursive: true });
await copyTerminal();
await copyRuntime();
await writeLaunchers();
await writeNotices();
console.log(`Ready in ${stage}`);

/** Node.js runs the TypeScript of plugins directly. Only plugins with libraries are bundled. */
async function copyPlugins(): Promise<void> {
  const from = path.join(root, "plugins");
  for (const name of await fs.readdir(from)) {
    const source = path.join(from, name);
    const target = path.join(resources, "plugins", name);
    if (!existsSync(path.join(source, "common-plugin.json"))) continue;
    if (!existsSync(path.join(source, "package.json"))) {
      await fs.cp(source, target, { recursive: true, filter: (file) => !file.includes("__pycache__") });
      continue;
    }
    const manifest = JSON.parse(await fs.readFile(path.join(source, "common-plugin.json"), "utf8")) as { runtime: { main: string } };
    await build({ ...service, entryPoints: { main: path.join(source, manifest.runtime.main) }, outdir: target, external: ["@common/sdk"], banner: { js: requireShim } });
    manifest.runtime.main = "main.js";
    await fs.writeFile(path.join(target, "common-plugin.json"), JSON.stringify(manifest, null, 2));
    if (existsSync(path.join(source, "skills"))) await fs.cp(path.join(source, "skills"), path.join(target, "skills"), { recursive: true });
    // Makes main.js an ES module.
    await fs.writeFile(path.join(target, "package.json"), JSON.stringify({ private: true, type: "module" }));
  }
}

/** node-pty has a native part, so it cannot be bundled. */
async function copyTerminal(): Promise<void> {
  const from = path.join(root, "node_modules", "node-pty");
  const target = path.join(resources, "service", "node_modules", "node-pty");
  const platform = `${process.platform}-${process.arch}`;
  const compiled = path.join("build", "Release");
  const prebuilt = path.join("prebuilds", platform);
  const native = [prebuilt, compiled].find((dir) => existsSync(path.join(from, dir)));
  if (!native) throw new Error(`node-pty has no native part for ${platform}. Run: npm rebuild node-pty`);
  for (const item of ["package.json", "LICENSE", "lib", native]) await fs.cp(path.join(from, item), path.join(target, item), { recursive: true });
  const helper = path.join(target, native, "spawn-helper");
  if (existsSync(helper)) await fs.chmod(helper, 0o755);
}

async function copyRuntime(): Promise<void> {
  const target = path.join(resources, "runtime");
  await fs.mkdir(target, { recursive: true });
  const program = path.join(target, windows ? "node.exe" : "node");
  await fs.copyFile(process.execPath, program);
  await fs.chmod(program, 0o755);
  const folder = path.dirname(process.execPath);
  const license = [path.join(folder, "LICENSE"), path.join(folder, "..", "LICENSE")].find((file) => existsSync(file));
  if (!license) throw new Error("The LICENSE file of Node.js is missing next to its program. Build with an official archive from https://nodejs.org/en/download, because the license must ship with it.");
  await fs.copyFile(license, path.join(target, "LICENSE"));
}

/** The "common" command, for terminals and other programs. */
async function writeLaunchers(): Promise<void> {
  const bin = path.join(resources, "bin");
  await fs.mkdir(bin, { recursive: true });
  if (windows) {
    await fs.writeFile(path.join(bin, "common.cmd"), ["@echo off", "setlocal", 'set "COMMON_RESOURCES=%~dp0.."', '"%~dp0..\\runtime\\node.exe" "%~dp0..\\service\\cli.js" %*', ""].join("\r\n"));
  } else {
    const file = path.join(bin, "common");
    await fs.writeFile(file, ["#!/bin/sh", 'dir=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)', 'COMMON_RESOURCES="$dir" exec "$dir/runtime/node" "$dir/service/cli.js" "$@"', ""].join("\n"));
    await fs.chmod(file, 0o755);
  }
}

/** Collects the license of every library that ships. Fails when one has none. */
async function writeNotices(): Promise<void> {
  const lock = JSON.parse(await fs.readFile(path.join(root, "package-lock.json"), "utf8")) as { packages: Record<string, { version?: string; license?: string; dev?: boolean; link?: boolean }> };
  const parts: string[] = [];
  const missing: string[] = [];
  for (const [location, item] of Object.entries(lock.packages)) {
    if (!location.includes("node_modules/") || item.dev || item.link) continue;
    const dir = path.join(root, location);
    // Optional packages for other platforms are in the lock file but not installed.
    if (!existsSync(dir)) continue;
    const name = location.slice(location.lastIndexOf("node_modules/") + "node_modules/".length);
    const files = (await fs.readdir(dir)).filter((file) => /^(licen[sc]e|copying|notice|thirdpartynotices)/i.test(file));
    if (!files.length && !item.license) missing.push(name);
    const texts = await Promise.all(files.map((file) => fs.readFile(path.join(dir, file), "utf8")));
    parts.push(`${name} ${item.version}\nLicense: ${item.license ?? "see below"}\n\n${texts.join("\n\n").trim()}`);
  }
  if (missing.length) throw new Error(`No license found for: ${missing.join(", ")}`);
  await fs.writeFile(path.join(resources, "THIRD-PARTY-NOTICES.txt"), parts.join(`\n\n${"=".repeat(80)}\n\n`));
  await fs.copyFile(path.join(root, "LICENSE"), path.join(resources, "LICENSE.txt"));
  await fs.copyFile(path.join(root, "NOTICE"), path.join(resources, "NOTICE.txt"));
}
