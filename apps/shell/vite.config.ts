import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Vite serves the renderer (React) for Tauri. Keep dev port deterministic so
// Tauri can find it without guessing.
const host = "127.0.0.1";
const port = 5173;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host,
    port,
    strictPort: true,
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "es2022",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
});
