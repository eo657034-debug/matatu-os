import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: process.env.VITE_BASE_PATH || "/admin/",
  root: fileURLToPath(new URL(".", import.meta.url)),
  envDir: fileURLToPath(new URL("../../", import.meta.url)),
  plugins: [react()],
  server: { host: "0.0.0.0", port: 3001, strictPort: true },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          const marker = "/node_modules/";
          const index = normalized.lastIndexOf(marker);
          if (index === -1) return;
          const rest = normalized.slice(index + marker.length);
          const name = rest.startsWith("@") ? rest.split("/").slice(0, 2).join("/") : rest.split("/")[0];
          if (name === "react" || name === "react-dom" || name === "scheduler") return "react";
        }
      }
    }
  }
});
