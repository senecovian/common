import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { DesktopBridge } from "../shared.ts";

function subscribe(channel: string) {
  return (listener: (payload: any) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => void ipcRenderer.off(channel, handler);
  };
}

const bridge: DesktopBridge = {
  platform: process.platform,
  request: (method, params) => ipcRenderer.invoke("core:request", method, params),
  onEvent: subscribe("core:event"),
  onService: subscribe("core:service"),
  serviceState: () => ipcRenderer.invoke("core:state"),
  restartService: () => ipcRenderer.invoke("core:restart"),
  pickFolder: (title) => ipcRenderer.invoke("dialog:folder", title),
  pickFiles: (title) => ipcRenderer.invoke("dialog:files", title),
  pathOf: (file) => webUtils.getPathForFile(file),
  openExternal: (url) => ipcRenderer.invoke("shell:external", url),
  showInFolder: (path) => ipcRenderer.invoke("shell:folder", path),
};

contextBridge.exposeInMainWorld("common", bridge);
