import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(root, "src"),
  plugins: [react(), tailwindcss()],
  build: {
    // mesh-node serves this directory on its admin port (ADR 0027).
    outDir: path.join(root, "dist"),
    emptyOutDir: true,
  },
  server: {
    port: 5174,
    proxy: {
      "/admin": `http://127.0.0.1:${process.env["MESH_ADMIN_PORT"] ?? "8790"}`,
    },
  },
});
