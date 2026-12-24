import fs from "node:fs/promises";
import path from "node:path";
import { protocol } from "electron";
import { PANEL_SCRIPT, PANEL_STYLE } from "./panel-runtime.ts";
import type { Service } from "./service.ts";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  woff2: "font/woff2",
  ttf: "font/ttf",
  wasm: "application/wasm",
};

const typeOf = (file: string) => TYPES[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";

// Monaco and xterm.js set styles from code, which needs 'unsafe-inline' for styles only.
const APP_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "frame-src common-panel:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Must run before the app is ready. */
export function registerSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: "common-panel", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  ]);
}

export function serveProtocols(rendererDir: string, service: Service): void {
  protocol.handle("app", async (request) => {
    const url = new URL(request.url);
    const file = path.resolve(rendererDir, `.${decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)}`);
    if (url.host !== "common" || !file.startsWith(rendererDir + path.sep)) return new Response("Not found", { status: 404 });
    try {
      return new Response(new Uint8Array(await fs.readFile(file)), { headers: { "content-type": typeOf(file), "content-security-policy": APP_POLICY, "x-content-type-options": "nosniff" } });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });

  // Plugin panels: common-panel://<plugin id>/<file in the plugin>. They have no network access and
  // can only reach the tools of their own plugin, through messages to the frame's owner.
  protocol.handle("common-panel", async (request) => {
    const url = new URL(request.url);
    const file = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const source = `common-panel://${url.host}`;
    const headers = {
      "content-type": typeOf(file),
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; script-src ${source} 'unsafe-inline'; style-src ${source} 'unsafe-inline'; img-src ${source} data: blob:; font-src ${source} data:; media-src ${source} data: blob:; connect-src ${source}; base-uri 'none'; form-action 'none'`,
    };
    if (file === "__common/panel.js") return new Response(PANEL_SCRIPT, { headers });
    if (file === "__common/panel.css") return new Response(PANEL_STYLE, { headers });
    try {
      const content = (await service.request("plugins.panelFile", { id: url.host, path: file })) as string;
      return new Response(new Uint8Array(Buffer.from(content, "base64")), { headers });
    } catch (error) {
      return new Response((error as Error).message, { status: 404 });
    }
  });
}
