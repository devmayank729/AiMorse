// Bundles the TypeScript sources (unminified, packages external) into test/.build so tests import the real modules.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const entries = {
  security: "src/core/security.ts", storage: "src/core/storage.ts", ratelimit: "src/core/ratelimit.ts", accounts: "src/core/accounts.ts",
  admission: "src/core/admission.ts", config: "src/core/config.ts", pool: "src/core/pool.ts", submissions: "src/core/submissions.ts",
  errors: "src/core/errors.ts", handoff: "src/features/handoff.ts", context: "src/features/context.ts", ledger: "src/features/ledger.ts",
  repro: "src/features/repro.ts", design: "src/features/design.ts", readiness: "src/features/readiness.ts", privacy: "src/features/privacy.ts",
  local: "src/providers/local.ts", ask: "src/features/ask.ts", images: "src/features/images.ts", batch: "src/features/batch.ts",
  engine: "src/providers/engine.ts", registry: "src/providers/registry.ts", plan: "src/features/plan.ts", logout: "src/features/logout.ts",
};
const out = path.join(root, "test", ".build");
fs.rmSync(out, { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, file])),
  outdir: out, bundle: true, format: "esm", platform: "node", target: "node20", sourcemap: "inline", splitting: true,
  packages: "external", define: { __AIMORSE_VERSION__: '"test"' }, logLevel: "error",
});
