import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: process.env.VITE_BASE_PATH || "/driver/",
  root: fileURLToPath(new URL(".", import.meta.url)),
  envDir: fileURLToPath(new URL("../../", import.meta.url)),
  plugins: [react()],
  server: { host: "0.0.0.0", port: 3002, strictPort: true }
});
