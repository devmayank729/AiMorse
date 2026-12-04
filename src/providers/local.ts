import os from "node:os";
import { loadConfig } from "../core/config.js";
import { AiMorseError } from "../core/errors.js";
import { isLoopbackHost } from "../core/security.js";

/**
 * Local-model adapter for a documented loopback endpoint (Ollama's HTTP API: GET /api/tags, POST /api/show,
 * POST /api/chat). Rules:
 *  - only loopback hosts (127.0.0.1, ::1, localhost) are ever contacted; redirects are refused, so a
 *    loopback server cannot bounce a request to a remote host;
 *  - models are never downloaded automatically (no /api/pull) and there is no cloud or paid fallback;
 *  - the caller can cancel at any time (the HTTP stream is aborted, which stops generation).
 */

const MAX_RESPONSE_CHARS = 2_000_000;

export interface LocalEndpoint { base: string }

export function resolveLocalEndpoint(endpoint = loadConfig().localModel.endpoint): LocalEndpoint {
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new AiMorseError("CONFIG_ERROR", `localModel.endpoint is not a valid URL: ${endpoint}`); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || !isLoopbackHost(url.hostname)) {
    throw new AiMorseError("POLICY_BLOCKED", `Local model endpoint must be a loopback address (127.0.0.1, ::1 or localhost) without credentials; got ${url.host || endpoint}. No request was made.`, {
      hint: "AiMoRSE does not send prompts to remote model servers. Run the model on this computer.",
    });
  }
  // Connect to the numeric loopback address so a hosts-file entry for "localhost" cannot point elsewhere.
  const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
  return { base: `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}` };
}

async function call(endpoint: LocalEndpoint, route: string, init: RequestInit & { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Response> {
  const signals = [AbortSignal.timeout(init.timeoutMs ?? 15_000)];
  if (init.signal) signals.push(init.signal);
  let response: Response;
  try {
    response = await fetch(`${endpoint.base}${route}`, { ...init, redirect: "manual", signal: AbortSignal.any(signals) });
  } catch (error) {
    if (init.signal?.aborted) throw new AiMorseError("CANCELLED", "The local model request was cancelled.");
    if ((error as Error).name === "TimeoutError") throw new AiMorseError("TIMEOUT", "The local model server did not answer in time.");
    throw new AiMorseError("LOCAL_MODEL_UNAVAILABLE", `Cannot reach the local model server at ${endpoint.base}.`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new AiMorseError("POLICY_BLOCKED", "The local model server tried to redirect the request; redirects are refused so prompts cannot leave this computer.");
  }
  return response;
}

export interface LocalStatus {
  endpoint: string;
  reachable: boolean;
  serverVersion?: string;
  models: string[];
  model: string;
  modelAvailable: boolean;
  contextTokensConfigured: number;
  modelContextTokens?: number;
  parameterSize?: string;
  quantization?: string;
  maxPromptChars: number;
  approxPromptTokensAtMax: number;
  hardware: { cpuCores: number; totalMemoryGB: number; freeMemoryGB: number; platform: string };
  warnings: string[];
}

const sameModel = (a: string, b: string) => a === b || a === `${b}:latest` || `${a}`.replace(/:latest$/, "") === b;

/** Validates the endpoint and that the configured model is installed. Never pulls or loads anything. */
export async function checkLocalModel(signal?: AbortSignal): Promise<LocalStatus> {
  const config = loadConfig().localModel;
  const endpoint = resolveLocalEndpoint(config.endpoint);
  const warnings: string[] = [];
  const tags = await call(endpoint, "/api/tags", { signal });
  if (!tags.ok) throw new AiMorseError("LOCAL_MODEL_UNAVAILABLE", `The local server answered HTTP ${tags.status} for /api/tags (is this an Ollama-compatible server?).`);
  const body = (await tags.json().catch(() => ({}))) as { models?: Array<{ name?: string; model?: string }> };
  const models = (body.models ?? []).map((m) => m.name ?? m.model ?? "").filter(Boolean);
  const status: LocalStatus = {
    endpoint: endpoint.base, reachable: true, models, model: config.model,
    modelAvailable: Boolean(config.model) && models.some((m) => sameModel(m, config.model)),
    contextTokensConfigured: config.numCtx, maxPromptChars: config.maxPromptChars,
    approxPromptTokensAtMax: Math.ceil(config.maxPromptChars / 4),
    hardware: { cpuCores: os.cpus().length, totalMemoryGB: Math.round(os.totalmem() / 2 ** 30), freeMemoryGB: Math.round(os.freemem() / 2 ** 30 * 10) / 10, platform: `${process.platform}/${process.arch}` },
    warnings,
  };
  const version = await call(endpoint, "/api/version", { signal }).then((r) => r.json() as Promise<{ version?: string }>).catch(() => undefined);
  status.serverVersion = version?.version;
  if (!config.model) warnings.push('localModel.model is empty. Set it to one of the installed models listed in `models`.');
  else if (!status.modelAvailable) warnings.push(`Model "${config.model}" is not installed. AiMoRSE never downloads models; run \`ollama pull ${config.model}\` yourself if you want it.`);
  if (status.modelAvailable) {
    const show = await call(endpoint, "/api/show", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: config.model }), signal }).catch(() => undefined);
    const info = (await show?.json().catch(() => undefined)) as { details?: { parameter_size?: string; quantization_level?: string }; model_info?: Record<string, unknown> } | undefined;
    status.parameterSize = info?.details?.parameter_size;
    status.quantization = info?.details?.quantization_level;
    const ctx = Object.entries(info?.model_info ?? {}).find(([key]) => key.endsWith(".context_length"))?.[1];
    if (typeof ctx === "number") status.modelContextTokens = ctx;
  }
  if (status.approxPromptTokensAtMax > config.numCtx) warnings.push(`maxPromptChars (~${status.approxPromptTokensAtMax} tokens) is larger than the configured context (${config.numCtx} tokens): long prompts will be truncated by the server. Raise localModel.numCtx or lower maxPromptChars.`);
  if (status.modelContextTokens && config.numCtx > status.modelContextTokens) warnings.push(`numCtx ${config.numCtx} exceeds the model's trained context (${status.modelContextTokens}).`);
  if (status.hardware.freeMemoryGB < 4) warnings.push(`Only ${status.hardware.freeMemoryGB} GB of memory is free; large models may be slow or fail to load.`);
  return status;
}

export interface LocalAnswer {
  answer: string;
  model: string;
  durationMs: number;
  promptTokens?: number;
  outputTokens?: number;
  warnings: string[];
}

export async function askLocalModel(input: { prompt: string; signal?: AbortSignal; onProgress?: (message: string) => void }): Promise<LocalAnswer> {
  const config = loadConfig().localModel;
  const endpoint = resolveLocalEndpoint(config.endpoint);
  if (!config.model) throw new AiMorseError("CONFIG_ERROR", 'localModel.model is not set. Install a model yourself (for example `ollama pull llama3.2`) and set it in the config.');
  if (input.prompt.length > config.maxPromptChars) {
    throw new AiMorseError("INVALID_INPUT", `The prompt (${input.prompt.length} chars) exceeds localModel.maxPromptChars (${config.maxPromptChars}). Send fewer files or raise the limit if your hardware allows.`);
  }
  const warnings: string[] = [];
  if (Math.ceil(input.prompt.length / 4) > config.numCtx * 0.9) warnings.push(`The prompt is about ${Math.ceil(input.prompt.length / 4)} tokens; the context window is ${config.numCtx}. The server may silently truncate the beginning.`);
  const started = Date.now();
  // Model availability is verified before the prompt is sent.
  const tags = await call(endpoint, "/api/tags", { signal: input.signal });
  const names = (((await tags.json().catch(() => ({}))) as { models?: Array<{ name?: string }> }).models ?? []).map((m) => m.name ?? "");
  if (!names.some((name) => sameModel(name, config.model))) {
    throw new AiMorseError("LOCAL_MODEL_UNAVAILABLE", `Model "${config.model}" is not installed on the local server. Installed: ${names.join(", ") || "none"}.`, {
      hint: `AiMoRSE never downloads models. Run \`ollama pull ${config.model}\` yourself, or choose an installed model.`,
    });
  }
  input.onProgress?.(`asking local model ${config.model}`);
  const response = await call(endpoint, "/api/chat", {
    method: "POST", headers: { "content-type": "application/json" }, signal: input.signal, timeoutMs: config.timeoutSec * 1000,
    body: JSON.stringify({ model: config.model, stream: true, messages: [{ role: "user", content: input.prompt }], options: { num_ctx: config.numCtx } }),
  });
  if (!response.ok || !response.body) throw new AiMorseError("LOCAL_MODEL_UNAVAILABLE", `The local server answered HTTP ${response.status}.`);
  let answer = "";
  let promptTokens: number | undefined;
  let outputTokens: number | undefined;
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        const part = JSON.parse(line) as { message?: { content?: string }; done?: boolean; error?: string; prompt_eval_count?: number; eval_count?: number };
        if (part.error) throw new AiMorseError("PROVIDER_ERROR", `Local model error: ${part.error}`);
        answer += part.message?.content ?? "";
        if (part.done) { promptTokens = part.prompt_eval_count; outputTokens = part.eval_count; }
        if (answer.length > MAX_RESPONSE_CHARS) throw new AiMorseError("PROVIDER_ERROR", "The local model produced an unreasonably long answer; stopped.");
      }
    }
  } catch (error) {
    if (input.signal?.aborted) throw new AiMorseError("CANCELLED", "The local model request was cancelled.");
    if (error instanceof AiMorseError) throw error;
    if ((error as Error).name === "TimeoutError" || (error as Error).name === "AbortError") throw new AiMorseError("TIMEOUT", "The local model did not finish in time (localModel.timeoutSec).");
    throw new AiMorseError("PROVIDER_ERROR", `Could not read the local model stream: ${(error as Error).message}`);
  }
  if (!answer.trim()) throw new AiMorseError("PROVIDER_ERROR", "The local model returned an empty answer.");
  return { answer, model: config.model, durationMs: Date.now() - started, promptTokens, outputTokens, warnings };
}
