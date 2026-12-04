// Verifies what `npm pack` would publish: required files present, nothing private or test-only included.
import { spawnSync } from "node:child_process";

const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", shell: process.platform === "win32" });
if (result.status !== 0) { console.error(result.stderr); process.exit(1); }
const files = JSON.parse(result.stdout)[0].files.map((f) => f.path);
const required = ["dist/cli.js", "package.json", "README.md", "LICENSE", "CHANGELOG.md", "docs/AI_MORSE_ENGINEERING_REVIEW.md", "docs/CLAUDE_CODE_IMPLEMENTATION_PROMPT.md"];
const forbidden = [/^test\//, /^src\//, /node_modules/, /\.env/i, /accounts\.json/, /browser-profile/, /(^|\/)debug\//, /\.(pem|key|p12)$/, /\.map$/, /\.zip$/, /\.aimorse-/, /^\.github\//];
const problems = [
  ...required.filter((f) => !files.includes(f)).map((f) => `missing: ${f}`),
  ...files.filter((f) => forbidden.some((r) => r.test(f))).map((f) => `must not be published: ${f}`),
];
const scripts = JSON.parse(spawnSync("node", ["-p", "JSON.stringify(require('./package.json').scripts)"], { encoding: "utf8" }).stdout);
for (const hook of ["preinstall", "install", "postinstall", "prepare"]) if (scripts[hook]) problems.push(`lifecycle script "${hook}" must not exist (no install-time code, no browser launch)`);
console.log(`${files.length} files would be published`);
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log("package contents OK");
