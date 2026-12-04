import fs from "node:fs";
import path from "node:path";
import { admit } from "../core/admission.js";
import { loadConfig } from "../core/config.js";
import { AiMorseError, toAiMorseError } from "../core/errors.js";
import { log } from "../core/logger.js";
import { inspectImage, prepareAttachment, readFileBounded, resolveInScope, writeOutputFile } from "../core/security.js";
import { runPrompt, type Progress } from "../providers/engine.js";
import { getProvider, listProviders, normalizeProviderId } from "../providers/registry.js";
import { makePreview, processImage, type Fit, type OutputFormat } from "./postprocess.js";

export interface ImageRequest {
  prompt: string;
  outputPath: string;
  baseDir: string;
  /** "auto" (default) uses the configured fallback chain. */
  provider?: string;
  /** Explicit ordered provider list (overrides provider). */
  providers?: string[];
  width?: number;
  height?: number;
  aspectRatio?: string;
  fit?: Fit;
  references?: string[];
  overwrite?: boolean;
  /** Return early (skipped=true) when a valid image already exists at outputPath. */
  skipIfExists?: boolean;
  quality?: number;
  timeoutSec?: number;
  preview?: boolean;
  /** Pin one account, e.g. "chatgpt-2". */
  accountId?: string;
  /** Approved roots beyond baseDir (MCP workspace roots). */
  extraRoots?: string[];
  /** The caller confirms reference images may leave the computer (experimental_browser mode). */
  shareContext?: boolean;
  signal?: AbortSignal;
  onProgress?: Progress;
}

export interface ImageAttempt {
  provider: string;
  account?: string;
  code?: string;
  message?: string;
}

export interface ImageResult {
  path: string;
  width: number;
  height: number;
  bytes: number;
  format: OutputFormat;
  provider: string;
  providerName: string;
  account?: string;
  sourceWidth: number;
  sourceHeight: number;
  durationMs: number;
  attempts: ImageAttempt[];
  warnings: string[];
  conversationUrl?: string;
  preview?: { base64: string; mime: string };
  skipped?: boolean;
}

export class ImageGenerationError extends AiMorseError {
  attempts: ImageAttempt[];
  constructor(last: AiMorseError, attempts: ImageAttempt[]) {
    const tried = attempts.map((a) => `${a.account ?? a.provider} (${a.code})`).join(", ");
    super(last.code, attempts.length > 1 ? `All image providers failed — tried ${tried}. Last error: ${last.message}` : last.message, {
      hint: last.hint,
      provider: last.provider,
      debugScreenshot: last.debugScreenshot,
    });
    this.attempts = attempts;
  }
}

const FORMATS: Record<string, OutputFormat> = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp" };

export function parseSize(value: string | undefined): { width: number; height: number } | null {
  if (!value) return null;
  const match = value.match(/(\d{2,5})\s*[x×*]\s*(\d{2,5})/i);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

export function parseAspect(value: string | undefined): { w: number; h: number } | null {
  if (!value) return null;
  const named: Record<string, [number, number]> = {
    square: [1, 1],
    landscape: [3, 2],
    portrait: [2, 3],
    wide: [16, 9],
    widescreen: [16, 9],
    tall: [9, 16],
    story: [9, 16],
  };
  const key = value.trim().toLowerCase();
  if (named[key]) return { w: named[key][0], h: named[key][1] };
  const match = key.match(/(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const w = Number(match[1]);
  const h = Number(match[2]);
  return w > 0 && h > 0 ? { w, h } : null;
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

function ratioLabel(width: number, height: number): string {
  const divisor = gcd(Math.round(width), Math.round(height)) || 1;
  const w = Math.round(width / divisor);
  const h = Math.round(height / divisor);
  return w <= 32 && h <= 32 ? `${w}:${h}` : `${(width / height).toFixed(2)}:1`;
}

function targetSize(request: ImageRequest): { width?: number; height?: number } {
  const aspect = parseAspect(request.aspectRatio);
  let { width, height } = request;
  if (width && height) return { width, height };
  if (aspect) {
    if (width) height = Math.round((width * aspect.h) / aspect.w);
    else if (height) width = Math.round((height * aspect.w) / aspect.h);
    else if (aspect.w >= aspect.h) {
      width = 1536;
      height = Math.round((1536 * aspect.h) / aspect.w);
    } else {
      height = 1536;
      width = Math.round((1536 * aspect.w) / aspect.h);
    }
  }
  return { width, height };
}

function buildPrompt(request: ImageRequest, size: { width?: number; height?: number }, hasReferences: boolean): string {
  const lines = [
    "Create an image from the description below. Generate it right away — do not ask follow-up questions or offer options. Produce exactly one image.",
  ];
  if (size.width && size.height) {
    const orientation = size.width === size.height ? "square" : size.width > size.height ? "landscape" : "portrait";
    lines.push(`Aspect ratio: ${ratioLabel(size.width, size.height)} ${orientation} (final size ${size.width}×${size.height} px).`);
  }
  if (hasReferences) lines.push("Use the attached image(s) as the visual reference.");
  lines.push(`Description: ${request.prompt.trim()}`);
  return lines.join("\n");
}

/** True when the file is a real image (content sniffed, not trusted by extension) of a plausible size. */
export function isValidImageFile(file: string): boolean {
  try {
    const read = readFileBounded(file, 60 * 1024 * 1024);
    return read.size >= 6_000 && inspectImage(read.buffer) !== null;
  } catch {
    return false;
  }
}

function providerOrder(request: ImageRequest): string[] {
  const config = loadConfig();
  let ids: string[];
  if (request.providers?.length) ids = request.providers;
  else if (request.provider && request.provider !== "auto") ids = [request.provider];
  else ids = config.defaults.imageProviders;
  const known = new Set(listProviders().map((p) => p.id));
  const explicit = Boolean(request.providers?.length || (request.provider && request.provider !== "auto"));
  const result: string[] = [];
  for (const raw of ids) {
    const id = normalizeProviderId(raw);
    if (result.includes(id)) continue;
    if (!known.has(id)) {
      if (explicit) getProvider(id); // throws UNKNOWN_PROVIDER with the list of valid ids
      continue;
    }
    if (explicit) getProvider(id, "image"); // throws UNSUPPORTED for text-only providers
    else if (!getProvider(id).capabilities.image) continue;
    result.push(id);
  }
  if (!result.length) throw new AiMorseError("UNSUPPORTED", "No image-capable provider is configured.");
  return result;
}

export async function generateImage(request: ImageRequest): Promise<ImageResult> {
  const config = loadConfig();
  if (!request.prompt?.trim()) throw new AiMorseError("INVALID_INPUT", "The image prompt is empty.");
  if (!request.outputPath?.trim()) throw new AiMorseError("INVALID_INPUT", "output_path is required.");
  // Mode, roots (inputs and output), and disclosure are checked before any provider, account or file is touched.
  const first = admit({
    action: "image", baseDir: request.baseDir, extraRoots: request.extraRoots, capability: "image",
    inputPaths: request.references, outputPaths: [request.outputPath],
    sharesProjectContent: Boolean(request.references?.length), discloseExternally: request.shareContext,
  });
  const scope = first.scope;
  const output = resolveInScope(request.outputPath, scope, request.baseDir, { allowMissing: true });
  const format = FORMATS[path.extname(output).toLowerCase()];
  if (!format) {
    throw new AiMorseError("INVALID_INPUT", `output_path must end with .png, .jpg, .jpeg or .webp (got "${path.basename(output)}").`);
  }
  const started = Date.now();

  if (fs.existsSync(output)) {
    if (request.skipIfExists && isValidImageFile(output)) {
      return {
        path: output,
        width: 0,
        height: 0,
        bytes: fs.statSync(output).size,
        format,
        provider: "",
        providerName: "",
        sourceWidth: 0,
        sourceHeight: 0,
        durationMs: 0,
        attempts: [],
        warnings: [],
        skipped: true,
      };
    }
    if (!request.overwrite && !request.skipIfExists) {
      throw new AiMorseError("FILE_EXISTS", `A file already exists at ${output}.`);
    }
  }

  let order = providerOrder(request);
  if (request.accountId) {
    const owner = request.accountId.replace(/-\d+$/, "");
    order = [getProvider(owner, "image").id];
  }
  admit({
    action: "image", baseDir: request.baseDir, extraRoots: request.extraRoots, providers: order, capability: "image",
    needsUpload: Boolean(request.references?.length), accountId: request.accountId,
    sharesProjectContent: Boolean(request.references?.length), discloseExternally: request.shareContext,
  });
  // Reference images: inside the project, real images, metadata (EXIF/GPS) stripped into a private copy.
  const prepared = (request.references ?? []).map((ref) => {
    const item = prepareAttachment(ref, scope, request.baseDir);
    if (item.kind !== "image") throw new AiMorseError("INVALID_INPUT", `Reference is not an image: ${ref}`);
    return item;
  });
  const references = prepared.map((item) => item.uploadPath);

  const size = targetSize(request);
  const prompt = buildPrompt(request, size, references.length > 0);
  const attempts: ImageAttempt[] = [];
  let lastError: AiMorseError | undefined;

  for (const id of order) {
    const def = getProvider(id, "image");
    if (references.length && !def.capabilities.upload) {
      attempts.push({ provider: id, code: "UNSUPPORTED", message: "reference images not supported" });
      continue;
    }
    for (let round = 1; round <= 2; round++) {
      try {
        const outcome = await runPrompt({
          def,
          prompt,
          attachments: references,
          mode: "image",
          timeoutMs: Math.max(60, request.timeoutSec ?? config.defaults.imageTimeoutSec) * 1000,
          signal: request.signal,
          onProgress: request.onProgress,
          requireLogin: true,
          accountId: request.accountId,
          dedupeScope: output,
        });
        if (!outcome.image) throw new AiMorseError("NO_IMAGE", `${def.name} returned no image.`, { provider: id });
        request.onProgress?.(`${def.name}: saving ${path.basename(output)}`);
        const processed = await processImage(outcome.image.bytes, outcome.image.mime, {
          width: size.width,
          height: size.height,
          fit: request.fit ?? (size.width || size.height ? "cover" : "none"),
          format,
          quality: request.quality ?? 0.92,
        });
        // The result is validated by content (real MIME and dimensions), then published atomically inside the project.
        const checked = inspectImage(processed.bytes);
        const wantMime = `image/${format}`;
        if (!checked || checked.mime !== wantMime || (size.width && size.height && (checked.width !== size.width || checked.height !== size.height))) {
          throw new AiMorseError("NO_IMAGE", `The processed image failed validation (expected ${wantMime}${size.width ? ` ${size.width}×${size.height}` : ""}).`, { provider: id, submissionMayHaveOccurred: true });
        }
        writeOutputFile(scope, output, request.baseDir, processed.bytes, { overwrite: Boolean(request.overwrite || request.skipIfExists), extensions: Object.keys(FORMATS) });
        attempts.push({ provider: id, account: outcome.account.id });
        const warnings = [...outcome.warnings];
        if (size.width && size.height) {
          const sourceRatio = processed.sourceWidth / processed.sourceHeight;
          const targetRatio = size.width / size.height;
          if (Math.abs(sourceRatio - targetRatio) / targetRatio > 0.15 && (request.fit ?? "cover") === "cover") {
            warnings.push(
              `The model produced ${processed.sourceWidth}×${processed.sourceHeight}; it was center-cropped to ${size.width}×${size.height}. Check that nothing important was cut off.`,
            );
          }
        }
        let preview: ImageResult["preview"];
        if (request.preview) {
          try {
            preview = { base64: (await makePreview(processed.bytes, `image/${format}`)).toString("base64"), mime: "image/jpeg" };
          } catch (error) {
            log.debug("preview failed", { error: String(error) });
          }
        }
        return {
          path: output,
          width: processed.width,
          height: processed.height,
          bytes: processed.bytes.length,
          format,
          provider: id,
          providerName: def.name,
          account: outcome.account.id,
          sourceWidth: processed.sourceWidth,
          sourceHeight: processed.sourceHeight,
          durationMs: Date.now() - started,
          attempts,
          warnings,
          conversationUrl: outcome.conversationUrl,
          preview,
        };
      } catch (error) {
        const failure = toAiMorseError(error, id);
        if (failure.code === "CANCELLED" || request.signal?.aborted) throw failure;
        lastError = failure;
        attempts.push({ provider: id, account: failure.account, code: failure.code, message: failure.message });
        log.warn(`image via ${id} failed: ${failure.code} ${failure.message}`);
        if (round === 1 && failure.transient) {
          request.onProgress?.(`${def.name}: ${failure.code} — retrying once`);
          continue;
        }
        if (!failure.switchProvider) throw new ImageGenerationError(failure, attempts);
        request.onProgress?.(`${def.name}: ${failure.code} — trying the next provider`);
        break;
      }
    }
  }
  throw new ImageGenerationError(
    lastError ?? new AiMorseError("UNSUPPORTED", "No provider could take this request (reference images need upload support)."),
    attempts,
  );
}
