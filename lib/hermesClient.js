/**
 * lib/hermesClient.js — Native Hermes Agent Wire Transport & Adapter untuk Nroz AI.
 *
 * Menggantikan OpenAI Node.js SDK (`OpenAI/JS` + `X-Stainless-*`) dengan protokol HTTP/SSE
 * murni yang 100% mengikuti format panggilan `NousResearch/hermes-agent` (v0.23.4):
 *
 * 1. Identitas & Header Kanonik Hermes Agent (tanpa fingerprint SDK `X-Stainless-*`):
 *    - `User-Agent: HermesAgent/<ver>` (serta header spesifik rute: OpenRouter, Kimi, Qwen Portal,
 *      OpenCode `x-opencode-session`, NVIDIA NIM, Ramp Router, Codex `originator` + JWT Account ID).
 *    - `HTTP-Referer: https://hermes-agent.nousresearch.com` & `X-Title: Hermes Agent`.
 * 2. Multi-Wire Transport (`api_mode`):
 *    - `chat_completions`   -> `POST {baseUrl}/chat/completions`
 *    - `anthropic_messages` -> `POST {baseUrl}/messages` (atau `/v1/messages`)
 *    - `codex_responses`    -> `POST {baseUrl}/responses`
 *    Semuanya diekspos melalui antarmuka seragam `.chat.completions.create()` & `.embeddings.create()`.
 * 3. Sanitasi & Optimasi Payload ala Hermes Agent:
 *    - Penggabungan system prompt tunggal di indeks 0 (`developer` role pada model seri GPT-5/o-series).
 *    - Penghapusan `tool_choice: "auto"` redundan, `tools: []` kosong, lone UTF-16 surrogates, dan field liar.
 *    - Kanonikalisasi JSON `tool_calls[].function.arguments` & normalisasi ID tool 9-karakter untuk Mistral.
 *    - Echo-back `reasoning_content` (plus padding `" "` pada DeepSeek/Kimi/MiMo thinking tool-calls)
 *      dan preservasi `extra_content` (`thought_signature`) khusus Gemini.
 *    - Breakpoint `cache_control: { type: "ephemeral" }` otomatis untuk Claude & Qwen (4 titik).
 *    - `stream_options: { include_usage: true }` dengan auto-fallback per-rute bila ditolak 400/422,
 *      serta deteksi `isRouterTimeoutShim` ("Connect timeout, please try again later.").
 */

const crypto = require("crypto");
const os = require("os");

const HERMES_VERSION = (process.env.HERMES_VERSION || "0.23.4").trim();
const HERMES_REFERER = "https://hermes-agent.nousresearch.com";
const HERMES_TITLE = "Hermes Agent";
const QWEN_CODE_VERSION = "0.14.1";
const ROUTER_TIMEOUT_SHIM = "Connect timeout, please try again later.";
const TOOL_STREAMING_BETA = "fine-grained-tool-streaming-2025-05-14";
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";

const EXPLICIT_API_MODES = new Set(["chat_completions", "anthropic_messages", "codex_responses"]);
const OPENAI_COMPAT_WIRE_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal", "none"];
const EFFORT_LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const CODEX_ASTRA_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_GPT56_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const CODEX_LEGACY_EFFORTS = ["none", "low", "medium", "high", "xhigh"];
const DEVELOPER_ROLE_MODELS = ["o1", "o3", "o4", "gpt-5", "gpt-6", "codex"];
const CHAT_ONLY_OR_AGGREGATOR_DOMAINS = [
  "openrouter.ai",
  "openai.azure.com",
  "nousresearch.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "aiplatform.googleapis.com",
  "portal.qwen.ai",
  "aliyuncs.com",
  "api.kimi.com",
  "groq.com",
  "mistral.ai",
  "cerebras.ai",
  "minimax.io",
  "minimaxi.com"
];
const MISTRAL_MODEL_MARKERS = [
  "mistral",
  "magistral",
  "mixtral",
  "devstral",
  "codestral",
  "ministral",
  "pixtral",
  "voxtral"
];
const MISTRAL_ID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MISTRAL_TOOL_ID_RE = /^[A-Za-z0-9]{9}$/;
const VALID_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SURROGATE_RE = /[\uD800-\uDFFF]/g;

const STRIP_MSG_KEYS = new Set([
  "codex_reasoning_items",
  "codex_message_items",
  "tool_name",
  "effect_disposition",
  "timestamp",
  "platform_message_id",
  "message_id",
  "api_content",
  "anthropic_content_blocks",
  "bedrock_content_blocks",
  "finish_reason"
]);

// Cache kapabilitas rute saat runtime (seperti `route_verdicts` di Hermes Agent)
const routeVerdicts = new Map(); // normalizedBaseUrl -> { streamOptionsUnsupported, cacheControlUnsupported, reasoningUnsupported }

function getRouteVerdict(baseUrl) {
  const key = normalizeBaseUrl(baseUrl).toLowerCase();
  if (!routeVerdicts.has(key)) {
    routeVerdicts.set(key, {
      streamOptionsUnsupported: false,
      cacheControlUnsupported: false,
      reasoningUnsupported: false,
      includeEncryptedUnsupported: false,
      forceCodexResponses: false,
      unsupportedEmbedModels: new Set()
    });
  }
  return routeVerdicts.get(key);
}

function resetRouteVerdicts() {
  routeVerdicts.clear();
}

function hermesUserAgent(product = "HermesAgent") {
  return `${product}/${HERMES_VERSION}`;
}

function normalizeBaseUrl(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function parseHostname(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) return "";
  try {
    const parsed = new URL(clean.includes("://") ? clean : `https://${clean}`);
    return (parsed.hostname || "").toLowerCase();
  } catch {
    return "";
  }
}

function hostMatches(baseUrl, domain) {
  const host = parseHostname(baseUrl);
  const d = String(domain || "").toLowerCase().replace(/^\.+/, "");
  return Boolean(host && d && (host === d || host.endsWith(`.${d}`)));
}

function isLoopbackHost(baseUrl) {
  const host = parseHostname(baseUrl);
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isNativeGeminiBaseUrl(baseUrl) {
  return hostMatches(baseUrl, "generativelanguage.googleapis.com") || hostMatches(baseUrl, "aiplatform.googleapis.com");
}

function isOfficialCodexBaseUrl(baseUrl) {
  try {
    const u = new URL(normalizeBaseUrl(baseUrl));
    const p = u.pathname.replace(/\/+$/, "");
    return (
      u.protocol === "https:" &&
      u.hostname.toLowerCase() === "chatgpt.com" &&
      (!u.port || u.port === "443") &&
      (p === "/backend-api/codex" || p.startsWith("/backend-api/codex/"))
    );
  } catch {
    return false;
  }
}

/**
 * Deteksi apakah model GPT-5.x / GPT-6.x / Codex memerlukan Responses API (`/v1/responses`)
 * persis seperti `agent_init.py` + `_provider_model_requires_responses_api` di Hermes Agent.
 */
function modelRequiresResponsesApi(model, baseUrl = "", provider = "") {
  const cleanUrl = normalizeBaseUrl(baseUrl);
  const prov = String(provider || "").trim().toLowerCase();
  if (
    prov === "openrouter" ||
    prov === "nous" ||
    prov === "azure" ||
    CHAT_ONLY_OR_AGGREGATOR_DOMAINS.some((d) => hostMatches(cleanUrl, d))
  ) {
    return false;
  }
  const bare = String(model || "").trim().toLowerCase().split("/").pop() || "";
  if (!bare) return false;
  return (
    bare.startsWith("gpt-5") ||
    bare.startsWith("gpt-6") ||
    bare.startsWith("gpt-daybreak") ||
    bare.startsWith("codex-") ||
    bare.includes("-codex")
  );
}

/**
 * Menentukan `api_mode` persis seperti `agent/agent_init.py::_resolve_api_mode` di Hermes Agent.
 */
function resolveHermesApiMode({ baseUrl = "", apiMode = "auto", model = "", provider = "" } = {}) {
  const cleanMode = String(apiMode || "").trim().toLowerCase();
  if (EXPLICIT_API_MODES.has(cleanMode)) return cleanMode;

  const cleanUrl = normalizeBaseUrl(baseUrl);
  const lowerUrl = cleanUrl.toLowerCase();
  const prov = String(provider || process.env.HERMES_PROVIDER || "").trim().toLowerCase();
  const modelLower = String(model || "").trim().toLowerCase();

  if (cleanUrl && getRouteVerdict(cleanUrl).forceCodexResponses) {
    return "codex_responses";
  }
  if (
    prov === "openai-codex" ||
    prov === "router" ||
    prov === "ramp-router" ||
    prov === "xai" ||
    prov === "xai-oauth"
  ) {
    return "codex_responses";
  }
  if (hostMatches(cleanUrl, "chatgpt.com") && lowerUrl.includes("/backend-api/codex")) {
    return "codex_responses";
  }
  if (hostMatches(cleanUrl, "api.router.com") || hostMatches(cleanUrl, "api.x.ai")) {
    return "codex_responses";
  }
  if (prov === "anthropic" || hostMatches(cleanUrl, "api.anthropic.com")) {
    return "anthropic_messages";
  }
  if (lowerUrl.endsWith("/anthropic")) {
    return "anthropic_messages";
  }
  if (
    (prov === "nous" || hostMatches(cleanUrl, "nousresearch.com")) &&
    (modelLower.startsWith("anthropic/") || modelLower.startsWith("claude"))
  ) {
    return "anthropic_messages";
  }
  if (hostMatches(cleanUrl, "api.openai.com") || modelRequiresResponsesApi(model, cleanUrl, prov)) {
    return "codex_responses";
  }
  return "chat_completions";
}

/**
 * Ekstraksi header akun ChatGPT dari JWT OAuth untuk endpoint Codex (`agent/codex_headers.py`).
 */
function extractCodexAccountHeaders(accessToken) {
  const out = {};
  if (!accessToken || typeof accessToken !== "string") return out;
  try {
    const parts = accessToken.trim().split(".");
    if (parts.length < 2) return out;
    const pad = "=".repeat((4 - (parts[1].length % 4)) % 4);
    const jsonStr = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").toString("utf-8");
    const payload = JSON.parse(jsonStr);
    const auth = payload?.["https://api.openai.com/auth"] || {};
    if (typeof auth.chatgpt_account_id === "string" && auth.chatgpt_account_id) {
      out["ChatGPT-Account-ID"] = auth.chatgpt_account_id;
    }
    const residency = auth.chatgpt_data_residency || auth.chatgpt_compute_residency;
    if (typeof residency === "string" && residency.trim()) {
      out["x-openai-internal-codex-residency"] = residency.trim();
    }
  } catch (_) {}
  return out;
}

function cacheScopeFromSessionId(sessionId) {
  const raw = String(sessionId || "").trim();
  if (!raw) return "";
  return raw.replace(/[^A-Za-z0-9_.:@-]/g, "_").slice(0, 64);
}

function parseExtraHeadersEnv(raw) {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v !== null && v !== undefined) out[String(k)] = String(v);
    }
    return out;
  }
  try {
    const parsed = JSON.parse(String(raw));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== null && v !== undefined) out[String(k)] = String(v);
      }
      return out;
    }
  } catch (_) {}
  return {};
}

/**
 * Menyusun HTTP headers persis seperti Hermes Agent (TANPA `OpenAI/JS` maupun `X-Stainless-*`).
 */
function buildHermesHeaders({
  baseUrl = "",
  apiKey = "",
  model = "",
  apiMode = "chat_completions",
  stream = false,
  sessionId = "",
  provider = "",
  extraHeaders = null
} = {}) {
  const cleanUrl = normalizeBaseUrl(baseUrl);
  const modelLower = String(model || "").toLowerCase();
  const prov = String(provider || process.env.HERMES_PROVIDER || "").trim().toLowerCase();
  const scopeKey = cacheScopeFromSessionId(sessionId);
  const customUa = (process.env.HERMES_USER_AGENT || "").trim();

  const headers = {
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream, application/json" : "application/json"
  };

  // 1. Identitas & atribusi kanonik Hermes per rute (`client_lifecycle.py` & `auxiliary_client.py`)
  if (hostMatches(cleanUrl, "portal.qwen.ai")) {
    const qwenUa = `QwenCode/${QWEN_CODE_VERSION} (${os.platform()}; ${os.arch()})`;
    headers["User-Agent"] = customUa || qwenUa;
    headers["X-DashScope-CacheControl"] = "enable";
    headers["X-DashScope-UserAgent"] = qwenUa;
    headers["X-DashScope-AuthType"] = "qwen-oauth";
  } else if (hostMatches(cleanUrl, "api.kimi.com")) {
    headers["User-Agent"] = customUa || "claude-code/0.1.0";
    headers["HTTP-Referer"] = HERMES_REFERER;
    headers["X-Title"] = HERMES_TITLE;
  } else if (hostMatches(cleanUrl, "chatgpt.com") && cleanUrl.toLowerCase().includes("/backend-api/codex")) {
    if (isOfficialCodexBaseUrl(cleanUrl)) {
      headers["User-Agent"] = customUa || hermesUserAgent("HermesAgent");
      headers.originator = "hermes-agent";
    } else {
      headers["User-Agent"] = customUa || "codex_cli_rs/0.0.0 (Hermes Agent)";
      headers.originator = "codex_cli_rs";
    }
    Object.assign(headers, extractCodexAccountHeaders(apiKey));
  } else if (hostMatches(cleanUrl, "api.router.com") || hostMatches(cleanUrl, "x.ai")) {
    headers["User-Agent"] = customUa || hermesUserAgent("Hermes-Agent");
  } else if (hostMatches(cleanUrl, "nousresearch.com")) {
    // Nous Portal tidak menerima atribusi OpenRouter (`client_lifecycle.py` L658)
    headers["User-Agent"] = customUa || hermesUserAgent("HermesAgent");
  } else {
    // Kanonik Hermes Agent untuk OpenRouter, Clouvia Router, Vercel AI Gateway, OpenCode, Fireworks, dan custom gateway
    headers["User-Agent"] = customUa || hermesUserAgent("HermesAgent");
    headers["HTTP-Referer"] = process.env.HERMES_HTTP_REFERER || HERMES_REFERER;
    headers["X-Title"] = process.env.HERMES_X_TITLE || HERMES_TITLE;
  }

  // Tambahan header spesifik host
  if (hostMatches(cleanUrl, "openrouter.ai")) {
    headers["X-OpenRouter-Categories"] = "productivity,cli-agent";
    const orCache = (process.env.HERMES_OPENROUTER_CACHE || "").trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(orCache)) {
      headers["X-OpenRouter-Cache"] = "true";
      const ttl = Number(process.env.HERMES_OPENROUTER_CACHE_TTL);
      if (Number.isInteger(ttl) && ttl >= 1 && ttl <= 86400) {
        headers["X-OpenRouter-Cache-TTL"] = String(ttl);
      }
    }
    if (modelLower.includes("claude")) {
      headers["x-anthropic-beta"] = TOOL_STREAMING_BETA;
    }
    if (scopeKey && (modelLower.startsWith("x-ai/grok") || modelLower.startsWith("grok"))) {
      headers["x-grok-conv-id"] = scopeKey;
    }
  }

  if (hostMatches(cleanUrl, "integrate.api.nvidia.com")) {
    headers["X-BILLING-INVOKE-ORIGIN"] = "HermesAgent";
  }

  // OpenCode session affinity (`agent/opencode_affinity.py`)
  if (hostMatches(cleanUrl, "opencode.ai") || prov.startsWith("opencode")) {
    headers["x-opencode-session"] = scopeKey || `oneshot-${crypto.randomBytes(8).toString("hex")}`;
  }

  // Custom session affinity header (misal LiteLLM `x-litellm-session-id`)
  const affinityHeader = (process.env.HERMES_SESSION_AFFINITY_HEADER || "").trim();
  if (affinityHeader && scopeKey) {
    headers[affinityHeader] = scopeKey;
  }

  // 2. Autentikasi & header protokol berdasarkan `api_mode`
  const trimmedKey = String(apiKey || "").trim();
  const effectiveKey = trimmedKey || (isLoopbackHost(cleanUrl) ? "no-key-required" : "");

  if (apiMode === "anthropic_messages") {
    headers["anthropic-version"] = "2023-06-01";
    const isNativeAnthropic = hostMatches(cleanUrl, "api.anthropic.com");
    const isOAuth = trimmedKey.startsWith("sk-ant-oat");
    const isMinimax = hostMatches(cleanUrl, "minimax.io") || hostMatches(cleanUrl, "minimaxi.com");

    const betas = [INTERLEAVED_THINKING_BETA];
    if (!isMinimax) betas.push(TOOL_STREAMING_BETA);
    if (isNativeAnthropic && isOAuth) {
      betas.push("claude-code-20250219", "oauth-2025-04-20");
    }
    headers["anthropic-beta"] = betas.join(",");

    if (effectiveKey) {
      if (isNativeAnthropic && isOAuth) {
        headers.Authorization = `Bearer ${effectiveKey}`;
      } else if (isNativeAnthropic) {
        headers["x-api-key"] = effectiveKey;
      } else {
        // Endpoint pihak ketiga `/anthropic` (Clouvia, MiniMax, Z.ai, LiteLLM, OpenCode)
        headers["x-api-key"] = effectiveKey;
        headers.Authorization = `Bearer ${effectiveKey}`;
      }
    }
  } else if (effectiveKey) {
    headers.Authorization = `Bearer ${effectiveKey}`;
  }

  // 3. Override header kustom pengguna (menang paling akhir seperti `model.default_headers` di Hermes)
  const envExtra = parseExtraHeadersEnv(process.env.HERMES_EXTRA_HEADERS);
  const callExtra = parseExtraHeadersEnv(extraHeaders);
  for (const src of [envExtra, callExtra]) {
    for (const [k, v] of Object.entries(src)) {
      // Hapus key case-insensitive lama agar tidak duplikat header
      for (const existingKey of Object.keys(headers)) {
        if (existingKey.toLowerCase() === k.toLowerCase() && existingKey !== k) {
          delete headers[existingKey];
        }
      }
      headers[k] = v;
    }
  }

  return headers;
}

// ============================================================
// SANITASI PESAN & PAYLOAD (HERMES WIRE FORMAT)
// ============================================================

function sanitizeSurrogates(str) {
  if (typeof str !== "string") return str;
  return str.replace(SURROGATE_RE, "\uFFFD");
}

function sanitizeStructureSurrogates(val) {
  if (typeof val === "string") return sanitizeSurrogates(val);
  if (Array.isArray(val)) return val.map(sanitizeStructureSurrogates);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) out[k] = sanitizeStructureSurrogates(v);
    }
    return out;
  }
  return val;
}

function coerceToolName(name, fallback = "invalid_tool_call") {
  if (typeof name !== "string") return fallback;
  if (VALID_TOOL_NAME_RE.test(name)) return name;
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 64) || fallback;
}

function canonicalizeJsonArgs(rawArgs) {
  if (typeof rawArgs !== "string") {
    try {
      return JSON.stringify(rawArgs || {});
    } catch {
      return "{}";
    }
  }
  const trimmed = rawArgs.trim();
  if (!trimmed) return "{}";
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      return JSON.stringify(parsed);
    }
    return trimmed;
  } catch {
    return rawArgs;
  }
}

function routeRequiresMistralToolIds(model, baseUrl) {
  if (hostMatches(baseUrl, "mistral.ai")) return true;
  const m = String(model || "").toLowerCase();
  return MISTRAL_MODEL_MARKERS.some((marker) => m.includes(marker));
}

function mistralToolId(key) {
  const str = String(key || "call_0");
  if (MISTRAL_TOOL_ID_RE.test(str)) return str;
  const digest = crypto.createHash("sha256").update(str, "utf8").digest();
  let num = digest.readBigUInt64BE(0);
  const chars = [];
  for (let i = 0; i < 9; i++) {
    const rem = Number(num % 62n);
    num = num / 62n;
    chars.push(MISTRAL_ID_ALPHABET[rem]);
  }
  return chars.join("");
}

function modelConsumesThoughtSignature(model, baseUrl) {
  const m = String(model || "").toLowerCase();
  return m.includes("gemini") || m.includes("gemma") || isNativeGeminiBaseUrl(baseUrl);
}

function routeSupportsReasoningEcho(model, baseUrl) {
  if (
    hostMatches(baseUrl, "groq.com") ||
    hostMatches(baseUrl, "mistral.ai") ||
    hostMatches(baseUrl, "cerebras.ai") ||
    hostMatches(baseUrl, "api.openai.com")
  ) {
    return false;
  }
  return true;
}

function modelNeedsThinkingReasoningPad(model, baseUrl) {
  if (!routeSupportsReasoningEcho(model, baseUrl)) return false;
  const m = String(model || "").toLowerCase();
  return m.includes("deepseek") || m.includes("kimi") || m.includes("moonshot") || m.includes("mimo");
}

function modelForcesMaxCompletionTokens(model, baseUrl) {
  if (!hostMatches(baseUrl, "api.openai.com")) return false;
  const leaf = String(model || "").trim().toLowerCase().split("/").pop() || "";
  return (
    leaf.startsWith("gpt-4o") ||
    leaf.startsWith("gpt-4.1") ||
    leaf.startsWith("gpt-5") ||
    leaf.startsWith("o1") ||
    leaf.startsWith("o3") ||
    leaf.startsWith("o4")
  );
}

function shouldSwapDeveloperRole(model, baseUrl) {
  if (!hostMatches(baseUrl, "api.openai.com")) return false;
  const m = String(model || "").toLowerCase();
  return DEVELOPER_ROLE_MODELS.some((p) => m.includes(p));
}

/**
 * Menormalkan daftar pesan ke format kawat Hermes Agent:
 * - Menggabungkan seluruh pesan `system` di awal menjadi 1 pesan `system` tunggal (menjaga cache prefix
 *   & mencegah error 400 pada router ketat / model Anthropic / DeepSeek / Mistral).
 * - Mengubah pesan `system` di tengah percakapan menjadi catatan user kontekstual.
 * - Sanitasi `tool_calls`, `tool_call_id`, `reasoning_content`, dan pasangan `extra_content`.
 */
function sanitizeMessagesForHermesWire(messages, { model = "", baseUrl = "", allowReasoningEcho = true } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  const mistralIds = routeRequiresMistralToolIds(model, baseUrl);
  const keepThoughtSig = modelConsumesThoughtSignature(model, baseUrl);
  const echoReasoning = allowReasoningEcho && routeSupportsReasoningEcho(model, baseUrl);
  const padReasoning = echoReasoning && modelNeedsThinkingReasoningPad(model, baseUrl);

  // 1. Kumpulkan pesan system di awal menjadi 1 blok tunggal
  const systemParts = [];
  const rest = [];
  let seenNonSystem = false;

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.role === "system" && !seenNonSystem) {
      const text = typeof raw.content === "string" ? raw.content.trim() : "";
      if (text) systemParts.push(text);
      continue;
    }
    seenNonSystem = true;
    if (raw.role === "system") {
      // Pesan system di tengah giliran (mis. peringatan batas langkah) diubah jadi user note seperti Hermes
      const text = typeof raw.content === "string" ? raw.content.trim() : "";
      if (text) rest.push({ role: "user", content: text });
      continue;
    }
    rest.push(raw);
  }

  const out = [];
  if (systemParts.length > 0) {
    const sysRole = shouldSwapDeveloperRole(model, baseUrl) ? "developer" : "system";
    out.push({ role: sysRole, content: sanitizeSurrogates(systemParts.join("\n\n")) });
  }

  for (const msg of rest) {
    const clean = {};
    for (const [k, v] of Object.entries(msg)) {
      if (STRIP_MSG_KEYS.has(k) || k.startsWith("_")) continue;
      if (msg.role === "tool" && k === "name") continue;
      if (k === "reasoning" || k === "reasoning_content" || k === "reasoning_details") continue;
      clean[k] = v;
    }

    if (typeof clean.content === "string") {
      clean.content = sanitizeSurrogates(clean.content.trim());
    } else if (Array.isArray(clean.content)) {
      clean.content = sanitizeStructureSurrogates(clean.content);
    }

    if (clean.role === "tool" && clean.tool_call_id) {
      clean.tool_call_id = mistralIds ? mistralToolId(clean.tool_call_id) : String(clean.tool_call_id);
      if (clean.content === null || clean.content === undefined) clean.content = "";
    }

    if (clean.role === "assistant") {
      const hasToolCalls = Array.isArray(clean.tool_calls) && clean.tool_calls.length > 0;
      if (!hasToolCalls) {
        delete clean.tool_calls;
      } else {
        clean.tool_calls = clean.tool_calls.map((tc, idx) => {
          const rawId = tc?.id || tc?.call_id || `call_${idx}`;
          const id = mistralIds ? mistralToolId(rawId) : String(rawId);
          const fnName = coerceToolName(tc?.function?.name || "tool");
          const fnArgs = sanitizeSurrogates(canonicalizeJsonArgs(tc?.function?.arguments));
          const normTc = {
            id,
            type: "function",
            function: { name: fnName, arguments: fnArgs }
          };
          if (keepThoughtSig) {
            if (tc?.extra_content) normTc.extra_content = tc.extra_content;
            if (tc?.function?.thought_signature) normTc.function.thought_signature = tc.function.thought_signature;
          }
          return normTc;
        });
      }

      if (echoReasoning) {
        const rc = msg.reasoning_content ?? msg.reasoning;
        if (typeof rc === "string" && rc.length > 0) {
          clean.reasoning_content = sanitizeSurrogates(rc);
        } else if (hasToolCalls && padReasoning) {
          clean.reasoning_content = " ";
        }
        if (
          Array.isArray(msg.reasoning_details) &&
          msg.reasoning_details.length > 0 &&
          (hostMatches(baseUrl, "openrouter.ai") || hostMatches(baseUrl, "nousresearch.com"))
        ) {
          clean.reasoning_details = msg.reasoning_details;
        }
      }
    }

    // Gabungkan dua pesan user berurutan jika keduanya teks biasa (seperti `_drop_thinking_only_and_merge_users` Hermes)
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.role === "user" &&
      clean.role === "user" &&
      typeof prev.content === "string" &&
      typeof clean.content === "string"
    ) {
      prev.content = [prev.content, clean.content].filter(Boolean).join("\n\n");
      continue;
    }

    out.push(clean);
  }

  return out;
}

// ============================================================
// PROMPT CACHING BREAKPOINTS ALA HERMES (`agent/prompt_caching.py`)
// ============================================================

function shouldApplyEnvelopePromptCaching(model, baseUrl, messages, tools, disableCache = false) {
  if (disableCache) return false;
  const cfg = (process.env.HERMES_PROMPT_CACHING || "auto").trim().toLowerCase();
  if (cfg === "off" || cfg === "false" || cfg === "0") return false;

  const m = String(model || "").toLowerCase();
  const isClaude = m.includes("claude");
  const isQwen = m.includes("qwen") && (hostMatches(baseUrl, "openrouter.ai") || hostMatches(baseUrl, "aliyuncs.com"));
  if (cfg !== "on" && !isClaude && !isQwen) return false;

  // Jangan pasang cache marker pada one-shot request (tanpa tools & maksimal 1 user turn)
  const hasTools = Array.isArray(tools) && tools.length > 0;
  const nonSystem = messages.filter((x) => x.role !== "system" && x.role !== "developer");
  if (!hasTools && nonSystem.length <= 1) return false;

  return true;
}

function applyEnvelopeCacheMarkers(messages) {
  const cloned = messages.map((m) => ({ ...m }));
  const marker = { type: "ephemeral" };
  let used = 0;

  const markMsg = (idx) => {
    if (used >= 4 || idx < 0 || idx >= cloned.length) return;
    const m = cloned[idx];
    if (!m || m.role === "tool") return; // Hindari marker pada role:tool di proxy LiteLLM/envelope
    if (typeof m.content === "string" && m.content.length > 0) {
      cloned[idx] = { ...m, content: [{ type: "text", text: m.content, cache_control: marker }] };
      used++;
    } else if (Array.isArray(m.content) && m.content.length > 0) {
      const parts = m.content.map((p) => (p && typeof p === "object" ? { ...p } : p));
      const last = parts[parts.length - 1];
      if (last && typeof last === "object") {
        last.cache_control = marker;
        cloned[idx] = { ...m, content: parts };
        used++;
      }
    }
  };

  // Breakpoint 1: system prompt di awal
  if (cloned[0] && (cloned[0].role === "system" || cloned[0].role === "developer")) {
    markMsg(0);
  }

  // Breakpoint 2..4: hingga 3 pesan non-system/non-tool terakhir
  const eligible = [];
  for (let i = cloned.length - 1; i >= 1 && eligible.length < 3; i--) {
    if (cloned[i].role !== "tool" && cloned[i].content) {
      eligible.push(i);
    }
  }
  for (const idx of eligible.reverse()) {
    markMsg(idx);
  }

  return cloned;
}

function computePromptCacheKey(messages, tools, sessionId) {
  const first = messages[0];
  const sysText =
    first && (first.role === "system" || first.role === "developer")
      ? typeof first.content === "string"
        ? first.content
        : JSON.stringify(first.content)
      : "";
  const toolNames = Array.isArray(tools)
    ? tools.map((t) => t?.function?.name || "").filter(Boolean).join(",")
    : "";
  const scope = cacheScopeFromSessionId(sessionId) || "default";
  return crypto
    .createHash("sha256")
    .update(`hermes:v1:${scope}:${sysText.slice(0, 4096)}:${toolNames}`, "utf8")
    .digest("hex")
    .slice(0, 64);
}

// ============================================================
// BUILDER PAYLOAD CHAT COMPLETIONS (HERMES FORMAT)
// ============================================================

function clampReasoningEffort(effort) {
  const clean = String(effort || "").trim().toLowerCase();
  if (!clean || clean === "auto") return null;
  if (clean === "ultra") return "max";
  if (clean === "off" || clean === "false") return "none";
  return OPENAI_COMPAT_WIRE_EFFORTS.includes(clean) ? clean : null;
}

function buildHermesChatPayload(
  params,
  {
    baseUrl = "",
    sessionId = "",
    reasoningEffort = "auto",
    streamOptionsUnsupported = false,
    cacheControlUnsupported = false,
    reasoningUnsupported = false
  } = {}
) {
  const model = params.model;
  const stream = Boolean(params.stream);
  const rawTools = Array.isArray(params.tools) && params.tools.length > 0 ? sanitizeStructureSurrogates(params.tools) : null;

  let messages = sanitizeMessagesForHermesWire(params.messages || [], {
    model,
    baseUrl,
    allowReasoningEcho: !reasoningUnsupported
  });

  if (shouldApplyEnvelopePromptCaching(model, baseUrl, messages, rawTools, cacheControlUnsupported)) {
    messages = applyEnvelopeCacheMarkers(messages);
  }

  const body = {
    model,
    messages
  };

  if (params.temperature !== undefined && params.temperature !== null) {
    body.temperature = params.temperature;
  }
  if (params.top_p !== undefined && params.top_p !== null) {
    body.top_p = params.top_p;
  }
  if (params.response_format !== undefined) {
    body.response_format = params.response_format;
  }
  if (params.stop !== undefined) {
    body.stop = params.stop;
  }

  const maxTok = params.max_completion_tokens ?? params.max_tokens;
  if (maxTok !== undefined && maxTok !== null) {
    if (modelForcesMaxCompletionTokens(model, baseUrl)) {
      body.max_completion_tokens = maxTok;
    } else {
      body.max_tokens = maxTok;
    }
  }

  // Hermes tidak mengirim `tool_choice: "auto"` (default protokol OpenAI saat tools tersedia)
  if (rawTools) {
    body.tools = rawTools;
    if (params.tool_choice && params.tool_choice !== "auto") {
      body.tool_choice = params.tool_choice;
    }
  }

  // Reasoning config ala Hermes (`CustomProfile` & `OpenRouterProfile`)
  if (!reasoningUnsupported) {
    const eff = clampReasoningEffort(params.reasoning_effort || reasoningEffort);
    if (eff) {
      if (hostMatches(baseUrl, "openrouter.ai") || hostMatches(baseUrl, "nousresearch.com")) {
        const modelLower = String(model || "").toLowerCase();
        if (modelLower.includes("claude") && eff !== "none") {
          body.verbosity = eff;
        } else {
          body.reasoning = { enabled: eff !== "none", effort: eff };
        }
      } else if (hostMatches(baseUrl, "groq.com")) {
        body.reasoning_effort = eff === "none" ? "none" : "default";
      } else {
        body.reasoning_effort = eff;
      }
    }
  }

  // Sticky routing & portal tags ala Hermes (`openrouter/__init__.py` & `portal_tags.py`)
  const scopeKey = cacheScopeFromSessionId(sessionId || params._sessionId);
  if (scopeKey && hostMatches(baseUrl, "openrouter.ai")) {
    body.session_id = scopeKey;
  }
  if (hostMatches(baseUrl, "nousresearch.com")) {
    const tags = ["product=hermes-agent", `client=hermes-client-v${HERMES_VERSION}`];
    if (scopeKey) tags.push(`conversation=${scopeKey}`);
    body.tags = tags;
  }
  if (hostMatches(baseUrl, "api.openai.com")) {
    body.prompt_cache_key = computePromptCacheKey(messages, rawTools, scopeKey);
  }

  // Merge `extra_body` langsung ke top-level JSON wire body (persis seperti Python OpenAI SDK di Hermes)
  if (params.extra_body && typeof params.extra_body === "object" && !Array.isArray(params.extra_body)) {
    Object.assign(body, sanitizeStructureSurrogates(params.extra_body));
  }

  body.stream = stream;
  if (stream && !streamOptionsUnsupported && !isNativeGeminiBaseUrl(baseUrl)) {
    body.stream_options = { include_usage: true };
  }

  return body;
}

// ============================================================
// ADAPTER ANTHROPIC MESSAGES (`api_mode = "anthropic_messages"`)
// ============================================================

function resolveAnthropicMaxTokens(model, requested) {
  if (Number.isFinite(Number(requested)) && Number(requested) > 0) return Math.floor(Number(requested));
  const m = String(model || "").toLowerCase().replace(/\./g, "-");
  if (m.includes("claude-3-5") || m.includes("claude-3-haiku") || m.includes("claude-3-sonnet")) return 8192;
  if (m.includes("qwen3")) return 32768;
  return 32000;
}

function normalizeAnthropicModelId(model, baseUrl) {
  let clean = String(model || "").trim();
  if (clean.toLowerCase().startsWith("anthropic/")) {
    clean = clean.slice("anthropic/".length);
  }
  if (hostMatches(baseUrl, "api.anthropic.com") && clean.toLowerCase().startsWith("claude-")) {
    clean = clean.replace(/\./g, "-");
  }
  return clean;
}

function parseDataUrlImage(url) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(String(url || ""));
  if (!m) return null;
  return { media_type: m[1], data: m[2].replace(/\s+/g, "") };
}

function sanitizeAnthropicToolId(id) {
  return String(id || "tool_0").replace(/[^A-Za-z0-9_-]/g, "_") || "tool_0";
}

function buildHermesAnthropicPayload(params, { baseUrl = "", cacheControlUnsupported = false } = {}) {
  const cleanMessages = sanitizeMessagesForHermesWire(params.messages || [], {
    model: params.model,
    baseUrl,
    allowReasoningEcho: true
  });

  const systemBlocks = [];
  const anthropicMessages = [];

  for (const m of cleanMessages) {
    if (m.role === "system" || m.role === "developer") {
      const sysText = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      if (sysText.trim()) {
        const blk = { type: "text", text: sysText };
        if (!cacheControlUnsupported) blk.cache_control = { type: "ephemeral" };
        systemBlocks.push(blk);
      }
      continue;
    }

    if (m.role === "tool") {
      const toolResultBlock = {
        type: "tool_result",
        tool_use_id: sanitizeAnthropicToolId(m.tool_call_id),
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")
      };
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        prev.content.push(toolResultBlock);
      } else {
        anthropicMessages.push({ role: "user", content: [toolResultBlock] });
      }
      continue;
    }

    if (m.role === "assistant") {
      const blocks = [];
      if (typeof m.content === "string" && m.content.trim()) {
        blocks.push({ type: "text", text: m.content });
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          let inputObj = {};
          try {
            inputObj = JSON.parse(tc.function?.arguments || "{}");
          } catch {
            inputObj = {};
          }
          blocks.push({
            type: "tool_use",
            id: sanitizeAnthropicToolId(tc.id),
            name: coerceToolName(tc.function?.name || "tool"),
            input: inputObj && typeof inputObj === "object" ? inputObj : {}
          });
        }
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "(empty)" });
      anthropicMessages.push({ role: "assistant", content: blocks });
      continue;
    }

    // role === "user"
    const userBlocks = [];
    if (typeof m.content === "string") {
      if (m.content.trim()) userBlocks.push({ type: "text", text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === "text" && part.text && String(part.text).trim()) {
          userBlocks.push({ type: "text", text: String(part.text) });
        } else if (part?.type === "image_url" && part.image_url?.url) {
          const parsedImg = parseDataUrlImage(part.image_url.url);
          if (parsedImg) {
            userBlocks.push({
              type: "image",
              source: { type: "base64", media_type: parsedImg.media_type, data: parsedImg.data }
            });
          } else {
            userBlocks.push({
              type: "image",
              source: { type: "url", url: part.image_url.url }
            });
          }
        }
      }
    }
    if (userBlocks.length === 0) userBlocks.push({ type: "text", text: "(empty)" });

    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev && prev.role === "user" && Array.isArray(prev.content)) {
      prev.content.push(...userBlocks);
    } else {
      anthropicMessages.push({ role: "user", content: userBlocks });
    }
  }

  // Pasang cache_control di blok terakhir dari 2 pesan terakhir (Hermes native Anthropic cache layout)
  if (!cacheControlUnsupported && anthropicMessages.length > 0) {
    const startIdx = Math.max(0, anthropicMessages.length - 2);
    for (let i = startIdx; i < anthropicMessages.length; i++) {
      const blocks = anthropicMessages[i].content;
      if (Array.isArray(blocks) && blocks.length > 0) {
        blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
      }
    }
  }

  const payload = {
    model: normalizeAnthropicModelId(params.model, baseUrl),
    max_tokens: resolveAnthropicMaxTokens(params.model, params.max_tokens ?? params.max_completion_tokens),
    messages: anthropicMessages,
    stream: Boolean(params.stream)
  };

  if (systemBlocks.length > 0) {
    payload.system = systemBlocks;
  }

  if (Array.isArray(params.tools) && params.tools.length > 0) {
    payload.tools = params.tools.map((t, idx, arr) => {
      const fn = t.function || {};
      const toolDef = {
        name: coerceToolName(fn.name || "tool"),
        description: sanitizeSurrogates(fn.description || ""),
        input_schema: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} }
      };
      if (!cacheControlUnsupported && idx === arr.length - 1) {
        toolDef.cache_control = { type: "ephemeral" };
      }
      return toolDef;
    });
  }

  return payload;
}

/**
 * Usage Anthropic -> format OpenAI. `input_tokens` Anthropic TIDAK termasuk token cache
 * (cache_read_input_tokens / cache_creation_input_tokens), sedangkan prompt_tokens OpenAI mencakup semuanya.
 * Tanpa penjumlahan ini ukuran konteks sebenarnya terbaca jauh lebih kecil saat prompt caching aktif.
 */
function anthropicUsageToOpenAI(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.input_tokens) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const prompt = input + cacheRead + cacheWrite;
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    ...(cacheRead ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {})
  };
}

function convertAnthropicJsonToOpenAI(data, fallbackModel) {
  let content = "";
  let reasoningContent = "";
  const toolCalls = [];

  for (const blk of data?.content || []) {
    if (blk.type === "text" && blk.text) content += blk.text;
    if (blk.type === "thinking" && blk.thinking) reasoningContent += blk.thinking;
    if (blk.type === "tool_use") {
      toolCalls.push({
        id: blk.id || `call_${toolCalls.length}`,
        type: "function",
        function: {
          name: blk.name || "tool",
          arguments: JSON.stringify(blk.input || {})
        }
      });
    }
  }

  const stopMap = { end_turn: "stop", tool_use: "tool_calls", max_tokens: "length", stop_sequence: "stop" };
  const finishReason = stopMap[data?.stop_reason] || (toolCalls.length > 0 ? "tool_calls" : "stop");
  const usage = anthropicUsageToOpenAI(data?.usage) || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  return {
    id: data?.id || `chatcmpl_${Date.now()}`,
    object: "chat.completion",
    model: data?.model || fallbackModel,
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
        message: {
          role: "assistant",
          content: content || null,
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        }
      }
    ],
    usage
  };
}

// ============================================================
// ADAPTER CODEX / OPENAI RESPONSES (`api_mode = "codex_responses"`)
// ============================================================

function clampResponsesCallId(callId) {
  const clean = String(callId || "call_0").trim() || "call_0";
  if (clean.length <= 64) return clean;
  return `call_${crypto.createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 32)}`;
}

function clampCodexEffortForModel(model, rawEffort) {
  const bare = String(model || "").trim().toLowerCase().split("/").pop() || "";
  let supported = CODEX_LEGACY_EFFORTS;
  if (bare.startsWith("gpt-6.1-sol") || bare.startsWith("gpt-6-astra") || bare.startsWith("gpt-6.2")) {
    supported = CODEX_ASTRA_EFFORTS;
  } else if (bare.startsWith("gpt-5.6") || bare.startsWith("gpt-6")) {
    supported = CODEX_GPT56_EFFORTS;
  }

  let requested = String(rawEffort || "").trim().toLowerCase();
  if (!requested || requested === "auto") requested = "medium";
  if (requested === "off" || requested === "false") requested = "none";
  if (supported.includes(requested)) return requested;

  const reqIdx = EFFORT_LADDER.indexOf(requested);
  if (reqIdx === -1) return supported.includes("medium") ? "medium" : supported[0];

  // Clamp ke level terdekat yang lebih ringan; jika tidak ada (mis. none/minimal pada gpt-6.1-sol), ambil level terendah yang didukung
  for (let i = reqIdx - 1; i >= 0; i--) {
    if (supported.includes(EFFORT_LADDER[i])) return EFFORT_LADDER[i];
  }
  return supported[0];
}

function computeCodexContentCacheKey(instructions, tools, scopeKey) {
  if (!instructions && (!Array.isArray(tools) || tools.length === 0)) return scopeKey || null;
  let toolsPart = "";
  if (Array.isArray(tools) && tools.length > 0) {
    const sorted = [...tools]
      .filter((t) => t && typeof t === "object")
      .sort((a, b) => String(a.name || a.type || "").localeCompare(String(b.name || b.type || "")));
    toolsPart = JSON.stringify(sorted);
  }
  const digest = crypto
    .createHash("sha256")
    .update(`${scopeKey || ""}\x00${instructions || ""}\x00${toolsPart}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `pck_${digest}`;
}

function usesDeveloperInstructionsOnResponses(model, baseUrl = "") {
  if (hostMatches(baseUrl, "x.ai")) return false;
  return /(?:^|[/:.])gpt-(?:6\.(?:[2-9]|[1-9]\d+)|[7-9]|[1-9]\d+)(?:[-.]|$)/i.test(String(model || "").trim());
}

function buildHermesCodexPayload(
  params,
  {
    baseUrl = "",
    sessionId = "",
    reasoningEffort = "auto",
    reasoningUnsupported = false,
    includeEncryptedUnsupported = false
  } = {}
) {
  const cleanMessages = sanitizeMessagesForHermesWire(params.messages || [], {
    model: params.model,
    baseUrl,
    allowReasoningEcho: false
  });

  let instructions = "";
  const input = [];
  const seenCallIds = new Map();
  const callIdQueues = new Map();

  const allocCallId = (rawId) => {
    const base = clampResponsesCallId(rawId);
    const n = seenCallIds.get(base) || 0;
    seenCallIds.set(base, n + 1);
    const wire = n === 0 ? base : clampResponsesCallId(`${base}_dup${n}`);
    if (!callIdQueues.has(base)) callIdQueues.set(base, []);
    callIdQueues.get(base).push(wire);
    return wire;
  };

  const popOutputCallId = (rawId) => {
    const base = clampResponsesCallId(rawId);
    const q = callIdQueues.get(base);
    return q && q.length > 0 ? q.shift() : base;
  };

  for (const m of cleanMessages) {
    if (m.role === "system" || m.role === "developer") {
      instructions = [instructions, typeof m.content === "string" ? m.content : JSON.stringify(m.content)]
        .filter(Boolean)
        .join("\n\n");
      continue;
    }

    if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: popOutputCallId(m.tool_call_id || "call_0"),
        output: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")
      });
      continue;
    }

    if (m.role === "assistant") {
      if (typeof m.content === "string" && m.content.trim()) {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: m.content }]
        });
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          input.push({
            type: "function_call",
            call_id: allocCallId(tc.id || "call_0"),
            name: coerceToolName(tc.function?.name || "tool"),
            arguments: canonicalizeJsonArgs(tc.function?.arguments)
          });
        }
      }
      continue;
    }

    // role === "user"
    if (typeof m.content === "string") {
      input.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: m.content }]
      });
    } else if (Array.isArray(m.content)) {
      const parts = [];
      for (const p of m.content) {
        if (p?.type === "text" && p.text) {
          parts.push({ type: "input_text", text: String(p.text) });
        } else if (p?.type === "image_url" && p.image_url?.url) {
          parts.push({ type: "input_image", image_url: p.image_url.url });
        }
      }
      input.push({ type: "message", role: "user", content: parts });
    }
  }

  const finalInstructions = instructions.trim() || "You are Hermes, a helpful AI assistant.";
  const isCodexBackend = isOfficialCodexBaseUrl(baseUrl);
  const useDevMessage = usesDeveloperInstructionsOnResponses(params.model, baseUrl);
  const finalInput = useDevMessage
    ? [{ type: "message", role: "developer", content: [{ type: "input_text", text: finalInstructions }] }, ...input]
    : input;

  const payload = {
    model: params.model,
    ...(useDevMessage ? {} : { instructions: finalInstructions }),
    input: finalInput,
    store: false,
    stream: isCodexBackend ? true : Boolean(params.stream)
  };

  let responseTools = null;
  if (Array.isArray(params.tools) && params.tools.length > 0) {
    responseTools = params.tools.map((t) => {
      const fn = t.function || {};
      return {
        type: "function",
        name: coerceToolName(fn.name || "tool"),
        description: sanitizeSurrogates(fn.description || ""),
        strict: typeof fn.strict === "boolean" ? fn.strict : false,
        parameters: fn.parameters || { type: "object", properties: {} }
      };
    });
    payload.tools = responseTools;
    payload.tool_choice = params.tool_choice || "auto";
    payload.parallel_tool_calls = params.parallel_tool_calls ?? true;
  }

  const maxOut = params.max_output_tokens ?? params.max_completion_tokens ?? params.max_tokens;
  if (!isCodexBackend && Number.isFinite(Number(maxOut)) && Number(maxOut) > 0) {
    payload.max_output_tokens = Math.floor(Number(maxOut));
  }

  if (!reasoningUnsupported) {
    const requestedEff = params.reasoning_effort ?? reasoningEffort;
    const resolvedEff = clampCodexEffortForModel(params.model, requestedEff);
    if (resolvedEff === "none") {
      payload.reasoning = { effort: "none" };
    } else if (resolvedEff) {
      payload.reasoning = { effort: resolvedEff, summary: "auto" };
      if (!includeEncryptedUnsupported && !hostMatches(baseUrl, "x.ai")) {
        payload.include = ["reasoning.encrypted_content"];
      }
    }
  }

  const scopeKey = cacheScopeFromSessionId(sessionId || params._sessionId);
  const pck = computeCodexContentCacheKey(finalInstructions, responseTools, scopeKey);
  if (!isCodexBackend && pck) {
    payload.prompt_cache_key = pck;
  }

  return payload;
}

function isSyntheticResponsesItemId(id) {
  return typeof id === "string" && (id.startsWith("msg_ft_") || id.startsWith("msg_synthetic_"));
}

function convertCodexJsonToOpenAI(data, fallbackModel) {
  // Beberapa proxy `/v1/responses` (mis. xingchiapi pada stream:false tanpa tool call) langsung mengembalikan objek `chat.completion`
  if (Array.isArray(data?.choices) && data.choices.length > 0 && !Array.isArray(data?.output)) {
    return {
      id: data.id || `resp_${Date.now()}`,
      object: "chat.completion",
      model: data.model || fallbackModel,
      choices: data.choices,
      ...(data.usage ? { usage: data.usage } : {})
    };
  }

  const contentParts = [];
  const reasoningParts = [];
  const toolCalls = [];

  for (const item of data?.output || []) {
    if (item.type === "message") {
      const phase = String(item.phase || "").trim().toLowerCase();
      const isCommentary = phase === "commentary" || phase === "analysis";
      let msgText = "";
      for (const part of item.content || []) {
        if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
          msgText += part.text;
        } else if (part.type === "refusal" && typeof part.refusal === "string") {
          msgText += part.refusal;
        }
      }
      if (isSyntheticResponsesItemId(item.id) && msgText === " ") continue;
      if (msgText.trim()) {
        if (isCommentary) reasoningParts.push(msgText.trim());
        else contentParts.push(msgText);
      }
    } else if (item.type === "reasoning") {
      for (const s of item.summary || []) {
        if (s?.text) reasoningParts.push(s.text);
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: item.call_id || item.id || `call_${toolCalls.length}`,
        type: "function",
        function: {
          name: item.name || "tool",
          arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {})
        }
      });
    }
  }

  let content = contentParts.join("\n").trim();
  if (!content && typeof data?.output_text === "string" && data.output_text.trim()) {
    content = data.output_text.trim();
  }
  const reasoningContent = reasoningParts.join("\n\n").trim();
  const inTok = data?.usage?.input_tokens ?? data?.usage?.prompt_tokens ?? 0;
  const outTok = data?.usage?.output_tokens ?? data?.usage?.completion_tokens ?? 0;

  return {
    id: data?.id || `resp_${Date.now()}`,
    object: "chat.completion",
    model: data?.model || fallbackModel,
    choices: [
      {
        index: 0,
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        message: {
          role: "assistant",
          content: content || null,
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        }
      }
    ],
    usage: {
      prompt_tokens: inTok,
      completion_tokens: outTok,
      total_tokens: inTok + outTok
    }
  };
}

// ============================================================
// ERROR & VALIDASI SHIM ROUTER ALA HERMES
// ============================================================

class HermesApiError extends Error {
  constructor(message, { status = 0, body = null, headers = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = "HermesApiError";
    this.status = status;
    this.statusCode = status;
    this.body = body;
    this.headers = headers;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== "function") return null;
  const retryMs = headers.get("retry-after-ms");
  if (retryMs && Number.isFinite(Number(retryMs)) && Number(retryMs) > 0) {
    return Math.min(Number(retryMs), 60_000);
  }
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(Math.ceil(secs * 1000), 60_000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(diff, 60_000);
  }
  return null;
}

/**
 * Deteksi kegagalan router yang dibungkus sebagai HTTP 200 (`transports/chat_completions.py::is_router_timeout_shim`).
 */
function isRouterTimeoutShim(res) {
  const choices = res?.choices;
  if (!Array.isArray(choices) || choices.length !== 1) return false;
  const msg = choices[0]?.message;
  if (typeof msg?.content !== "string" || msg.content.trim() !== ROUTER_TIMEOUT_SHIM) return false;
  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) return false;
  const compTok = Number(res?.usage?.completion_tokens ?? res?.usage?.output_tokens ?? 0);
  return !(Number.isFinite(compTok) && compTok > 0);
}

function rejectsStreamOptions(err) {
  const status = Number(err?.status || 0);
  if (status !== 400 && status !== 422) return false;
  const text = String(err?.message || "").toLowerCase();
  return text.includes("stream_options") || text.includes("include_usage");
}

function rejectsCacheControl(err) {
  const status = Number(err?.status || 0);
  if (status !== 400 && status !== 422) return false;
  return String(err?.message || "").toLowerCase().includes("cache_control");
}

function rejectsReasoningParam(err) {
  const status = Number(err?.status || 0);
  if (status !== 400 && status !== 422) return false;
  const text = String(err?.message || "").toLowerCase();
  return (
    text.includes("reasoning_effort") ||
    text.includes("reasoning_content") ||
    text.includes("extra_body.reasoning") ||
    text.includes("unknown field `reasoning`") ||
    (text.includes("extra inputs are not permitted") && text.includes("reasoning")) ||
    (text.includes("unsupported_parameter") && text.includes("reasoning"))
  );
}

function rejectsIncludeEncryptedParam(err) {
  const status = Number(err?.status || 0);
  if (status !== 400 && status !== 422) return false;
  const text = String(err?.message || "").toLowerCase();
  return text.includes("encrypted_content") || text.includes("unknown field `include`");
}

function requiresCodexResponsesEndpoint(err) {
  const status = Number(err?.status || 0);
  if (status !== 400 && status !== 404 && status !== 405) return false;
  const code = String(err?.body?.error?.code || err?.body?.code || "").toLowerCase();
  const text = `${code} ${String(err?.message || "").toLowerCase()}`;
  return (
    code === "chat_completions_disabled" ||
    text.includes("/v1/responses") ||
    text.includes("responses api") ||
    text.includes("only supported in v1/responses")
  );
}

// ============================================================
// PARSER SSE STREAMING LINTAS WIRE MODE
// ============================================================

async function* iterateSseEvents(responseBody, signal) {
  const reader = responseBody.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let eventName = "";
  let dataLines = [];

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
        buffer = buffer.slice(nlIdx + 1);

        if (line === "") {
          if (dataLines.length > 0) {
            yield { event: eventName, data: dataLines.join("\n") };
            eventName = "";
            dataLines = [];
          }
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }

    const tail = buffer + decoder.decode();
    if (tail.trim()) {
      const trimmedTail = tail.trim();
      if (dataLines.length === 0 && trimmedTail.startsWith("{") && trimmedTail.endsWith("}")) {
        yield { event: "json_fallback", data: trimmedTail };
        return;
      }
      for (const rawLine of tail.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) eventName = rawLine.slice(6).trim();
        else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      yield { event: eventName, data: dataLines.join("\n") };
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (_) {}
  }
}

async function* streamOpenAIChatSse(responseBody, signal) {
  for await (const evt of iterateSseEvents(responseBody, signal)) {
    if (!evt.data || evt.data === "[DONE]") break;
    let parsed;
    try {
      parsed = JSON.parse(evt.data);
    } catch {
      continue;
    }
    // Deteksi in-stream provider error seperti di Hermes (`chat_completion_helpers.py` L2861)
    if (parsed?.error || parsed?.error_message || parsed?.error_type) {
      const msg = parsed?.error?.message || parsed?.error_message || JSON.stringify(parsed.error || parsed);
      throw new HermesApiError(msg, { status: Number(parsed?.error?.code) || 502, body: parsed });
    }
    yield parsed;
  }
}

/** message_delta kadang mengirim input_tokens: 0; jangan sampai menimpa angka dari message_start. */
function dropZeroUsage(usage) {
  const out = {};
  for (const [k, v] of Object.entries(usage || {})) {
    if (v !== 0 && v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

async function* streamAnthropicToOpenAISse(responseBody, signal, fallbackModel) {
  let toolIdxCounter = -1;
  const blockToToolIndex = new Map();
  let modelName = fallbackModel;
  // Token input (termasuk cache) hanya dikirim di message_start; message_delta membawa output_tokens kumulatif.
  let startUsage = {};

  for await (const evt of iterateSseEvents(responseBody, signal)) {
    if (!evt.data || evt.data === "[DONE]") break;
    let payload;
    try {
      payload = JSON.parse(evt.data);
    } catch {
      continue;
    }

    const type = payload.type || evt.event;
    if (type === "error") {
      throw new HermesApiError(payload?.error?.message || "Anthropic stream error", { status: 502, body: payload });
    }
    if (type === "message_start") {
      if (payload.message?.model) modelName = payload.message.model;
      if (payload.message?.usage) startUsage = payload.message.usage;
    } else if (type === "content_block_start") {
      const blk = payload.content_block;
      if (blk?.type === "tool_use") {
        toolIdxCounter++;
        blockToToolIndex.set(payload.index, toolIdxCounter);
        yield {
          object: "chat.completion.chunk",
          model: modelName,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: toolIdxCounter,
                    id: blk.id || `call_${toolIdxCounter}`,
                    type: "function",
                    function: { name: blk.name || "", arguments: "" }
                  }
                ]
              },
              finish_reason: null
            }
          ]
        };
      }
    } else if (type === "content_block_delta") {
      const d = payload.delta;
      if (d?.type === "text_delta" && d.text) {
        yield {
          object: "chat.completion.chunk",
          model: modelName,
          choices: [{ index: 0, delta: { content: d.text }, finish_reason: null }]
        };
      } else if (d?.type === "thinking_delta" && d.thinking) {
        yield {
          object: "chat.completion.chunk",
          model: modelName,
          choices: [{ index: 0, delta: { reasoning_content: d.thinking }, finish_reason: null }]
        };
      } else if (d?.type === "input_json_delta" && d.partial_json !== undefined) {
        const tcIdx = blockToToolIndex.get(payload.index) ?? Math.max(0, toolIdxCounter);
        yield {
          object: "chat.completion.chunk",
          model: modelName,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: tcIdx, function: { arguments: d.partial_json } }]
              },
              finish_reason: null
            }
          ]
        };
      }
    } else if (type === "message_delta") {
      const stopReason = payload.delta?.stop_reason;
      const finishReason = stopReason === "tool_use" ? "tool_calls" : stopReason ? "stop" : null;
      yield {
        object: "chat.completion.chunk",
        model: modelName,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        ...(payload.usage ? { usage: anthropicUsageToOpenAI({ ...startUsage, ...dropZeroUsage(payload.usage) }) } : {})
      };
    } else if (type === "message_stop") {
      break;
    }
  }
}

async function* streamCodexToOpenAISse(responseBody, signal, fallbackModel) {
  let toolIdxCounter = -1;
  const itemToToolState = new Map(); // itemId or `idx:<output_index>` -> { index, id, name, streamedArgs }
  const commentaryItemIds = new Set();
  let sawAnyTextDelta = false;

  const findToolState = (itemId, outputIndex) => {
    if (itemId && itemToToolState.has(itemId)) return itemToToolState.get(itemId);
    if (outputIndex !== undefined && outputIndex !== null && itemToToolState.has(`idx:${outputIndex}`)) {
      return itemToToolState.get(`idx:${outputIndex}`);
    }
    return null;
  };

  for await (const evt of iterateSseEvents(responseBody, signal)) {
    if (!evt.data || evt.data === "[DONE]") break;
    let payload;
    try {
      payload = JSON.parse(evt.data);
    } catch {
      continue;
    }
    if (payload?.synthetic === true) continue;
    const type = payload.type || evt.event;

    // Fallback jika proxy mengirim objek JSON `response` atau `chat.completion` utuh di dalam stream
    if (evt.event === "json_fallback" || payload?.object === "response" || Array.isArray(payload?.choices)) {
      const norm = convertCodexJsonToOpenAI(payload, fallbackModel);
      yield* wrapJsonCompletionAsStream(norm);
      break;
    }

    if (type === "error" || type === "response.failed") {
      const errMsg = payload?.error?.message || payload?.response?.error?.message || "Responses stream error";
      throw new HermesApiError(errMsg, { status: 502, body: payload });
    }

    if (type === "response.output_item.added" && payload.item?.type === "message") {
      const phase = String(payload.item.phase || "").trim().toLowerCase();
      if ((phase === "commentary" || phase === "analysis") && payload.item.id) {
        commentaryItemIds.add(payload.item.id);
      }
      continue;
    }

    if (type === "response.output_text.delta" && payload.delta) {
      if (isSyntheticResponsesItemId(payload.item_id) && payload.delta === " ") continue;
      const isCommentary = payload.item_id && commentaryItemIds.has(payload.item_id);
      if (isCommentary) {
        yield {
          object: "chat.completion.chunk",
          model: fallbackModel,
          choices: [{ index: 0, delta: { reasoning_content: payload.delta }, finish_reason: null }]
        };
      } else {
        sawAnyTextDelta = true;
        yield {
          object: "chat.completion.chunk",
          model: fallbackModel,
          choices: [{ index: 0, delta: { content: payload.delta }, finish_reason: null }]
        };
      }
    } else if (
      (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") &&
      payload.delta
    ) {
      yield {
        object: "chat.completion.chunk",
        model: fallbackModel,
        choices: [{ index: 0, delta: { reasoning_content: payload.delta }, finish_reason: null }]
      };
    } else if (type === "response.output_item.added" && payload.item?.type === "function_call") {
      toolIdxCounter++;
      const initialArgs = typeof payload.item.arguments === "string" ? payload.item.arguments : "";
      const state = {
        index: toolIdxCounter,
        id: payload.item.call_id || payload.item.id || `call_${toolIdxCounter}`,
        name: payload.item.name || "",
        streamedArgs: initialArgs.length > 0
      };
      if (payload.item.id) itemToToolState.set(payload.item.id, state);
      if (payload.output_index !== undefined && payload.output_index !== null) {
        itemToToolState.set(`idx:${payload.output_index}`, state);
      }
      yield {
        object: "chat.completion.chunk",
        model: fallbackModel,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: toolIdxCounter,
                  id: state.id,
                  type: "function",
                  function: { name: state.name, arguments: initialArgs }
                }
              ]
            },
            finish_reason: null
          }
        ]
      };
    } else if (type === "response.function_call_arguments.delta" && payload.delta) {
      const state = findToolState(payload.item_id, payload.output_index);
      const tcIdx = state ? state.index : Math.max(0, toolIdxCounter);
      if (state) state.streamedArgs = true;
      yield {
        object: "chat.completion.chunk",
        model: fallbackModel,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: tcIdx, function: { arguments: payload.delta } }] },
            finish_reason: null
          }
        ]
      };
    } else if (type === "response.output_item.done" && payload.item?.type === "function_call") {
      const item = payload.item;
      let state = findToolState(item.id, payload.output_index);
      const finalArgs =
        typeof item.arguments === "string"
          ? item.arguments
          : item.arguments
            ? JSON.stringify(item.arguments)
            : "";
      if (!state) {
        toolIdxCounter++;
        state = {
          index: toolIdxCounter,
          id: item.call_id || item.id || `call_${toolIdxCounter}`,
          name: item.name || "",
          streamedArgs: true
        };
        if (item.id) itemToToolState.set(item.id, state);
        if (payload.output_index !== undefined && payload.output_index !== null) {
          itemToToolState.set(`idx:${payload.output_index}`, state);
        }
        yield {
          object: "chat.completion.chunk",
          model: fallbackModel,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: state.index,
                    id: state.id,
                    type: "function",
                    function: { name: state.name, arguments: finalArgs }
                  }
                ]
              },
              finish_reason: null
            }
          ]
        };
      } else {
        const deltaTc = { index: state.index, function: {} };
        let needEmit = false;
        if (item.call_id && item.call_id !== state.id) {
          state.id = item.call_id;
          deltaTc.id = item.call_id;
          needEmit = true;
        }
        if (!state.name && item.name) {
          state.name = item.name;
          deltaTc.function.name = item.name;
          needEmit = true;
        }
        if (!state.streamedArgs && finalArgs) {
          state.streamedArgs = true;
          deltaTc.function.arguments = finalArgs;
          needEmit = true;
        }
        if (needEmit) {
          yield {
            object: "chat.completion.chunk",
            model: fallbackModel,
            choices: [{ index: 0, delta: { tool_calls: [deltaTc] }, finish_reason: null }]
          };
        }
      }
    } else if (type === "response.completed") {
      // Fallback jika proxy hanya mengirim output utuh di event `response.completed` tanpa delta sebelumnya
      if (!sawAnyTextDelta && toolIdxCounter < 0 && Array.isArray(payload.response?.output)) {
        const synth = convertCodexJsonToOpenAI(payload.response, fallbackModel);
        const msg = synth.choices?.[0]?.message;
        if (msg?.reasoning_content) {
          yield {
            object: "chat.completion.chunk",
            model: synth.model,
            choices: [{ index: 0, delta: { reasoning_content: msg.reasoning_content }, finish_reason: null }]
          };
        }
        if (msg?.content) {
          yield {
            object: "chat.completion.chunk",
            model: synth.model,
            choices: [{ index: 0, delta: { content: msg.content }, finish_reason: null }]
          };
        }
        if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
          for (const tc of msg.tool_calls) {
            toolIdxCounter++;
            yield {
              object: "chat.completion.chunk",
              model: synth.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: toolIdxCounter,
                        id: tc.id,
                        type: "function",
                        function: { name: tc.function.name, arguments: tc.function.arguments }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            };
          }
        }
      }

      const usage = payload.response?.usage;
      yield {
        object: "chat.completion.chunk",
        model: payload.response?.model || fallbackModel,
        choices: [{ index: 0, delta: {}, finish_reason: toolIdxCounter >= 0 ? "tool_calls" : "stop" }],
        ...(usage
          ? {
              usage: {
                prompt_tokens: usage.input_tokens || 0,
                completion_tokens: usage.output_tokens || 0,
                total_tokens: (usage.input_tokens || 0) + (usage.output_tokens || 0)
              }
            }
          : {})
      };
      break;
    }
  }
}

async function* wrapJsonCompletionAsStream(completionObj) {
  const msg = completionObj?.choices?.[0]?.message || {};
  const finishReason = completionObj?.choices?.[0]?.finish_reason || "stop";
  const model = completionObj?.model || "";
  if (msg.reasoning_content) {
    yield {
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: { reasoning_content: msg.reasoning_content }, finish_reason: null }]
    };
  }
  if (msg.content) {
    yield {
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: { content: msg.content }, finish_reason: null }]
    };
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    for (let i = 0; i < msg.tool_calls.length; i++) {
      const tc = msg.tool_calls[i];
      yield {
        object: "chat.completion.chunk",
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: i, id: tc.id, type: "function", function: tc.function }]
            },
            finish_reason: null
          }
        ]
      };
    }
  }
  yield {
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    ...(completionObj?.usage ? { usage: completionObj.usage } : {})
  };
}

async function collectCodexStreamAsJson(streamIter, fallbackModel) {
  let content = "";
  let reasoning = "";
  const tcAcc = {};
  let usage = null;

  for await (const chunk of streamIter) {
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const d = choice.delta || {};
    if (d.content) content += d.content;
    if (d.reasoning_content) reasoning += d.reasoning_content;
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const idx = tc.index ?? 0;
        if (!tcAcc[idx]) tcAcc[idx] = { id: tc.id || `call_${idx}`, type: "function", function: { name: "", arguments: "" } };
        if (tc.id) tcAcc[idx].id = tc.id;
        if (tc.function?.name) tcAcc[idx].function.name += tc.function.name;
        if (tc.function?.arguments) tcAcc[idx].function.arguments += tc.function.arguments;
      }
    }
  }

  const toolCalls = Object.values(tcAcc);
  return {
    id: `resp_${Date.now()}`,
    object: "chat.completion",
    model: fallbackModel,
    choices: [
      {
        index: 0,
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        message: {
          role: "assistant",
          content: content || null,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        }
      }
    ],
    ...(usage ? { usage } : {})
  };
}

// ============================================================
// ENDPOINT URL BUILDER PER MODE
// ============================================================

function resolveEndpointUrl(baseUrl, apiMode, resource = "chat") {
  const clean = normalizeBaseUrl(baseUrl) || "https://api.openai.com/v1";
  if (resource === "embeddings") {
    return `${clean}/embeddings`;
  }
  if (apiMode === "anthropic_messages") {
    if (clean.endsWith("/v1")) return `${clean}/messages`;
    if (hostMatches(clean, "api.anthropic.com") || clean.toLowerCase().endsWith("/anthropic")) {
      return `${clean}/v1/messages`;
    }
    return `${clean}/messages`;
  }
  if (apiMode === "codex_responses") {
    return `${clean}/responses`;
  }
  return `${clean}/chat/completions`;
}

// ============================================================
// KELAS HERMES CLIENT (DROP-IN PENGGANTI OPENAI SDK)
// ============================================================

class HermesClient {
  constructor({
    apiKey = "",
    baseURL = "",
    baseUrl = "",
    apiMode = "auto",
    reasoningEffort = "auto",
    provider = "",
    defaultHeaders = null,
    timeout = 180_000,
    fetchImpl = null
  } = {}) {
    this.apiKey = String(apiKey || "");
    this.baseURL = normalizeBaseUrl(baseURL || baseUrl);
    this.apiMode = apiMode || "auto";
    this.reasoningEffort = reasoningEffort || "auto";
    this.provider = provider || "";
    this.defaultHeaders = defaultHeaders || null;
    this.timeout = timeout;
    this._fetch = fetchImpl || global.fetch;
    this._closed = false;

    this.chat = {
      completions: {
        create: (params, reqOpts = {}) => this._createChatCompletion(params, reqOpts)
      }
    };

    this.embeddings = {
      create: (params, reqOpts = {}) => this._createEmbeddings(params, reqOpts)
    };
  }

  is_closed() {
    return this._closed;
  }

  close() {
    this._closed = true;
  }

  withOptions(overrides = {}) {
    return new HermesClient({
      apiKey: overrides.apiKey ?? this.apiKey,
      baseURL: overrides.baseURL ?? overrides.baseUrl ?? this.baseURL,
      apiMode: overrides.apiMode ?? this.apiMode,
      reasoningEffort: overrides.reasoningEffort ?? this.reasoningEffort,
      provider: overrides.provider ?? this.provider,
      defaultHeaders: { ...(this.defaultHeaders || {}), ...(overrides.defaultHeaders || {}) },
      timeout: overrides.timeout ?? this.timeout,
      fetchImpl: overrides.fetchImpl ?? this._fetch
    });
  }

  async _sendHttp(url, { headers, body, signal, timeoutMs }) {
    if (typeof this._fetch !== "function") {
      throw new Error("Node.js global fetch tidak tersedia (membutuhkan Node >= 18).");
    }

    const controller = new AbortController();
    let timer = null;
    const onAbort = () => controller.abort(signal?.reason);

    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    try {
      const res = await this._fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });

      if (!res.ok) {
        let errText = "";
        let errJson = null;
        try {
          errText = await res.text();
          errJson = JSON.parse(errText);
        } catch (_) {}

        const detail =
          errJson?.error?.message ||
          errJson?.message ||
          errJson?.detail ||
          errText.slice(0, 500) ||
          res.statusText ||
          `HTTP ${res.status}`;

        throw new HermesApiError(`${res.status} ${detail}`, {
          status: res.status,
          body: errJson || errText,
          headers: res.headers,
          retryAfterMs: parseRetryAfterMs(res.headers)
        });
      }

      // Bersihkan timer begitu response header diterima agar SSE stream panjang tidak terpotong
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      return res;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async _createChatCompletion(params = {}, reqOpts = {}) {
    const baseUrl = normalizeBaseUrl(reqOpts.baseURL || this.baseURL);
    if (!baseUrl) {
      throw new HermesApiError("BASE_URL belum diatur.", { status: 400 });
    }

    const model = params.model || "";
    const stream = Boolean(params.stream);
    const sessionId = reqOpts.sessionId || params._sessionId || "";
    const requestedMode = String(reqOpts.apiMode || params._apiMode || this.apiMode || "auto").trim().toLowerCase();
    const isAutoMode = !EXPLICIT_API_MODES.has(requestedMode);
    let effectiveMode = resolveHermesApiMode({
      baseUrl,
      apiMode: requestedMode,
      model,
      provider: this.provider
    });
    const verdict = getRouteVerdict(baseUrl);
    const mergedExtraHeaders = {
      ...(this.defaultHeaders || {}),
      ...(params.extra_headers || {}),
      ...(reqOpts.headers || {})
    };

    const attemptOnce = async () => {
      const headers = buildHermesHeaders({
        baseUrl,
        apiKey: reqOpts.apiKey ?? this.apiKey,
        model,
        apiMode: effectiveMode,
        stream: effectiveMode === "codex_responses" && isOfficialCodexBaseUrl(baseUrl) ? true : stream,
        sessionId,
        provider: this.provider,
        extraHeaders: mergedExtraHeaders
      });

      let payload;
      if (effectiveMode === "anthropic_messages") {
        payload = buildHermesAnthropicPayload(params, {
          baseUrl,
          cacheControlUnsupported: verdict.cacheControlUnsupported
        });
      } else if (effectiveMode === "codex_responses") {
        payload = buildHermesCodexPayload(params, {
          baseUrl,
          sessionId,
          reasoningEffort: this.reasoningEffort,
          reasoningUnsupported: verdict.reasoningUnsupported,
          includeEncryptedUnsupported: verdict.includeEncryptedUnsupported
        });
      } else {
        payload = buildHermesChatPayload(params, {
          baseUrl,
          sessionId,
          reasoningEffort: this.reasoningEffort,
          streamOptionsUnsupported: verdict.streamOptionsUnsupported,
          cacheControlUnsupported: verdict.cacheControlUnsupported,
          reasoningUnsupported: verdict.reasoningUnsupported
        });
      }

      const url = resolveEndpointUrl(baseUrl, effectiveMode, "chat");
      const timeoutMs = reqOpts.timeout ?? params.timeout ?? this.timeout;
      const res = await this._sendHttp(url, {
        headers,
        body: payload,
        signal: reqOpts.signal,
        timeoutMs
      });

      if (stream) {
        const ct = String(res.headers?.get?.("content-type") || "").toLowerCase();
        if (ct.includes("application/json")) {
          const data = await res.json();
          if (data?.error) {
            throw new HermesApiError(data.error?.message || JSON.stringify(data.error), {
              status: Number(data.error?.code) || 502,
              body: data
            });
          }
          let norm = data;
          if (effectiveMode === "anthropic_messages") norm = convertAnthropicJsonToOpenAI(data, model);
          else if (effectiveMode === "codex_responses") norm = convertCodexJsonToOpenAI(data, model);
          return wrapJsonCompletionAsStream(norm);
        }
        if (!res.body) {
          throw new HermesApiError("Response body kosong pada mode streaming.", { status: 502 });
        }
        if (effectiveMode === "anthropic_messages") {
          return streamAnthropicToOpenAISse(res.body, reqOpts.signal, model);
        }
        if (effectiveMode === "codex_responses") {
          return streamCodexToOpenAISse(res.body, reqOpts.signal, model);
        }
        return streamOpenAIChatSse(res.body, reqOpts.signal);
      }

      // Non-streaming: deteksi isi aktual body (beberapa proxy seperti xingchiapi mengirim header `text/event-stream` meski isinya JSON murni)
      const rawBodyText = await res.text();
      const trimmedBody = rawBodyText.trim();
      if (effectiveMode === "codex_responses" && (isOfficialCodexBaseUrl(baseUrl) || (!trimmedBody.startsWith("{") && trimmedBody.includes("data:")))) {
        const encoder = new TextEncoder();
        const syntheticStream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(rawBodyText));
            ctrl.close();
          }
        });
        const sseIter = streamCodexToOpenAISse(syntheticStream, reqOpts.signal, model);
        return collectCodexStreamAsJson(sseIter, model);
      }

      let data;
      try {
        data = JSON.parse(trimmedBody);
      } catch {
        throw new HermesApiError(`Gagal mem-parsing respons JSON dari ${url}: ${trimmedBody.slice(0, 240)}`, {
          status: 502,
          body: rawBodyText
        });
      }
      if (data?.error) {
        throw new HermesApiError(data.error?.message || JSON.stringify(data.error), {
          status: Number(data.error?.code) || 502,
          body: data
        });
      }

      let normalized = data;
      if (effectiveMode === "anthropic_messages") {
        normalized = convertAnthropicJsonToOpenAI(data, model);
      } else if (effectiveMode === "codex_responses") {
        normalized = convertCodexJsonToOpenAI(data, model);
      }

      if (isRouterTimeoutShim(normalized)) {
        throw new HermesApiError(`Router upstream timeout shim: ${ROUTER_TIMEOUT_SHIM}`, { status: 504, body: data });
      }

      return normalized;
    };

    // Self-healing compatibility retries persis seperti Hermes Agent (#9705 stream_options, cache_control, reasoning, Responses-only relay)
    for (let compatTry = 0; compatTry < 4; compatTry++) {
      try {
        return await attemptOnce();
      } catch (err) {
        if (isAutoMode && effectiveMode === "chat_completions" && requiresCodexResponsesEndpoint(err)) {
          verdict.forceCodexResponses = true;
          effectiveMode = "codex_responses";
          console.info(`[Hermes Wire] Endpoint menonaktifkan /chat/completions; otomatis beralih ke /responses (${baseUrl}).`);
          continue;
        }
        if (effectiveMode === "codex_responses" && !verdict.includeEncryptedUnsupported && rejectsIncludeEncryptedParam(err)) {
          verdict.includeEncryptedUnsupported = true;
          console.info(`[Hermes Wire] Endpoint menolak include encrypted_content; mencoba ulang tanpa include (${baseUrl}).`);
          continue;
        }
        if (stream && !verdict.streamOptionsUnsupported && rejectsStreamOptions(err)) {
          verdict.streamOptionsUnsupported = true;
          console.info(`[Hermes Wire] Endpoint menolak stream_options; mencoba ulang tanpa stream_options (${baseUrl}).`);
          continue;
        }
        if (!verdict.cacheControlUnsupported && rejectsCacheControl(err)) {
          verdict.cacheControlUnsupported = true;
          console.info(`[Hermes Wire] Endpoint menolak cache_control; mencoba ulang tanpa cache_control (${baseUrl}).`);
          continue;
        }
        if (!verdict.reasoningUnsupported && rejectsReasoningParam(err)) {
          verdict.reasoningUnsupported = true;
          console.info(`[Hermes Wire] Endpoint menolak parameter reasoning; mencoba ulang tanpa reasoning (${baseUrl}).`);
          continue;
        }
        throw err;
      }
    }

    return attemptOnce();
  }

  async _createEmbeddings(params = {}, reqOpts = {}) {
    const baseUrl = normalizeBaseUrl(reqOpts.baseURL || this.baseURL);
    if (!baseUrl) {
      throw new HermesApiError("BASE_URL belum diatur untuk embeddings.", { status: 400 });
    }
    const embedModel = String(params.model || "").trim();
    const verdict = getRouteVerdict(baseUrl);
    if (embedModel && verdict.unsupportedEmbedModels.has(embedModel)) {
      throw new HermesApiError(`Model embedding "${embedModel}" tidak didukung oleh endpoint ${baseUrl}.`, {
        status: 404
      });
    }
    const headers = buildHermesHeaders({
      baseUrl,
      apiKey: reqOpts.apiKey ?? this.apiKey,
      model: embedModel,
      apiMode: "chat_completions",
      stream: false,
      sessionId: reqOpts.sessionId || "",
      provider: this.provider,
      extraHeaders: { ...(this.defaultHeaders || {}), ...(reqOpts.headers || {}) }
    });
    const url = resolveEndpointUrl(baseUrl, "chat_completions", "embeddings");
    const body = sanitizeStructureSurrogates({
      model: params.model,
      input: params.input,
      ...(params.dimensions ? { dimensions: params.dimensions } : {}),
      ...(params.encoding_format ? { encoding_format: params.encoding_format } : {})
    });
    try {
      const res = await this._sendHttp(url, {
        headers,
        body,
        signal: reqOpts.signal,
        timeoutMs: reqOpts.timeout ?? 60_000
      });
      return res.json();
    } catch (err) {
      if (embedModel && (err?.status === 404 || err?.status === 405 || /not supported/i.test(String(err?.message || "")))) {
        verdict.unsupportedEmbedModels.add(embedModel);
      }
      throw err;
    }
  }
}

function createHermesClient(options = {}) {
  return new HermesClient(options);
}

module.exports = {
  anthropicUsageToOpenAI,
  streamAnthropicToOpenAISse,
  HERMES_VERSION,
  HERMES_REFERER,
  HERMES_TITLE,
  HermesClient,
  HermesApiError,
  createHermesClient,
  hermesUserAgent,
  resolveHermesApiMode,
  buildHermesHeaders,
  sanitizeMessagesForHermesWire,
  buildHermesChatPayload,
  buildHermesAnthropicPayload,
  buildHermesCodexPayload,
  isRouterTimeoutShim,
  resetRouteVerdicts
};
