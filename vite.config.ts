import { defineConfig } from "vite";
import solidPlugin from "vite-plugin-solid";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";

const rootDir = import.meta.dirname ?? process.cwd();

export default defineConfig({
  root: resolve(rootDir, "web"),
  publicDir: resolve(rootDir, "web/public"),
  plugins: [tailwindcss(), solidPlugin()],
  resolve: {
    alias: {
      "@shared": resolve(rootDir, "shared"),
      "@": resolve(rootDir, "web/src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: resolve(rootDir, "dist/web"),
    emptyOutDir: true,
    target: "es2022",
  },
});
