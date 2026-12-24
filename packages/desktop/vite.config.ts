import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: path.join(import.meta.dirname, "src", "renderer"),
  base: "./",
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  build: {
    outDir: "../../dist/renderer",
    emptyOutDir: true,
    target: "esnext",
    // Monaco is one large library that is loaded on demand.
    chunkSizeWarningLimit: 6000,
  },
});
