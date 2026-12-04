import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const buildDir = path.join(root, "test", ".build");
export const mod = (name) => import(pathToFileURL(path.join(buildDir, `${name}.js`)).href);

/** Fresh isolated AIMORSE_HOME + project directory (real paths, so macOS /var → /private/var is resolved). */
export function sandbox(config = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimorse-test-")));
  const home = path.join(base, "home");
  const project = path.join(base, "project");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true });
  process.env.AIMORSE_HOME = home;
  delete process.env.TABMIND_HOME;
  if (Object.keys(config).length) fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
  return { base, home, project, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
export const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
