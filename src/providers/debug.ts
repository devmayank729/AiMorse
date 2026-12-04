import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { log } from "../core/logger.js";
import { ensureDir, paths } from "../core/paths.js";
import { loadConfig } from "../core/config.js";

const KEEP = 40;

function cleanup(dir: string) {
  try {
    const files = fs
      .readdirSync(dir)
      .map((name) => ({ name, time: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    for (const file of files.slice(KEEP)) fs.rmSync(path.join(dir, file.name), { force: true });
  } catch {
    /* ignore */
  }
}

/** Saves a screenshot + page info so the user (or the agent) can see what went wrong. */
export async function saveDebug(page: Page, provider: string, label: string): Promise<string | undefined> {
  if (!loadConfig().safety.debugArtifacts) return undefined;
  try {
    if (page.isClosed()) return undefined;
    const dir = ensureDir(paths.debug);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = path.join(dir, `${stamp}-${provider}-${label}`.toLowerCase());
    await page.screenshot({ path: `${base}.png`, timeout: 8000 });
    const info = { url: page.url(), title: await page.title().catch(() => ""), at: new Date().toISOString() };
    fs.writeFileSync(`${base}.json`, JSON.stringify(info, null, 2));
    cleanup(dir);
    return `${base}.png`;
  } catch (error) {
    log.debug("debug screenshot failed", { error: String(error) });
    return undefined;
  }
}
