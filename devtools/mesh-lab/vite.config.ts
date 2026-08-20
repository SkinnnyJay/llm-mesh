import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(root, "src/web"),
  plugins: [react(), tailwindcss()],
  resolve: {
    // Mirrors the single `paths` entry in tsconfig.web.json. A "../../shared"
    // alias also lived here; it was redundant (both importers already sit at
    // the depth where that relative path resolves) and, because an alias key
    // matches a relative specifier regardless of the importer's depth, its only
    // possible effect was to let a wrong specifier bundle while tsc rejected it.
    alias: {
      "@": path.join(root, "src/web"),
    },
  },
  build: {
    outDir: path.join(root, "dist/web"),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      // Follow the same env var the lab server reads (resolveLabBind), so
      // `MESH_LAB_PORT=8801 npm run start` + `npm run dev:web` does not proxy
      // every /api call and the SSE stream to a dead port.
      "/api": `http://127.0.0.1:${process.env["MESH_LAB_PORT"] ?? "8800"}`,
    },
  },
});
