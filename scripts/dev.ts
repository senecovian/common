/** Starts the desktop app from source. The interface reloads by itself, the Electron part restarts on change. */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import electron from "electron";
import { context } from "esbuild";
import { createServer } from "vite";
import { desktop, electronBundles } from "./desktop-bundles.ts";

const vite = await createServer({ configFile: path.join(desktop, "vite.config.ts") });
await vite.listen();
const address = vite.resolvedUrls!.local[0]!;

let child: ChildProcess | null = null;
let restarting = false;

async function stop(): Promise<void> {
  await bundles.dispose();
  await vite.close();
  process.exit(0);
}

function start(): void {
  // Outside Electron, the package exports the path of its program.
  child = spawn(electron as unknown as string, [desktop], { stdio: "inherit", env: { ...process.env, COMMON_DEV_URL: address, COMMON_NODE: process.execPath } });
  child.on("exit", () => {
    if (!restarting) return void stop();
    restarting = false;
    start();
  });
}

const bundles = await context({
  ...electronBundles,
  sourcemap: "inline",
  plugins: [
    {
      name: "restart",
      setup(build) {
        build.onEnd(({ errors }) => {
          if (errors.length) return;
          if (!child) return start();
          restarting = true;
          child.kill();
        });
      },
    },
  ],
});
await bundles.watch();
