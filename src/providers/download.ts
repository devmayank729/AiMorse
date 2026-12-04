import fs from "node:fs";
import type { Page } from "playwright-core";
import { AiMorseError } from "../core/errors.js";
import { log } from "../core/logger.js";
import type { ImageCandidate } from "./page-scripts.js";
import type { ProviderDefinition } from "./types.js";

export interface DownloadedImage {
  bytes: Buffer;
  mime: string;
  method: string;
}

export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.toString("ascii", 0, 4) === "GIF8") return "image/gif";
  if (bytes.toString("ascii", 4, 8) === "ftyp" && /avif|avis/.test(bytes.toString("ascii", 8, 12))) return "image/avif";
  return null;
}

const MIN_BYTES = 6_000;

function accept(bytes: Buffer | null | undefined, method: string, minBytes = MIN_BYTES): DownloadedImage | null {
  if (!bytes || bytes.length < minBytes) return null;
  const mime = sniffImageMime(bytes);
  if (!mime) return null;
  return { bytes, mime, method };
}

async function viaPageFetch(page: Page, src: string): Promise<Buffer | null> {
  const base64 = await page.evaluate(async (url: string) => {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await (await response.blob()).arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }, src);
  return Buffer.from(base64, "base64");
}

async function viaDevToolsResource(page: Page, src: string): Promise<Buffer | null> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Page.enable");
    const tree = (await cdp.send("Page.getResourceTree")) as {
      frameTree: { frame: { id: string }; childFrames?: unknown[]; resources?: Array<{ url: string }> };
    };
    type FrameNode = { frame: { id: string }; childFrames?: FrameNode[]; resources?: Array<{ url: string }> };
    const frames: FrameNode[] = [];
    const visit = (node: FrameNode) => {
      frames.push(node);
      node.childFrames?.forEach(visit);
    };
    visit(tree.frameTree as FrameNode);
    const owner = frames.find((node) => node.resources?.some((resource) => resource.url === src)) ?? frames[0];
    const content = (await cdp.send("Page.getResourceContent", { frameId: owner.frame.id, url: src })) as {
      content: string;
      base64Encoded: boolean;
    };
    return Buffer.from(content.content, content.base64Encoded ? "base64" : "binary");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function viaContextRequest(page: Page, src: string): Promise<Buffer | null> {
  if (!/^https?:/i.test(src)) return null;
  const response = await page.context().request.get(src, { timeout: 60_000 });
  if (!response.ok()) return null;
  return Buffer.from(await response.body());
}

async function markTarget(page: Page, src: string): Promise<boolean> {
  return page.evaluate((url: string) => {
    document.querySelectorAll("[data-aimorse-target]").forEach((el) => el.removeAttribute("data-aimorse-target"));
    const img = Array.from(document.querySelectorAll("img")).find((el) => (el.currentSrc || el.src) === url);
    if (!img) return false;
    img.setAttribute("data-aimorse-target", "1");
    return true;
  }, src);
}

async function viaDownloadButton(page: Page, def: ProviderDefinition, src: string): Promise<Buffer | null> {
  if (!def.selectors.imageDownloadButton.length || !(await markTarget(page, src))) return null;
  const target = page.locator('[data-aimorse-target="1"]').first();
  await target.hover({ timeout: 5000 }).catch(() => undefined);
  // Find a download button close to the image (same card / overlay).
  const buttonHandle = await target.evaluateHandle((img: Element, selectors: string[]) => {
    let scope: Element | null = img;
    for (let depth = 0; depth < 7 && scope; depth++) {
      for (const selector of selectors) {
        try {
          const found = scope.querySelector(selector);
          if (found) return found;
        } catch {
          /* invalid selector */
        }
      }
      scope = scope.parentElement;
    }
    return null;
  }, def.selectors.imageDownloadButton);
  const button = buttonHandle.asElement();
  if (!button) return null;
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 20_000 }),
    button.click({ timeout: 5000, force: true }),
  ]);
  const file = await download.path();
  return file ? fs.readFileSync(file) : null;
}

async function viaCanvas(page: Page, src: string): Promise<Buffer | null> {
  const base64 = await page.evaluate((url: string) => {
    const img = Array.from(document.querySelectorAll("img")).find((el) => (el.currentSrc || el.src) === url);
    if (!img) return "";
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d")?.drawImage(img, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1] ?? "";
  }, src);
  return base64 ? Buffer.from(base64, "base64") : null;
}

async function viaScreenshot(page: Page, src: string): Promise<Buffer | null> {
  if (!(await markTarget(page, src))) return null;
  const target = page.locator('[data-aimorse-target="1"]').first();
  await target.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
  return target.screenshot({ timeout: 15_000, type: "png" });
}

/**
 * Gets the original image bytes using the most faithful method that works:
 * in-page fetch → DevTools resource cache → browser request → download button → canvas → screenshot.
 */
export async function downloadImage(page: Page, def: ProviderDefinition, candidate: ImageCandidate): Promise<DownloadedImage> {
  const attempts: Array<[string, () => Promise<Buffer | null>, number?]> = [
    ["page-fetch", () => viaPageFetch(page, candidate.src)],
    ["devtools-cache", () => viaDevToolsResource(page, candidate.src)],
    ["browser-request", () => viaContextRequest(page, candidate.src)],
    ["download-button", () => viaDownloadButton(page, def, candidate.src)],
    ["canvas", () => viaCanvas(page, candidate.src)],
    ["screenshot", () => viaScreenshot(page, candidate.src), 1000],
  ];
  const failures: string[] = [];
  for (const [method, attempt, minBytes] of attempts) {
    try {
      const result = accept(await attempt(), method, minBytes);
      if (result) {
        log.debug(`image downloaded via ${method}`, { bytes: result.bytes.length, mime: result.mime });
        return result;
      }
      failures.push(`${method}: no valid image`);
    } catch (error) {
      failures.push(`${method}: ${(error as Error).message.split("\n")[0]}`);
    }
  }
  throw new AiMorseError("DOWNLOAD_FAILED", `Could not download the generated image (${failures.join("; ")}).`, {
    provider: def.id,
  });
}
