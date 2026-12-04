import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { admit } from "../core/admission.js";
import { findBrowser } from "../core/browser.js";
import { NAME, VERSION } from "../core/constants.js";
import { AiMorseError } from "../core/errors.js";
import { isLoopbackHost, readFileBounded, resolveInScope, safeUrl, writeOutputFile, type Scope } from "../core/security.js";

/**
 * Design inspiration workbench.
 *  - You choose ONE element per reference website (a CSS selector) and say why. A second pick on the same site
 *    is refused unless it explicitly replaces the first. Entire pages are never copied.
 *  - Stored per pick: source URL (no query/fragment), reason, a coarse computed-style subset, a shallow DOM outline
 *    with text cut to 60 characters, hover-state style changes, and your behavior notes.
 *  - Exported: coherent design tokens (JSON) and an implementation brief with responsive and accessibility checks.
 *  - A basic element picker is not novel; the value here is the disciplined capture and the coherent export.
 */

const STYLE_PROPS = [
  "color", "background-color", "border-top-color", "border-top-width", "border-radius", "font-family", "font-size", "font-weight",
  "line-height", "letter-spacing", "padding-top", "padding-right", "padding-bottom", "padding-left", "margin-top", "margin-bottom",
  "box-shadow", "transition-duration", "display", "gap", "width", "height", "min-height",
] as const;
type StyleProp = (typeof STYLE_PROPS)[number];

export interface OutlineNode { tag: string; role?: string; text?: string; classes?: string[]; children?: OutlineNode[] }
export interface DesignPick {
  id: string;
  site: string;
  sourceUrl: string;
  selector: string;
  reason: string;
  capturedAt: string;
  box: { width: number; height: number };
  styles: Partial<Record<StyleProp, string>>;
  hoverChanges: Partial<Record<StyleProp, { from: string; to: string }>>;
  focusVisible: boolean | "unknown";
  outline: OutlineNode;
  behaviorNotes: string[];
  viewportWidth: number;
}
interface Workbench { version: 1; project: string; picks: DesignPick[] }

const FILE = ".aimorse-design/workbench.json";

function validateUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new AiMorseError("INVALID_INPUT", `Invalid URL: ${value}`); }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  if (!secure || url.username || url.password) throw new AiMorseError("POLICY_BLOCKED", "Reference pages must use https (http only for localhost) and contain no URL credentials.");
  return url;
}

function load(scope: Scope, baseDir: string): Workbench {
  const root = scope.roots[0];
  const file = path.join(root, FILE);
  if (!fs.existsSync(file)) return { version: 1, project: path.basename(root), picks: [] };
  const real = resolveInScope(FILE, scope, baseDir);
  try {
    const data = JSON.parse(readFileBounded(real, 5_000_000).buffer.toString("utf8")) as Workbench;
    if (data.version !== 1 || !Array.isArray(data.picks)) throw new Error("bad shape");
    return data;
  } catch (error) {
    throw new AiMorseError("CONFIG_ERROR", `${FILE} is invalid (${(error as Error).message}); it was not modified.`);
  }
}

function save(scope: Scope, baseDir: string, data: Workbench) {
  writeOutputFile(scope, FILE, baseDir, JSON.stringify(data, null, 2) + "\n", { overwrite: true, extensions: [".json"] });
}

export interface CaptureInput {
  url: string;
  selector: string;
  reason: string;
  behaviorNotes?: string[];
  /** Replace the existing pick for this site. Without it a second pick on the same site is refused. */
  replace?: boolean;
  viewportWidth?: number;
  baseDir: string;
  extraRoots?: string[];
  signal?: AbortSignal;
}

export async function capturePick(input: CaptureInput): Promise<DesignPick> {
  const url = validateUrl(input.url);
  if (!input.reason?.trim()) throw new AiMorseError("INVALID_INPUT", "A reason is required: why is this element worth borrowing from?");
  if (!input.selector?.trim() || input.selector.length > 300) throw new AiMorseError("INVALID_INPUT", "Give one CSS selector (max 300 chars).");
  const scope = admit({ action: "handoff", baseDir: input.baseDir, extraRoots: input.extraRoots, outputPaths: [FILE] }).scope;
  const bench = load(scope, input.baseDir);
  const site = url.hostname.replace(/^www\./, "");
  const existing = bench.picks.find((pick) => pick.site === site);
  if (existing && !input.replace) {
    throw new AiMorseError("POLICY_BLOCKED", `${site} already has a selected element (${existing.id}). The workbench allows at most one element per reference site; pass replace=true to swap it.`);
  }
  const executable = findBrowser();
  if (!executable) throw new AiMorseError("BROWSER_NOT_FOUND", "No Chromium-based browser (Chrome, Edge, Brave, Chromium) was found.");
  const width = Math.min(2560, Math.max(320, input.viewportWidth ?? 1280));
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ executablePath: executable.path, headless: true, chromiumSandbox: true });
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", acceptDownloads: false });
    const page = await context.newPage();
    await page.goto(url.toString(), { waitUntil: "load", timeout: 30_000 });
    if (input.signal?.aborted) throw new AiMorseError("CANCELLED", "Cancelled.");
    const locator = page.locator(input.selector).first();
    if ((await page.locator(input.selector).count()) === 0) throw new AiMorseError("INVALID_INPUT", `Selector matched nothing on ${site}.`);
    const snapshot = await locator.evaluate((element, props) => {
      const read = (el: Element) => { const cs = getComputedStyle(el); const out: Record<string, string> = {}; for (const p of props) out[p] = cs.getPropertyValue(p); return out; };
      const outline = (el: Element, depth: number): { tag: string; role?: string; text?: string; classes?: string[]; children?: unknown[] } => {
        const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent ?? "").join(" ").replace(/\s+/g, " ").trim();
        const node: { tag: string; role?: string; text?: string; classes?: string[]; children?: unknown[] } = { tag: el.tagName.toLowerCase() };
        const role = el.getAttribute("role"); if (role) node.role = role;
        if (own) node.text = own.slice(0, 60);
        if (el.classList.length) node.classes = Array.from(el.classList).slice(0, 6);
        if (depth < 3 && el.children.length) node.children = Array.from(el.children).slice(0, 6).map((c) => outline(c, depth + 1));
        return node;
      };
      const rect = element.getBoundingClientRect();
      return { styles: read(element), outline: outline(element, 0), box: { width: Math.round(rect.width), height: Math.round(rect.height) } };
    }, [...STYLE_PROPS]);
    await locator.hover({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(350);
    const hovered = await locator.evaluate((el, props) => { const cs = getComputedStyle(el); const out: Record<string, string> = {}; for (const p of props) out[p] = cs.getPropertyValue(p); return out; }, [...STYLE_PROPS]).catch(() => snapshot.styles);
    const hoverChanges: DesignPick["hoverChanges"] = {};
    for (const prop of STYLE_PROPS) if (hovered[prop] !== snapshot.styles[prop]) hoverChanges[prop] = { from: snapshot.styles[prop], to: hovered[prop] };
    let focusVisible: DesignPick["focusVisible"] = "unknown";
    try {
      await locator.focus({ timeout: 2000 });
      focusVisible = await locator.evaluate((el) => { const cs = getComputedStyle(el); return (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== "none"; });
    } catch { /* not focusable */ }
    const pick: DesignPick = {
      id: `pick-${bench.picks.length + 1}-${site.replace(/[^a-z0-9]+/gi, "-")}`.slice(0, 60),
      site, sourceUrl: safeUrl(url.toString()), selector: input.selector, reason: input.reason.trim(), capturedAt: new Date().toISOString(),
      box: snapshot.box, styles: snapshot.styles as DesignPick["styles"], hoverChanges, focusVisible, outline: snapshot.outline as OutlineNode,
      behaviorNotes: (input.behaviorNotes ?? []).map((n) => n.slice(0, 300)).slice(0, 10), viewportWidth: width,
    };
    bench.picks = [...bench.picks.filter((p) => p.site !== site), pick];
    save(scope, input.baseDir, bench);
    return pick;
  } finally { await browser?.close().catch(() => undefined); }
}

export function listPicks(baseDir: string, extraRoots?: string[]): DesignPick[] {
  const scope = admit({ action: "handoff", baseDir, extraRoots }).scope;
  return load(scope, baseDir).picks;
}

// ------------------------------------------------------------------ tokens

type RGBA = { r: number; g: number; b: number; a: number };
export function parseColor(value: string | undefined): RGBA | null {
  const m = value?.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+%?))?\s*\)/);
  if (!m) return null;
  const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : Number(m[4]);
  return { r: +m[1], g: +m[2], b: +m[3], a };
}
const hex = (c: RGBA) => `#${[c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
function luminance(c: RGBA): number {
  const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}
export function contrast(a: RGBA, b: RGBA): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}
const saturation = (c: RGBA) => { const mx = Math.max(c.r, c.g, c.b), mn = Math.min(c.r, c.g, c.b); return mx === 0 ? 0 : (mx - mn) / mx; };

function mostCommon<T>(items: T[]): T | undefined {
  const counts = new Map<string, { item: T; n: number }>();
  for (const item of items) { const key = JSON.stringify(item); const entry = counts.get(key); if (entry) entry.n++; else counts.set(key, { item, n: 1 }); }
  return [...counts.values()].sort((a, b) => b.n - a.n)[0]?.item;
}
const px = (v: string | undefined) => { const n = parseFloat(v ?? ""); return Number.isFinite(n) ? n : undefined; };
const snap4 = (n: number) => Math.max(0, Math.round(n / 4) * 4);

/** Collapses the picks into one coherent token set: a single palette, type scale on a 4px-snapped rhythm, radius and shadow. */
export function buildTokens(picks: DesignPick[]) {
  if (!picks.length) throw new AiMorseError("INVALID_INPUT", "No elements selected yet.");
  const texts = picks.map((p) => parseColor(p.styles["color"])).filter((c): c is RGBA => !!c && c.a > 0.5);
  const surfaces = picks.map((p) => parseColor(p.styles["background-color"])).filter((c): c is RGBA => !!c && c.a > 0.5);
  const text = mostCommon(texts.map(hex)) ?? "#111111";
  const surfaceCandidates = surfaces.filter((c) => saturation(c) < 0.25);
  const surface = mostCommon(surfaceCandidates.map(hex)) ?? (luminance(parseColor(text.length ? `rgb(${parseInt(text.slice(1, 3), 16)},${parseInt(text.slice(3, 5), 16)},${parseInt(text.slice(5, 7), 16)})` : "")!) > 0.5 ? "#000000" : "#ffffff");
  const accentSource = [...surfaces, ...texts].filter((c) => saturation(c) >= 0.35).sort((a, b) => saturation(b) - saturation(a))[0];
  const accent = accentSource ? hex(accentSource) : undefined;
  const sizes = [...new Set(picks.map((p) => px(p.styles["font-size"])).filter((n): n is number => n !== undefined).map(Math.round))].sort((a, b) => a - b);
  const radii = picks.map((p) => px(p.styles["border-radius"])).filter((n): n is number => n !== undefined);
  const gaps = picks.flatMap((p) => ["padding-top", "padding-right", "padding-bottom", "padding-left", "margin-top", "margin-bottom"].map((k) => px(p.styles[k as StyleProp]))).filter((n): n is number => !!n && n > 0).map(snap4).filter((n) => n > 0);
  const toRgb = (h: string) => parseColor(`rgb(${parseInt(h.slice(1, 3), 16)},${parseInt(h.slice(3, 5), 16)},${parseInt(h.slice(5, 7), 16)})`)!;
  const families = picks.map((p) => p.styles["font-family"]?.split(",")[0]?.replace(/["']/g, "").trim()).filter((f): f is string => Boolean(f));
  const tokens = {
    $description: `Coherent token set derived from ${picks.length} selected element(s) by ${NAME} ${VERSION}. Values are starting points, not a copy of any site.`,
    color: {
      text: { $value: text }, surface: { $value: surface },
      ...(accent ? { accent: { $value: accent } } : {}),
      border: { $value: mostCommon(picks.map((p) => parseColor(p.styles["border-top-color"])).filter((c): c is RGBA => !!c && c.a > 0.2).map(hex)) ?? text },
    },
    font: { family: { base: { $value: mostCommon(families) ?? "system-ui" } }, weight: { base: { $value: mostCommon(picks.map((p) => p.styles["font-weight"]).filter(Boolean) as string[]) ?? "400" } } },
    fontSize: Object.fromEntries(sizes.slice(0, 7).map((size, i) => [`step-${i}`, { $value: `${size}px` }])),
    radius: { base: { $value: `${mostCommon(radii.map(Math.round)) ?? 0}px` } },
    space: Object.fromEntries([...new Set(gaps)].sort((a, b) => a - b).slice(0, 8).map((n, i) => [`s${i + 1}`, { $value: `${n}px` }])),
    shadow: { base: { $value: mostCommon(picks.map((p) => p.styles["box-shadow"]).filter((s): s is string => !!s && s !== "none")) ?? "none" } },
    motion: { duration: { $value: mostCommon(picks.map((p) => p.styles["transition-duration"]).filter((s): s is string => !!s && s !== "0s")) ?? "150ms" } },
  };
  return { tokens, textContrast: contrast(toRgb(text), toRgb(surface)), text, surface };
}

export function buildBrief(picks: DesignPick[], projectName: string) {
  const { tokens, textContrast } = buildTokens(picks);
  const lines = [
    `# Design brief: ${projectName}`, "",
    `Generated by ${NAME} ${VERSION} from ${picks.length} deliberately selected element(s). Use these as **inspiration**: do not copy a site's code, copy, imagery or branding.`, "",
    "## Selected references", "",
    ...picks.flatMap((p) => [`### ${p.site}`, `- Source: ${p.sourceUrl}`, `- Element: \`${p.selector}\` (${p.box.width}×${p.box.height}px at a ${p.viewportWidth}px viewport)`, `- Why it was chosen: ${p.reason}`,
      ...Object.entries(p.hoverChanges).map(([k, v]) => `- Hover changes ${k}: ${v.from} → ${v.to}`),
      ...(p.focusVisible === false ? ["- Focus: no visible focus style was detected on the reference. Do **not** copy that."] : []),
      ...p.behaviorNotes.map((n) => `- Behavior: ${n}`), ""]),
    "## Token summary", "", "```json", JSON.stringify(tokens, null, 2), "```", "",
    "## Implementation steps", "",
    "1. Add the tokens as CSS custom properties (or your framework's theme file) before building components.",
    "2. Rebuild the selected pattern from scratch using your own markup, copy and assets; match structure and behavior, not pixels.",
    "3. Reuse existing project components where they already exist.", "",
    "## Responsive checks", "",
    "- [ ] 320, 375, 768, 1024 and 1440 px widths: no horizontal scrolling, no clipped text.",
    "- [ ] Layout reflows (stacks) rather than shrinking below the token minimum font size.",
    "- [ ] Touch targets are at least 44×44 px on small screens.",
    "- [ ] Text can be zoomed to 200% without loss of content.", "",
    "## Accessibility checks", "",
    `- [ ] Text/surface contrast from the tokens is **${textContrast}:1** (needs ≥ 4.5:1 for body text, ≥ 3:1 for large text and UI borders).${textContrast < 4.5 ? " **This pair fails; choose different colors.**" : ""}`,
    "- [ ] Every interactive element has a visible focus style and a logical tab order.",
    "- [ ] Hover-only information is also available by keyboard and touch.",
    "- [ ] Motion respects `prefers-reduced-motion`.",
    "- [ ] Semantic elements and accessible names; run an automated checker and a keyboard-only pass.", "",
  ];
  return { markdown: lines.join("\n"), tokens, textContrast };
}

export function exportWorkbench(input: { baseDir: string; extraRoots?: string[]; outputDir?: string }) {
  const scope = admit({ action: "handoff", baseDir: input.baseDir, extraRoots: input.extraRoots, outputPaths: [input.outputDir ?? ".aimorse-design"] }).scope;
  const picks = load(scope, input.baseDir).picks;
  const brief = buildBrief(picks, path.basename(scope.roots[0]));
  const folder = input.outputDir ?? ".aimorse-design";
  const tokensPath = writeOutputFile(scope, path.join(folder, "design-tokens.json"), input.baseDir, JSON.stringify(brief.tokens, null, 2) + "\n", { overwrite: true, extensions: [".json"] });
  const briefPath = writeOutputFile(scope, path.join(folder, "implementation-brief.md"), input.baseDir, brief.markdown, { overwrite: true, extensions: [".md"] });
  return { tokensPath, briefPath, textContrast: brief.textContrast, picks: picks.length };
}
