import path from "node:path";
import { BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, session, shell } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { registerSchemes, serveProtocols } from "./protocols.ts";
import { Service } from "./service.ts";

/** Set by scripts/dev.ts. Ignored in packaged builds. */
const devUrl = app.isPackaged ? undefined : process.env.COMMON_DEV_URL;
const appUrl = devUrl ?? "app://common/";

let window: BrowserWindow | null = null;
const send = (channel: string, payload: unknown) => {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
};
const service = new Service({ onEvent: (event) => send("core:event", event), onState: (state) => send("core:service", state) });

registerSchemes();

// new URL(…).origin is "null" for custom schemes, so compare scheme and host instead.
const isApp = (address: string) => {
  const [url, own] = [new URL(address), new URL(appUrl)];
  return url.protocol === own.protocol && url.host === own.host;
};

/** Only the main frame of the application itself may use IPC. Plugin panels are frames too. */
function handle(channel: string, handler: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    const frame = event.senderFrame;
    if (!frame || frame.parent || !isApp(frame.url)) throw new Error("Not allowed");
    return handler(...args);
  });
}

handle("core:request", async (method: unknown, params: unknown) => {
  try {
    return { ok: true, result: await service.request(String(method), params) };
  } catch (error) {
    const { message, data } = error as Error & { data?: { code?: string; hint?: string } };
    return { ok: false, error: { code: data?.code ?? "failed", message, hint: data?.hint } };
  }
});
handle("core:state", () => service.state);
handle("core:restart", () => service.restart());
handle("dialog:folder", async (title: unknown) => {
  const result = await dialog.showOpenDialog(window!, { title: String(title), properties: ["openDirectory", "createDirectory"] });
  return result.filePaths[0] ?? null;
});
handle("dialog:files", async (title: unknown) => (await dialog.showOpenDialog(window!, { title: String(title), properties: ["openFile", "multiSelections"] })).filePaths);
handle("shell:external", async (address: unknown) => {
  const url = new URL(String(address));
  if (url.protocol !== "https:") throw new Error("Only https links can be opened");
  await shell.openExternal(url.href);
});
handle("shell:folder", (file: unknown) => shell.showItemInFolder(path.normalize(String(file))));

const overlay = () => ({ color: nativeTheme.shouldUseDarkColors ? "#17191d" : "#eceef2", symbolColor: nativeTheme.shouldUseDarkColors ? "#dfe3e8" : "#1b1f24", height: 35 });

function createWindow(): void {
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: "Common",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#17191d" : "#f6f7f9",
    titleBarStyle: "hidden",
    ...(process.platform === "darwin" ? { trafficLightPosition: { x: 12, y: 10 } } : { titleBarOverlay: overlay() }),
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false },
  });
  const { webContents } = window;
  webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  webContents.on("will-navigate", (event) => event.preventDefault());
  webContents.on("will-frame-navigate", (event) => {
    // Panels may only show their own files.
    if (event.isMainFrame ? !isApp(event.url) : new URL(event.url).protocol !== "common-panel:") event.preventDefault();
  });
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.once("ready-to-show", () => window?.show());
  window.on("closed", () => (window = null));
  void window.loadURL(appUrl);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  void app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === "clipboard-sanitized-write"));
    session.defaultSession.setPermissionCheckHandler((_contents, permission) => permission === "clipboard-sanitized-write");
    // macOS needs a menu for its editing shortcuts. Elsewhere the window has its own controls.
    Menu.setApplicationMenu(process.platform === "darwin" ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]) : null);
    serveProtocols(path.join(__dirname, "renderer"), service);
    nativeTheme.on("updated", () => {
      if (process.platform !== "darwin") window?.setTitleBarOverlay(overlay());
    });
    service.start().catch(() => {
      // The interface shows the message and offers a restart.
    });
    createWindow();
    app.on("activate", () => {
      if (!window) createWindow();
    });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  let stopped = false;
  app.on("before-quit", (event) => {
    if (stopped) return;
    event.preventDefault();
    void service.stop().finally(() => {
      stopped = true;
      app.quit();
    });
  });
}
