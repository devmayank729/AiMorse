/**
 * Functions in this file are serialized and executed INSIDE the web page via page.evaluate().
 * They must be fully self-contained: no imports, no references to outer variables or helpers.
 */

export interface StateSelectors {
  assistantMessage: string[];
  userMessage: string[];
  stop: string[];
  errorBanner: string[];
  generatedImage: string[];
}

export interface PageStateArgs {
  sel: StateSelectors;
  baseAssistantCount: number;
  assistantIndex: number;
  userIndex: number;
  wantImages: boolean;
  preImages: string[];
  minImageSize: number;
}

export interface ImageCandidate {
  src: string;
  width: number;
  height: number;
  alt: string;
  explicit: boolean;
}

export interface PageState {
  assistantCount: number;
  assistantIndex: number;
  userCount: number;
  userIndex: number;
  generating: boolean;
  lastText: string;
  banner: string;
  images: ImageCandidate[];
  bodyLength: number;
  url: string;
  title: string;
}

export function pageState(args: PageStateArgs): PageState {
  const visible = (el: Element | null): boolean => {
    if (!el) return false;
    const rect = (el as HTMLElement).getBoundingClientRect();
    if (rect.width < 1 && rect.height < 1) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity || "1") > 0.05;
  };
  const outermost = (els: Element[]) => els.filter((el) => !els.some((other) => other !== el && other.contains(el)));
  const pick = (list: string[], sticky: number): { els: Element[]; index: number } => {
    if (sticky >= 0 && list[sticky]) {
      try {
        const els = Array.from(document.querySelectorAll(list[sticky]));
        if (els.length) return { els: outermost(els), index: sticky };
      } catch {
        /* invalid selector */
      }
    }
    for (let i = 0; i < list.length; i++) {
      try {
        const els = Array.from(document.querySelectorAll(list[i]));
        if (els.length) return { els: outermost(els), index: i };
      } catch {
        /* invalid selector */
      }
    }
    return { els: [], index: sticky };
  };

  const assistants = pick(args.sel.assistantMessage, args.assistantIndex);
  const users = pick(args.sel.userMessage, args.userIndex);

  let generating = false;
  for (const selector of args.sel.stop) {
    try {
      for (const el of Array.from(document.querySelectorAll(selector))) {
        if (visible(el)) {
          generating = true;
          break;
        }
      }
    } catch {
      /* invalid selector */
    }
    if (generating) break;
  }

  const last = assistants.els.length > args.baseAssistantCount ? assistants.els[assistants.els.length - 1] : null;
  const lastText = last ? ((last as HTMLElement).innerText || last.textContent || "").trim() : "";

  let banner = "";
  for (const selector of args.sel.errorBanner) {
    try {
      for (const el of Array.from(document.querySelectorAll(selector))) {
        if (!visible(el)) continue;
        if (users.els.some((u) => u.contains(el))) continue;
        const text = ((el as HTMLElement).innerText || "").trim();
        // Long blocks are conversation content, not error toasts.
        if (text && text.length < 600) banner += " " + text;
      }
    } catch {
      /* invalid selector */
    }
  }

  const images: ImageCandidate[] = [];
  if (args.wantImages) {
    const pre = new Set(args.preImages);
    const blurred = (img: Element) => {
      let el: Element | null = img;
      for (let i = 0; i < 5 && el; i++) {
        const filter = getComputedStyle(el).filter || "";
        if (filter.includes("blur")) return true;
        el = el.parentElement;
      }
      return false;
    };
    const collect = (root: ParentNode) => {
      const pool = new Set<HTMLImageElement>();
      for (const selector of args.sel.generatedImage) {
        try {
          for (const el of Array.from(root.querySelectorAll(selector))) {
            if (el instanceof HTMLImageElement) pool.add(el);
            else el.querySelectorAll("img").forEach((img) => pool.add(img));
          }
        } catch {
          /* invalid selector */
        }
      }
      if (root !== document) root.querySelectorAll("img").forEach((img) => pool.add(img));
      const found: ImageCandidate[] = [];
      for (const img of Array.from(pool)) {
        const src = img.currentSrc || img.src;
        if (!src || !img.complete || pre.has(src)) continue;
        if (img.naturalWidth < args.minImageSize || img.naturalHeight < args.minImageSize) continue;
        if (users.els.some((u) => u.contains(img))) continue;
        const lower = src.toLowerCase();
        if (lower.includes("avatar") || lower.includes("gravatar") || lower.includes("favicon")) continue;
        if (blurred(img)) continue;
        const style = getComputedStyle(img);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") < 0.5) continue;
        const alt = img.alt || "";
        found.push({
          src,
          width: img.naturalWidth,
          height: img.naturalHeight,
          alt,
          explicit: /generated|ai generated|image of/i.test(alt),
        });
      }
      return found;
    };
    images.push(...(last ? collect(last) : []));
    if (!images.length) images.push(...collect(document));
  }

  return {
    assistantCount: assistants.els.length,
    assistantIndex: assistants.index,
    userCount: users.els.length,
    userIndex: users.index,
    generating,
    lastText,
    banner: banner.trim().slice(0, 1500),
    images,
    bodyLength: (document.body?.innerText || "").length,
    url: location.href,
    title: document.title,
  };
}

export function imageSources(): string[] {
  return Array.from(document.querySelectorAll("img"))
    .map((img) => img.currentSrc || img.src)
    .filter(Boolean);
}

export function challengeState(composerSelectors: string[]): { challenged: boolean; reason: string } {
  const title = (document.title || "").toLowerCase();
  if (/just a moment|attention required|verify you are human|security check|one more step/.test(title)) {
    return { challenged: true, reason: `page title "${document.title}"` };
  }
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    const src = (frame.getAttribute("src") || "").toLowerCase();
    if (/challenges\.cloudflare\.com|recaptcha|hcaptcha|arkoselabs|funcaptcha/.test(src)) {
      const rect = frame.getBoundingClientRect();
      const style = getComputedStyle(frame);
      if (rect.width > 60 && rect.height > 60 && style.visibility !== "hidden" && style.display !== "none") {
        return { challenged: true, reason: "a CAPTCHA frame is visible" };
      }
    }
  }
  let hasComposer = false;
  for (const selector of composerSelectors) {
    try {
      if (document.querySelector(selector)) {
        hasComposer = true;
        break;
      }
    } catch {
      /* invalid selector */
    }
  }
  if (!hasComposer) {
    const text = (document.body?.innerText || "").slice(0, 3000).toLowerCase();
    if (/verify you are human|verifying you are human|are you a robot|complete the security check|checking your browser|press and hold/.test(text)) {
      return { challenged: true, reason: "a human-verification page is showing" };
    }
  }
  return { challenged: false, reason: "" };
}

export function dismissDialogs(): number {
  const labels = ["close", "dismiss", "maybe later", "not now", "got it", "no thanks", "skip", "okay", "ok"];
  let clicked = 0;
  for (const dialog of Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]'))) {
    const rect = dialog.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    for (const button of Array.from(dialog.querySelectorAll('button, [role="button"]'))) {
      const label = ((button.getAttribute("aria-label") || "") + " " + ((button as HTMLElement).innerText || ""))
        .trim()
        .toLowerCase();
      if (labels.some((wanted) => label === wanted || label.startsWith(wanted + " ") || label.endsWith(" " + wanted))) {
        (button as HTMLElement).click();
        clicked++;
        break;
      }
    }
  }
  return clicked;
}

export function composerValue(el: Element): string {
  const value =
    el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el as HTMLElement).innerText || el.textContent || "";
  return value.replace(/\s+/g, " ").trim();
}

export function pasteText(el: Element, text: string): void {
  (el as HTMLElement).focus();
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  const data = new DataTransfer();
  data.setData("text/plain", text);
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}

export function pasteFiles(el: Element, files: Array<{ name: string; mime: string; base64: string }>): void {
  (el as HTMLElement).focus();
  const data = new DataTransfer();
  for (const file of files) {
    const binary = atob(file.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    data.items.add(new File([bytes], file.name, { type: file.mime }));
  }
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}

export function countMatches(selectors: string[]): number {
  let total = 0;
  for (const selector of selectors) {
    try {
      total += document.querySelectorAll(selector).length;
    } catch {
      /* invalid selector */
    }
  }
  return total;
}

/** True when a visible button/link reads exactly like a sign-in control (outside chat messages). */
export function loggedOutByText(args: { texts: string[]; exclude: string[] }): boolean {
  if (!args.texts.length) return false;
  const wanted = new Set(args.texts.map((t) => t.toLowerCase()));
  const excluded: Element[] = [];
  for (const selector of args.exclude) {
    try {
      excluded.push(...Array.from(document.querySelectorAll(selector)));
    } catch {
      /* invalid selector */
    }
  }
  for (const el of Array.from(document.querySelectorAll('a, button, [role="button"]'))) {
    const text = ((el as HTMLElement).innerText || "").trim().toLowerCase();
    if (!text || text.length > 30 || !wanted.has(text)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    if (excluded.some((container) => container.contains(el))) continue;
    return true;
  }
  return false;
}

/** Small non-interactive bar on sign-in tabs: which account to use here and how much time is left. */
export function showSignInBanner(args: { title: string; detail: string }): void {
  let bar = document.getElementById("aimorse-signin-banner");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "aimorse-signin-banner";
    bar.setAttribute(
      "style",
      "position:fixed;left:16px;bottom:16px;z-index:2147483647;pointer-events:none;max-width:420px;" +
        "padding:12px 16px;border-radius:14px;background:rgba(12,14,22,.92);color:#e7e9ee;" +
        "font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.35);" +
        "border:1px solid rgba(120,140,255,.35)",
    );
    (document.body || document.documentElement).appendChild(bar);
  }
  bar.innerHTML = "";
  const title = document.createElement("div");
  title.textContent = args.title;
  title.setAttribute("style", "font-weight:600;font-size:14px;margin-bottom:2px");
  const detail = document.createElement("div");
  detail.textContent = args.detail;
  detail.setAttribute("style", "color:#aab1c3");
  bar.appendChild(title);
  bar.appendChild(detail);
}

export function anyVisible(selectors: string[]): boolean {
  for (const selector of selectors) {
    try {
      for (const el of Array.from(document.querySelectorAll(selector))) {
        const rect = (el as HTMLElement).getBoundingClientRect();
        const style = getComputedStyle(el);
        if (rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none") return true;
      }
    } catch {
      /* invalid selector */
    }
  }
  return false;
}

export interface ExtractArgs {
  assistantMessage: string[];
  responseContent: string[];
  assistantIndex: number;
  promptTail: string;
  useFallback: boolean;
}

/** Converts the last assistant reply into clean Markdown (code fences with language, lists, tables, math). */
export function extractMarkdown(args: ExtractArgs): { markdown: string; text: string; source: string } {
  const outermost = (els: Element[]) => els.filter((el) => !els.some((other) => other !== el && other.contains(el)));
  let message: Element | null = null;
  const order = args.assistantIndex >= 0 ? [args.assistantIndex] : [];
  for (let i = 0; i < args.assistantMessage.length; i++) if (!order.includes(i)) order.push(i);
  for (const index of order) {
    try {
      const els = outermost(Array.from(document.querySelectorAll(args.assistantMessage[index])));
      if (els.length) {
        message = els[els.length - 1];
        break;
      }
    } catch {
      /* invalid selector */
    }
  }

  if (!message || args.useFallback) {
    const main = document.querySelector("main") || document.body;
    const all = (main as HTMLElement).innerText || "";
    const at = args.promptTail ? all.lastIndexOf(args.promptTail) : -1;
    const text = (at >= 0 ? all.slice(at + args.promptTail.length) : all).trim();
    return { markdown: text, text, source: "fallback" };
  }

  let root: Element = message;
  let best = 0;
  for (const selector of args.responseContent) {
    try {
      for (const candidate of Array.from(message.querySelectorAll(selector))) {
        const length = (candidate.textContent || "").length;
        if (length > best) {
          best = length;
          root = candidate;
        }
      }
    } catch {
      /* invalid selector */
    }
    if (best > 0) break;
  }

  const SKIP = new Set(["BUTTON", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "INPUT", "TEXTAREA", "SELECT", "NAV", "svg", "SVG"]);

  const codeLanguage = (pre: Element, code: Element | null): string => {
    const classes = `${code?.className || ""} ${pre.className || ""}`;
    const match = classes.match(/(?:language|lang)-([\w+#.-]+)/);
    if (match) return match[1];
    const attr = pre.getAttribute("data-language") || code?.getAttribute("data-language");
    if (attr) return attr.toLowerCase();
    const isLabel = (el: Element) => {
      if (el === pre || el.contains(pre) || (code && (el === code || el.contains(code) || code.contains(el)))) return "";
      if (el.closest("button")) return "";
      const label = (el.textContent || "").trim();
      return label && label.length < 20 && /^[a-z][\w+#.-]*$/i.test(label) && !/^copy/i.test(label) ? label.toLowerCase() : "";
    };
    // Header bars rendered next to the <pre> (Gemini, ChatGPT variants).
    let scope: Element | null = pre.parentElement;
    for (let depth = 0; depth < 3 && scope; depth++) {
      for (const header of Array.from(scope.querySelectorAll('[class*="code-block-decoration"], [class*="code-header"], [class*="code-block-header"]'))) {
        for (const el of [header, ...Array.from(header.querySelectorAll("span, div"))]) {
          const label = isLabel(el);
          if (label) return label;
        }
      }
      scope = scope.parentElement;
    }
    // Small label elements inside the <pre> but outside the <code>.
    for (const el of Array.from(pre.querySelectorAll("div, span"))) {
      const label = isLabel(el);
      if (label) return label;
    }
    return "";
  };

  const codeText = (pre: Element): { text: string; code: Element | null } => {
    const code = pre.querySelector("code");
    if (code) return { text: code.textContent || "", code };
    let bestEl: Element | null = null;
    let bestLength = 0;
    for (const el of Array.from(pre.querySelectorAll(".cm-content, [class*='code'], div"))) {
      const length = (el.textContent || "").length;
      if (length > bestLength) {
        bestLength = length;
        bestEl = el;
      }
    }
    const lines = bestEl?.querySelectorAll(".cm-line");
    if (lines && lines.length) return { text: Array.from(lines).map((l) => l.textContent || "").join("\n"), code: bestEl };
    return { text: (bestEl || pre).textContent || "", code: bestEl };
  };

  const walk = (node: Node, depth: number, inPre: boolean): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue || "";
      return inPre ? value : value.replace(/\s+/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as Element;
    const tag = el.tagName;
    if (SKIP.has(tag)) return "";
    if (el.getAttribute("aria-hidden") === "true" && !el.classList.contains("katex-html")) return "";
    if (el.classList.contains("sr-only")) return "";
    // Code-block headers rendered outside <pre> (language label + copy button), e.g. Gemini.
    if (/code-block-decoration|code-header|codeblock-header|code-block-header/.test(String(el.className))) return "";

    if (el.classList.contains("katex")) {
      const tex = el.querySelector('annotation[encoding="application/x-tex"]');
      if (tex) {
        const display = !!el.closest(".katex-display");
        return display ? `\n\n$$\n${tex.textContent}\n$$\n\n` : `$${tex.textContent}$`;
      }
    }

    const children = (nextDepth = depth) =>
      Array.from(el.childNodes)
        .map((child) => walk(child, nextDepth, inPre))
        .join("");

    switch (tag) {
      case "H1":
      case "H2":
      case "H3":
      case "H4":
      case "H5":
      case "H6":
        return `\n\n${"#".repeat(Number(tag[1]))} ${children().trim()}\n\n`;
      case "P":
        return `\n\n${children().trim()}\n\n`;
      case "BR":
        return "\n";
      case "HR":
        return "\n\n---\n\n";
      case "STRONG":
      case "B": {
        const inner = children();
        return inner.trim() ? `**${inner.trim()}**` : inner;
      }
      case "EM":
      case "I": {
        const inner = children();
        return inner.trim() ? `*${inner.trim()}*` : inner;
      }
      case "DEL":
      case "S":
        return `~~${children().trim()}~~`;
      case "CODE":
        return inPre ? el.textContent || "" : "`" + (el.textContent || "") + "`";
      case "PRE": {
        const { text, code } = codeText(el);
        const language = codeLanguage(el, code);
        const body = text.replace(/\n+$/, "");
        const fence = body.includes("```") ? "````" : "```";
        return `\n\n${fence}${language}\n${body}\n${fence}\n\n`;
      }
      case "A": {
        const inner = children().trim();
        const href = (el as HTMLAnchorElement).href;
        if (!inner) return "";
        if (!href || href.startsWith("javascript:")) return inner;
        return `[${inner}](${href})`;
      }
      case "IMG": {
        const img = el as HTMLImageElement;
        return img.alt && img.naturalWidth > 64 ? `![${img.alt}](${img.currentSrc || img.src})` : "";
      }
      case "UL":
      case "OL": {
        const ordered = tag === "OL";
        let counter = Number(el.getAttribute("start") || "1");
        const items = Array.from(el.children)
          .filter((child) => child.tagName === "LI")
          .map((li) => {
            const marker = ordered ? `${counter++}.` : "-";
            const inner = Array.from(li.childNodes)
              .map((child) => walk(child, depth + 1, inPre))
              .join("")
              .trim()
              .replace(/^\n+/, "");
            return `${"  ".repeat(depth)}${marker} ${inner}`;
          });
        return `\n\n${items.join("\n")}\n\n`;
      }
      case "BLOCKQUOTE": {
        const inner = children().trim();
        return `\n\n${inner
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")}\n\n`;
      }
      case "TABLE": {
        const rows = Array.from(el.querySelectorAll("tr")).map((row) =>
          Array.from(row.querySelectorAll("th, td")).map((cell) =>
            Array.from(cell.childNodes)
              .map((child) => walk(child, 0, false))
              .join("")
              .replace(/\s*\n+\s*/g, " ")
              .replace(/\|/g, "\\|")
              .trim(),
          ),
        );
        if (!rows.length) return "";
        const width = Math.max(...rows.map((row) => row.length));
        const pad = (row: string[]) => [...row, ...Array(width - row.length).fill("")];
        const lines = [`| ${pad(rows[0]).join(" | ")} |`, `| ${Array(width).fill("---").join(" | ")} |`];
        for (const row of rows.slice(1)) lines.push(`| ${pad(row).join(" | ")} |`);
        return `\n\n${lines.join("\n")}\n\n`;
      }
      case "DIV":
      case "SECTION":
      case "ARTICLE":
      case "HEADER":
      case "FOOTER":
      case "FIGURE":
        return `\n${children()}\n`;
      default:
        return children();
    }
  };

  const raw = walk(root, 0, false);
  // Collapse runs of blank lines everywhere except inside fenced code blocks.
  const parts = raw.split(/(\n`{3,4}[^\n]*\n[\s\S]*?\n`{3,4}\n)/g);
  const markdown = parts
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")))
    .join("")
    .trim();
  const text = ((root as HTMLElement).innerText || root.textContent || "").trim();
  return { markdown: markdown || text, text, source: "dom" };
}
