import { loadConfig } from "../core/config.js";
import { AiMorseError } from "../core/errors.js";
import { isPlainObject } from "../core/util.js";
import { isLoopbackHost } from "../core/security.js";
import { BUILTIN_PROVIDERS, GENERIC_SELECTORS, defineCustomProvider } from "./builtin.js";
import type { ProviderDefinition, ProviderOverride, SelectorSet } from "./types.js";

const ALIASES: Record<string, string> = {
  gpt: "chatgpt",
  openai: "chatgpt",
  "chat-gpt": "chatgpt",
  google: "gemini",
  bard: "gemini",
  anthropic: "claude",
  xai: "grok",
  "x.ai": "grok",
  ds: "deepseek",
  pplx: "perplexity",
};

function cleanList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
}

function applyOverride(base: ProviderDefinition, override: ProviderOverride): ProviderDefinition {
  const selectors = { ...base.selectors };
  if (isPlainObject(override.selectors)) {
    for (const key of Object.keys(selectors) as Array<keyof SelectorSet>) {
      const mine = cleanList((override.selectors as Record<string, unknown>)[key]);
      if (!mine.length) continue;
      selectors[key] = override.replaceSelectors ? mine : [...mine, ...selectors[key].filter((s) => !mine.includes(s))];
    }
  }
  const phrases = { ...base.phrases };
  if (isPlainObject(override.phrases)) {
    for (const key of Object.keys(phrases) as Array<keyof typeof phrases>) {
      const raw = (override.phrases as Record<string, unknown>)[key];
      const mine = cleanList(raw).map((p) => p.toLowerCase());
      // loggedOutText is replaced (an empty list disables text-based login detection for that site).
      if (key === "loggedOutText" && Array.isArray(raw)) phrases[key] = mine;
      else if (mine.length) phrases[key] = [...mine, ...phrases[key]];
    }
  }
  return {
    ...base,
    name: override.name ?? base.name,
    homepage: override.homepage ?? base.homepage,
    newChatUrl: override.newChatUrl ?? base.newChatUrl,
    privateChatUrl: override.privateChatUrl ?? base.privateChatUrl,
    capabilities: { ...base.capabilities, ...(override.capabilities ?? {}) },
    selectors,
    phrases,
    timing: { ...base.timing, ...(override.timing ?? {}) },
  };
}

/** Adds the generic heuristics after the provider-specific selectors. */
export function withGenericFallbacks(def: ProviderDefinition): ProviderDefinition {
  const selectors = { ...def.selectors };
  for (const [key, generic] of Object.entries(GENERIC_SELECTORS) as Array<[keyof SelectorSet, string[]]>) {
    selectors[key] = [...selectors[key], ...generic.filter((s) => !selectors[key].includes(s))];
  }
  return { ...def, selectors };
}

/** Exact origins a provider may navigate to, type into or upload to. */
export function allowedOrigins(def: ProviderDefinition): string[] {
  return [...new Set([def.homepage, def.newChatUrl, def.privateChatUrl].filter((u): u is string => Boolean(u)).map((u) => new URL(u).origin))];
}

function assertSafeProviderUrls(def: ProviderDefinition): ProviderDefinition {
  for (const value of [def.homepage, def.newChatUrl, def.privateChatUrl]) {
    if (!value) continue;
    let url: URL;
    try { url = new URL(value); } catch { throw new AiMorseError("CONFIG_ERROR", `Provider ${def.id}: invalid URL "${value}".`); }
    const secure = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
    if (!secure || url.username || url.password) {
      throw new AiMorseError("CONFIG_ERROR", `Provider ${def.id}: URLs must use https (http only for localhost) and contain no credentials.`);
    }
  }
  return def;
}

export function listProviders(): ProviderDefinition[] {
  return listProvidersUnchecked().map(assertSafeProviderUrls);
}

function listProvidersUnchecked(): ProviderDefinition[] {
  const config = loadConfig();
  const overrides = config.providers ?? {};
  const result: ProviderDefinition[] = [];
  for (const builtin of BUILTIN_PROVIDERS) {
    const override = overrides[builtin.id];
    if (override?.disabled) continue;
    result.push(override ? applyOverride(builtin, override) : builtin);
  }
  for (const [id, raw] of Object.entries(overrides)) {
    if (BUILTIN_PROVIDERS.some((p) => p.id === id) || !isPlainObject(raw) || raw.disabled) continue;
    // "extends": reuse a built-in adapter with a different URL, e.g. a ChatGPT Project / custom GPT / Gem.
    const parentId = typeof raw.extends === "string" ? normalizeProviderId(raw.extends) : "";
    const parent = parentId ? BUILTIN_PROVIDERS.find((p) => p.id === parentId) : undefined;
    if (parent) {
      const base = {
        ...parent,
        id: id.toLowerCase(),
        name: typeof raw.name === "string" ? raw.name : `${parent.name} (${id})`,
        homepage: typeof raw.homepage === "string" ? raw.homepage : typeof raw.newChatUrl === "string" ? raw.newChatUrl : parent.homepage,
      };
      result.push(applyOverride(base, raw));
      continue;
    }
    if (typeof raw.newChatUrl !== "string" && typeof raw.homepage !== "string") continue;
    result.push(defineCustomProvider(id.toLowerCase(), raw as Parameters<typeof defineCustomProvider>[1]));
  }
  return result;
}

/** Finds the provider that owns a conversation URL (e.g. a chatgpt.com/c/... link). */
export function providerFromUrl(url: string): ProviderDefinition | null {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
  for (const provider of listProviders()) {
    for (const candidate of [provider.newChatUrl, provider.homepage]) {
      try {
        if (new URL(candidate).hostname.replace(/^www\./, "") === host) return withGenericFallbacks(provider);
      } catch {
        /* about:blank etc. */
      }
    }
  }
  return null;
}

export function normalizeProviderId(id: string): string {
  const key = id.trim().toLowerCase();
  return ALIASES[key] ?? key;
}

export function getProvider(id: string, capability?: "text" | "image" | "upload"): ProviderDefinition {
  const wanted = normalizeProviderId(id);
  const provider = listProviders().find((p) => p.id === wanted);
  if (!provider) {
    const known = listProviders()
      .map((p) => p.id)
      .join(", ");
    throw new AiMorseError("UNKNOWN_PROVIDER", `Unknown provider "${id}". Available: ${known}.`);
  }
  if (capability && !provider.capabilities[capability]) {
    const able = listProviders()
      .filter((p) => p.capabilities[capability])
      .map((p) => p.id)
      .join(", ");
    throw new AiMorseError("UNSUPPORTED", `${provider.name} does not support ${capability} in aimorse. Use one of: ${able}.`, {
      provider: provider.id,
    });
  }
  return withGenericFallbacks(provider);
}
