import { anySession } from "../core/browser.js";
import { AiMorseError } from "../core/errors.js";

export type Fit = "cover" | "contain" | "fill" | "none";
export type OutputFormat = "png" | "jpeg" | "webp";

export interface ProcessOptions {
  width?: number;
  height?: number;
  fit: Fit;
  format: OutputFormat;
  quality: number;
}

export interface ProcessedImage {
  bytes: Buffer;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
}

interface CanvasArgs {
  base64: string;
  mime: string;
  width: number;
  height: number;
  fit: Fit;
  outMime: string;
  quality: number;
  maxSide: number;
}

/** Runs inside a blank browser tab: decode → crop/fit → encode. No native image libraries needed. */
async function canvasTransform(args: CanvasArgs) {
  const binary = atob(args.base64);
  const input = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) input[i] = binary.charCodeAt(i);
  const bitmap = await createImageBitmap(new Blob([input], { type: args.mime }));
  const sw = bitmap.width;
  const sh = bitmap.height;
  let tw = args.width || 0;
  let th = args.height || 0;
  if (!tw && !th) {
    tw = sw;
    th = sh;
  } else if (!th) {
    th = Math.round(sh * (tw / sw));
  } else if (!tw) {
    tw = Math.round(sw * (th / sh));
  }
  if (args.maxSide && Math.max(tw, th) > args.maxSide) {
    const scale = args.maxSide / Math.max(tw, th);
    tw = Math.round(tw * scale);
    th = Math.round(th * scale);
  }
  const canvas = new OffscreenCanvas(tw, th);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas unavailable");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  if (args.outMime === "image/jpeg") {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, tw, th);
  }
  if (args.fit === "cover") {
    const scale = Math.max(tw / sw, th / sh);
    const cw = tw / scale;
    const ch = th / scale;
    ctx.drawImage(bitmap, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, tw, th);
  } else if (args.fit === "contain") {
    const scale = Math.min(tw / sw, th / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    ctx.drawImage(bitmap, 0, 0, sw, sh, (tw - dw) / 2, (th - dh) / 2, dw, dh);
  } else {
    ctx.drawImage(bitmap, 0, 0, sw, sh, 0, 0, tw, th);
  }
  const blob = await canvas.convertToBlob({ type: args.outMime, quality: args.quality });
  const output = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < output.length; i += 0x8000) text += String.fromCharCode(...output.subarray(i, i + 0x8000));
  return { base64: btoa(text), width: tw, height: th, sourceWidth: sw, sourceHeight: sh, outType: blob.type };
}

async function transform(bytes: Buffer, mime: string, args: Omit<CanvasArgs, "base64" | "mime">) {
  const page = await (await anySession()).newPage();
  try {
    const result = await page.evaluate(canvasTransform, { ...args, base64: bytes.toString("base64"), mime });
    if (result.outType !== args.outMime) {
      throw new AiMorseError("UNSUPPORTED", `This browser cannot encode ${args.outMime} (got ${result.outType}).`);
    }
    return result;
  } finally {
    await page.close().catch(() => undefined);
  }
}

export async function processImage(bytes: Buffer, mime: string, options: ProcessOptions): Promise<ProcessedImage> {
  const outMime = `image/${options.format}`;
  const result = await transform(bytes, mime, {
    width: options.fit === "none" ? 0 : (options.width ?? 0),
    height: options.fit === "none" ? 0 : (options.height ?? 0),
    fit: options.fit === "none" ? "fill" : options.fit,
    outMime,
    quality: options.quality,
    maxSide: 0,
  });
  return {
    bytes: Buffer.from(result.base64, "base64"),
    width: result.width,
    height: result.height,
    sourceWidth: result.sourceWidth,
    sourceHeight: result.sourceHeight,
  };
}

/** Small JPEG thumbnail so the agent can visually check the result without loading a huge image. */
export async function makePreview(bytes: Buffer, mime: string, maxSide = 512): Promise<Buffer> {
  const result = await transform(bytes, mime, {
    width: 0,
    height: 0,
    fit: "fill",
    outMime: "image/jpeg",
    quality: 0.72,
    maxSide,
  });
  return Buffer.from(result.base64, "base64");
}
