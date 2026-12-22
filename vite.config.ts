import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(__dirname, "package.json"), "utf8"));

export default defineConfig({
  root: path.join(__dirname, "ui"),
  base: "./",
  define: {
    "import.meta.env.VITE_APP_VERSION": JSON.stringify("0.7.17"),
    "import.meta.env.VITE_WORKBENCH_VERSION": JSON.stringify(pkg.version),
  },
  plugins: [viteSingleFile()],
  resolve: {
    alias: {
      "@viewer": path.resolve(__dirname, "vendor/easyeda-viewer/src"),
    },
  },
  build: {
    target: "es2022",
    outDir: path.join(__dirname, "ui", "dist"),
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    sourcemap: false,
  },
});
