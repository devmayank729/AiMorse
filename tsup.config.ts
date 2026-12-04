import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("./package.json", "utf8"));

export default defineConfig({
  entry: { cli: "src/cli.ts" },
  format: ["esm"],
  platform: "node",
  target: "node20",
  outDir: "dist",
  clean: true,
  minify: true,
  sourcemap: false,
  splitting: false,
  dts: false,
  banner: { js: "#!/usr/bin/env node" },
  define: { __AIMORSE_VERSION__: JSON.stringify(pkg.version) },
});
