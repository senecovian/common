/** What the preload script gives the interface. Nothing else crosses from the main process. */
export interface DesktopBridge {
  platform: NodeJS.Platform;
  request(method: string, params: unknown): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string; hint?: string } }>;
  onEvent(listener: (event: { type: string; payload: any }) => void): () => void;
  onService(listener: (state: ServiceState) => void): () => void;
  serviceState(): Promise<ServiceState>;
  restartService(): Promise<void>;
  pickFolder(title: string): Promise<string | null>;
  pickFiles(title: string): Promise<string[]>;
  /** Disk path of a file the user dropped on the window. */
  pathOf(file: File): string;
  openExternal(url: string): Promise<void>;
  showInFolder(path: string): Promise<void>;
}

export type ServiceState = { status: "starting" | "ready" } | { status: "stopped"; message: string };

declare global {
  interface Window {
    common: DesktopBridge;
  }
}
