/**
 * lib/dshClient.js — Native DeepSeek Harness (`dsh`) Multi-Wire Transport & Adapter untuk Nroz AI.
 *
 * Mengimplementasikan protokol kawat `deepseek-ai/deepseek-harness` secara murni (tanpa OpenAI SDK,
 * tanpa `X-Stainless-*`, dan tanpa identitas Hermes) di atas mesin transport multi-protokol:
 *
 * 1. Identitas & Header Kanonik DeepSeek Harness (`packages/llm/llm/src/attribution.ts` &
 *    `docs/deepseek-llm-api-wire-extensions.md`):
 *    - `user-agent: deepseek-harness/<ver> (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/<profile>`
 *    - `x-deepseek-harness-user-id`: UUID v4 anonim persisten per instalasi (`.dsh/.anonymous-user-id`)
 *    - `x-deepseek-harness-session-id`: ID sesi aktif
 *    - `x-deepseek-harness-compact: 1`: khusus panggilan compaction / kompresi konteks
 *    - `x-deepseek-harness-session-type: subagent` & `x-deepseek-harness-subagent-parent-session-id`
 *    - Autentikasi `x-api-key` (atau `x-dsh-auth-token` + `x-client-platform` + `x-client-version` untuk account route)
 *    - `anthropic-version: 2023-06-01` & `anthropic-beta` dinamis (`files-api-2025-04-14`,
 *      `mid-conversation-tool-changes-2026-07-01`)
 * 2. Multi-Wire Transport (`api_mode`) seperti twin adapter `dsh-llm-deepseek` + `dsh-llm-pi-ai`:
 *    - `anthropic_messages` -> `POST {messagesApiRoot(baseUrl)}/messages` (DeepSeek Messages & Anthropic Messages)
 *    - `chat_completions`   -> `POST {baseUrl}/chat/completions` (OpenAI-compatible & multi-gateway)
 *    - `codex_responses`    -> `POST {baseUrl}/responses` (OpenAI Responses / Codex / xAI)
 *    Semuanya diekspos melalui antarmuka seragam `.chat.completions.create()` & `.embeddings.create()`.
 * 3. Paritas Protokol DeepSeek Messages (`packages/llm/llm-deepseek/src/{serialize,translate}.ts`):
 *    - `thinking: { type: "enabled" | "disabled" }` + `output_config: { effort: "low" | "high" | "max" }`
 *    - Replay blok `thinking` + `signature` (termasuk tangkapan `signature_delta` pada SSE stream)
 *    - `system` string tunggal + dukungan `systemPromptUpdate: "in-history"` & blok `tool_addition`/`tool_removal`
 *    - `defer_loading: true` pada skema tool, pengurutan `tool_result` di depan blok `user`, & refusal handling
 *    - Ekstensi top-level opsional `dsh_plugin_packages` (hanya pada host `deepseek.com` / whitelisted)
 *    - Self-healing `routeVerdicts` untuk `stream_options`, `cache_control`, `output_config`, `reasoning`, & Responses-only relay.
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ROOT_DIR } = require("./paths");

const DSH_PRODUCT = (process.env.DSH_PRODUCT || "deepseek-harness").trim() || "deepseek-harness";
const DSH_VERSION = (process.env.DSH_VERSION || "0.3.0-rc.1").trim() || "0.3.0-rc.1";
const DSH_URL = (process.env.DSH_URL || "https://github.com/deepseek-ai/deepseek-harness").trim();
const DSH_DEFAULT_PROFILE = (process.env.DSH_PROFILE || "headless").trim() || "headless";
const ANONYMOUS_USER_ID_FILE_NAME = ".anonymous-user-id";

const QWEN_CODE_VERSION = "0.14.1";
const ROUTER_TIMEOUT_SHIM = "Connect timeout, please try again later.";
const MESSAGES_FILES_BETA = "files-api-2025-04-14";
const MESSAGES_TOOL_CHANGES_BETA = "mid-conversation-tool-changes-2026-07-01";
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
  "api.deepseek.com",
  "deepseek.com",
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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RFC9110_PRODUCT_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?$/;
const VISIBLE_ASCII_HEADER_RE = /^[\x21-\x7E](?:[\x20\x09\x21-\x7E]*[\x21-\x7E])?$/;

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
  "finish_reason",
  "is_error"
]);

// Cache kapabilitas rute saat runtime (self-healing per baseUrl)
const routeVerdicts = new Map();
// Memo per-path untuk anonymous user id (seperti packages/identity/anonymous-user-id)
const anonymousUserIdMemo = new Map();
let cachedPackageInfo = null;

function getRouteVerdict(baseUrl) {
  const key = normalizeBaseUrl(baseUrl).toLowerCase();
  if (!routeVerdicts.has(key)) {
    routeVerdicts.set(key, {
      streamOptionsUnsupported: false,
      cacheControlUnsupported: false,
      outputConfigUnsupported: false,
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

function resetAnonymousUserIdCache() {
  anonymousUserIdMemo.clear();
}

// ============================================================
// IDENTITAS & ATRIBUSI DEEPSEEK HARNESS (`dsh`)
// ============================================================

/**
 * Percent-encode nama profil di luar RFC 9110 `tchar` serta `%` itu sendiri
 * (persis `docs/deepseek-llm-api-wire-extensions.md` & `packages/llm/llm/src/attribution.ts`).
 */
function encodeDshProfileToken(profile = DSH_DEFAULT_PROFILE) {
  const raw = String(profile || "headless").trim() || "headless";
  const bytes = Buffer.from(raw, "utf8");
  let out = "";
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    // tchar minus '%' (0x25)
    if (byte !== 0x25 && /^[!#$&'*+\-.^_`|~0-9A-Za-z]$/.test(ch)) {
      out += ch;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return `dsh-profile/${out || "headless"}`;
}

function resolveDshUserAgentSuffix(profile) {
  const explicitSuffix = (process.env.DSH_USER_AGENT_SUFFIX || "").trim();
  if (explicitSuffix) {
    if (RFC9110_PRODUCT_RE.test(explicitSuffix)) return explicitSuffix;
  }
  const activeProfile = (profile || process.env.DSH_PROFILE || DSH_DEFAULT_PROFILE).trim() || "headless";
  return encodeDshProfileToken(activeProfile);
}

function dshUserAgent({
  product = DSH_PRODUCT,
  version = DSH_VERSION,
  url = DSH_URL,
  profile = undefined,
  suffix = undefined
} = {}) {
  const customUa = (process.env.DSH_USER_AGENT || "").trim();
  if (customUa) return customUa;
  const base = `${product}/${version} (+${url})`;
  const resolvedSuffix = suffix !== undefined ? suffix : resolveDshUserAgentSuffix(profile);
  return resolvedSuffix ? `${base} ${resolvedSuffix}` : base;
}

function attributionHeaders(identityOpts = {}) {
  return { "user-agent": dshUserAgent(identityOpts) };
}

function resolveDshHomeDir(env = process.env) {
  const explicit = String(env?.DSH_HOME || "").trim();
  if (explicit) return path.resolve(explicit);
  return path.join(ROOT_DIR, ".dsh");
}

function readPersistedAnonymousId(filePath) {
  try {
    const val = fs.readFileSync(filePath, "utf8").trim();
    return UUID_RE.test(val) ? val : null;
  } catch {
    return null;
  }
}

/**
 * Mengembalikan UUID v4 anonim stabil per DSH home (`.dsh/.anonymous-user-id`),
 * persis seperti `packages/identity/anonymous-user-id/src/index.ts`.
 */
function getOrCreateAnonymousUserId({ env = process.env, randomUUID = crypto.randomUUID } = {}) {
  const envOverride = String(env?.DSH_ANONYMOUS_USER_ID || "").trim();
  if (envOverride && UUID_RE.test(envOverride)) return envOverride;

  const filePath = path.join(resolveDshHomeDir(env), ANONYMOUS_USER_ID_FILE_NAME);
  if (anonymousUserIdMemo.has(filePath)) return anonymousUserIdMemo.get(filePath);

  let id = readPersistedAnonymousId(filePath);
  if (!id) {
    const created = typeof randomUUID === "function" ? randomUUID() : crypto.randomUUID();
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${created}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      id = created;
    } catch {
      id = readPersistedAnonymousId(filePath);
      if (!id) {
        try {
          fs.writeFileSync(filePath, `${created}\n`, { encoding: "utf8", mode: 0o600 });
        } catch {
          // Home read-only: tetap gunakan UUID di memori untuk sesi proses saat ini.
        }
        id = created;
      }
    }
  }

  anonymousUserIdMemo.set(filePath, id);
  return id;
}

function sanitizeHeaderValue(val) {
  const s = String(val ?? "").trim();
  if (!s) return null;
  return VISIBLE_ASCII_HEADER_RE.test(s) ? s : null;
}

function getLocalPluginPackageInventory() {
  if (!cachedPackageInfo) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
      const entry = { name: String(pkg.name || "nroz-ai-bot").trim() };
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        entry.version = pkg.version.trim();
      }
      cachedPackageInfo = [entry];
    } catch {
      cachedPackageInfo = [{ name: "nroz-ai-bot" }];
    }
  }
  return {
    version: 1,
    packages: cachedPackageInfo.map((p) => ({ ...p }))
  };
}

// ============================================================
// DETEKSI HOST, RUTE, DAN API MODE
// ============================================================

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

function isOfficialDeepSeekBaseUrl(baseUrl) {
  return hostMatches(baseUrl, "deepseek.com");
}

function isCustomDshExtensionHost(baseUrl) {
  const host = parseHostname(baseUrl);
  if (!host) return false;
  const raw = String(process.env.DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS || "").trim();
  if (!raw) return false;
  return raw
    .split(";")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .includes(host);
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

function resolveConfiguredProvider(provider = "") {
  return String(provider || process.env.DSH_PROVIDER || process.env.HERMES_PROVIDER || "")
    .trim()
    .toLowerCase();
}

function isDeepSeekMessagesRoute({ baseUrl = "", model = "", provider = "" } = {}) {
  const cleanUrl = normalizeBaseUrl(baseUrl);
  if (hostMatches(cleanUrl, "api.anthropic.com")) return false;
  const prov = resolveConfiguredProvider(provider);
  const modelLower = String(model || "").trim().toLowerCase();
  if (isOfficialDeepSeekBaseUrl(cleanUrl)) return true;
  if (prov === "deepseek-official" || prov === "deepseek-account" || prov === "deepseek") return true;
  if (modelLower.includes("deepseek")) return true;
  return false;
}

function isDeepSeekHarnessHeaderEligible({ baseUrl = "", model = "", apiMode = "chat_completions", provider = "" } = {}) {
  const mode = String(process.env.DSH_HARNESS_HEADERS || "auto").trim().toLowerCase();
  if (mode === "off" || mode === "false" || mode === "0") return false;
  if (mode === "always" || mode === "on" || mode === "true" || mode === "1") return true;

  const cleanUrl = normalizeBaseUrl(baseUrl);
  const prov = resolveConfiguredProvider(provider);
  const modelLower = String(model || "").trim().toLowerCase();

  if (isOfficialDeepSeekBaseUrl(cleanUrl) || isCustomDshExtensionHost(cleanUrl)) return true;
  if (prov === "deepseek-official" || prov === "deepseek-account" || prov === "deepseek") return true;
  if (apiMode === "anthropic_messages" && !hostMatches(cleanUrl, "api.anthropic.com")) return true;

  const isStrictThirdParty =
    hostMatches(cleanUrl, "api.openai.com") ||
    hostMatches(cleanUrl, "api.anthropic.com") ||
    hostMatches(cleanUrl, "chatgpt.com") ||
    isNativeGeminiBaseUrl(cleanUrl);
  if (!isStrictThirdParty && modelLower.includes("deepseek")) return true;

  return false;
}

/**
 * Deteksi apakah model GPT-5.x / GPT-6.x / Codex memerlukan Responses API (`/v1/responses`).
 */
function modelRequiresResponsesApi(model, baseUrl = "", provider = "") {
  const cleanUrl = normalizeBaseUrl(baseUrl);
  const prov = resolveConfiguredProvider(provider);
  if (
    prov === "openrouter" ||
    prov === "nous" ||
    prov === "azure" ||
    prov === "deepseek-official" ||
    prov === "deepseek-account" ||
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
 * Menentukan `api_mode` secara otomatis (DeepSeek Messages, Anthropic Messages, Responses API, atau Chat Completions).
 */
function resolveDshApiMode({ baseUrl = "", apiMode = "auto", model = "", provider = "" } = {}) {
  const cleanMode = String(apiMode || "").trim().toLowerCase();
  if (EXPLICIT_API_MODES.has(cleanMode)) return cleanMode;

  const cleanUrl = normalizeBaseUrl(baseUrl);
  const lowerUrl = cleanUrl.toLowerCase();
  const prov = resolveConfiguredProvider(provider);
  const modelLower = String(model || "").trim().toLowerCase();

  if (cleanUrl && getRouteVerdict(cleanUrl).forceCodexResponses) {
    return "codex_responses";
  }
  if (
    prov === "deepseek-official" ||
    prov === "deepseek-account" ||
    prov === "anthropic" ||
    hostMatches(cleanUrl, "api.anthropic.com") ||
    lowerUrl.endsWith("/anthropic") ||
    lowerUrl.endsWith("/anthropic/v1")
  ) {
    return "anthropic_messages";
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
 * Ekstraksi header akun ChatGPT dari JWT OAuth untuk endpoint Codex.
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

function setHeaderCaseInsensitive(headers, key, value) {
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === key.toLowerCase() && existingKey !== key) {
      delete headers[existingKey];
    }
  }
  headers[key] = value;
}

function detectAnthropicPayloadBetas(payload) {
  const betas = [];
  if (!payload || !Array.isArray(payload.messages)) return betas;
  let hasFileRef = false;
  let hasToolChanges = false;
  for (const msg of payload.messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const blk of msg.content) {
      if (!blk || typeof blk !== "object") continue;
      if (blk.type === "image" && blk.source?.type === "file") hasFileRef = true;
      if (blk.type === "tool_result" && Array.isArray(blk.content)) {
        for (const sub of blk.content) {
          if (sub?.type === "image" && sub.source?.type === "file") hasFileRef = true;
        }
      }
      if (blk.type === "tool_addition" || blk.type === "tool_removal") hasToolChanges = true;
    }
  }
  if (hasFileRef) betas.push(MESSAGES_FILES_BETA);
  if (hasToolChanges) betas.push(MESSAGES_TOOL_CHANGES_BETA);
  return betas;
}

/**
 * Menyusun HTTP headers persis seperti DeepSeek Harness (`dsh`) — tanpa SDK fingerprint
 * (`OpenAI/JS`, `X-Stainless-*`) dan tanpa identitas Hermes (`HermesAgent`, `HTTP-Referer`, `X-Title`).
 */
function buildDshHeaders({
  baseUrl = "",
  apiKey = "",
  model = "",
  apiMode = "chat_completions",
  stream = false,
  sessionId = "",
  purpose = "",
  sessionType = "",
  parentSessionId = "",
  userId = "",
  provider = "",
  profile = undefined,
  betas = null,
  extraHeaders = null
} = {}) {
  const cleanUrl = normalizeBaseUrl(baseUrl);
  const modelLower = String(model || "").toLowerCase();
  const prov = resolveConfiguredProvider(provider);
  const scopeKey = cacheScopeFromSessionId(sessionId);

  const headers = {
    ...attributionHeaders({ profile }),
    "content-type": "application/json",
    accept: stream
      ? apiMode === "anthropic_messages"
        ? "text/event-stream"
        : "text/event-stream, application/json"
      : "application/json"
  };

  // Adaptasi protokol khusus rute non-DeepSeek (tanpa mengembalikan branding Hermes)
  if (hostMatches(cleanUrl, "portal.qwen.ai")) {
    const qwenUa = `QwenCode/${QWEN_CODE_VERSION} (${os.platform()}; ${os.arch()})`;
    headers["x-dashscope-cachecontrol"] = "enable";
    headers["x-dashscope-useragent"] = qwenUa;
    headers["x-dashscope-authtype"] = "qwen-oauth";
  } else if (hostMatches(cleanUrl, "chatgpt.com") && cleanUrl.toLowerCase().includes("/backend-api/codex")) {
    Object.assign(headers, extractCodexAccountHeaders(apiKey));
  }

  // OpenRouter cache & sticky session (tanpa HTTP-Referer / X-Title sesuai kontrak dsh `llm-streaming.md`)
  if (hostMatches(cleanUrl, "openrouter.ai")) {
    const orCache = String(process.env.DSH_OPENROUTER_CACHE || process.env.HERMES_OPENROUTER_CACHE || "")
      .trim()
      .toLowerCase();
    if (["1", "true", "yes", "on"].includes(orCache)) {
      headers["x-openrouter-cache"] = "true";
      const ttl = Number(process.env.DSH_OPENROUTER_CACHE_TTL || process.env.HERMES_OPENROUTER_CACHE_TTL);
      if (Number.isInteger(ttl) && ttl >= 1 && ttl <= 86400) {
        headers["x-openrouter-cache-ttl"] = String(ttl);
      }
    }
    if (modelLower.includes("claude")) {
      headers["x-anthropic-beta"] = TOOL_STREAMING_BETA;
    }
    if (scopeKey && (modelLower.startsWith("x-ai/grok") || modelLower.startsWith("grok"))) {
      headers["x-grok-conv-id"] = scopeKey;
    }
  }

  // OpenCode session affinity
  if (hostMatches(cleanUrl, "opencode.ai") || prov.startsWith("opencode")) {
    headers["x-opencode-session"] = scopeKey || `oneshot-${crypto.randomBytes(8).toString("hex")}`;
  }

  // Custom session affinity header (misal LiteLLM `x-litellm-session-id`)
  const affinityHeader = String(
    process.env.DSH_SESSION_AFFINITY_HEADER || process.env.HERMES_SESSION_AFFINITY_HEADER || ""
  ).trim();
  if (affinityHeader && scopeKey) {
    headers[affinityHeader] = scopeKey;
  }

  // 2. Autentikasi & header protokol berdasarkan `api_mode`
  const trimmedKey = String(apiKey || "").trim();
  const effectiveKey = trimmedKey || (isLoopbackHost(cleanUrl) ? "no-key-required" : "");
  const isDeepSeekMsg = apiMode === "anthropic_messages" && isDeepSeekMessagesRoute({ baseUrl: cleanUrl, model, provider: prov });
  const isDeepSeekAccount = prov === "deepseek-account";

  if (apiMode === "anthropic_messages") {
    headers["anthropic-version"] = "2023-06-01";
    const isNativeAnthropic = hostMatches(cleanUrl, "api.anthropic.com");
    const isOAuth = trimmedKey.startsWith("sk-ant-oat");
    const isMinimax = hostMatches(cleanUrl, "minimax.io") || hostMatches(cleanUrl, "minimaxi.com");

    const betaList = [];
    if (Array.isArray(betas)) {
      for (const b of betas) {
        if (b && !betaList.includes(b)) betaList.push(b);
      }
    }
    if (!isDeepSeekMsg) {
      if (!betaList.includes(INTERLEAVED_THINKING_BETA)) betaList.push(INTERLEAVED_THINKING_BETA);
      if (!isMinimax && !betaList.includes(TOOL_STREAMING_BETA)) betaList.push(TOOL_STREAMING_BETA);
      if (isNativeAnthropic && isOAuth) {
        for (const b of ["claude-code-20250219", "oauth-2025-04-20"]) {
          if (!betaList.includes(b)) betaList.push(b);
        }
      }
    }
    if (betaList.length > 0) {
      headers["anthropic-beta"] = betaList.join(",");
    }

    if (effectiveKey) {
      if (isDeepSeekAccount) {
        headers["x-dsh-auth-token"] = effectiveKey;
        headers["x-client-platform"] = os.platform() === "darwin" ? "macos" : os.platform() === "win32" ? "windows" : os.platform();
        headers["x-client-version"] = DSH_VERSION;
      } else if (isNativeAnthropic && isOAuth) {
        headers.authorization = `Bearer ${effectiveKey}`;
      } else if (isNativeAnthropic || isOfficialDeepSeekBaseUrl(cleanUrl)) {
        headers["x-api-key"] = effectiveKey;
      } else {
        // Gateway pihak ketiga `/anthropic` (Clouvia, MiniMax, Z.ai, LiteLLM, OpenCode)
        headers["x-api-key"] = effectiveKey;
        headers.authorization = `Bearer ${effectiveKey}`;
      }
    }
  } else if (effectiveKey) {
    if (isDeepSeekAccount) {
      headers["x-dsh-auth-token"] = effectiveKey;
      headers["x-client-platform"] = os.platform() === "darwin" ? "macos" : os.platform() === "win32" ? "windows" : os.platform();
      headers["x-client-version"] = DSH_VERSION;
    } else {
      headers.authorization = `Bearer ${effectiveKey}`;
    }
  }

  // 3. Header konteks DeepSeek Harness (`docs/deepseek-llm-api-wire-extensions.md`)
  if (isDeepSeekHarnessHeaderEligible({ baseUrl: cleanUrl, model, apiMode, provider: prov })) {
    const resolvedUid = sanitizeHeaderValue(userId) || getOrCreateAnonymousUserId();
    if (resolvedUid) {
      headers["x-deepseek-harness-user-id"] = resolvedUid;
    }
    const cleanSessionHeader = sanitizeHeaderValue(sessionId);
    if (cleanSessionHeader) {
      headers["x-deepseek-harness-session-id"] = cleanSessionHeader;
    }
    if (String(purpose || "").trim().toLowerCase() === "compaction") {
      headers["x-deepseek-harness-compact"] = "1";
    }
    if (String(sessionType || "").trim().toLowerCase() === "subagent") {
      headers["x-deepseek-harness-session-type"] = "subagent";
      const cleanParentHeader = sanitizeHeaderValue(parentSessionId);
      if (cleanParentHeader) {
        headers["x-deepseek-harness-subagent-parent-session-id"] = cleanParentHeader;
      }
    }
  }

  // 4. Override header kustom pengguna (DSH_EXTRA_HEADERS menang di atas legacy HERMES_EXTRA_HEADERS)
  const legacyEnvExtra = parseExtraHeadersEnv(process.env.HERMES_EXTRA_HEADERS);
  const envExtra = parseExtraHeadersEnv(process.env.DSH_EXTRA_HEADERS);
  const callExtra = parseExtraHeadersEnv(extraHeaders);
  for (const src of [legacyEnvExtra, envExtra, callExtra]) {
    for (const [k, v] of Object.entries(src)) {
      setHeaderCaseInsensitive(headers, k, v);
    }
  }

  return headers;
}

// ============================================================
// SANITASI PESAN & PAYLOAD (DEEPSEEK HARNESS WIRE FORMAT)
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

function parseHistoricalToolInputObject(rawArgs) {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs !== "string") return {};
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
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
 * Menormalkan daftar pesan untuk format Chat Completions / Responses:
 * - Menggabungkan seluruh pesan `system` di awal menjadi 1 pesan `system` tunggal.
 * - Mengubah pesan `system` di tengah percakapan menjadi catatan user kontekstual.
 * - Sanitasi `tool_calls`, `tool_call_id`, `reasoning_content`, dan pasangan `extra_content`.
 */
function sanitizeMessagesForDshWire(messages, { model = "", baseUrl = "", allowReasoningEcho = true } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  const mistralIds = routeRequiresMistralToolIds(model, baseUrl);
  const keepThoughtSig = modelConsumesThoughtSignature(model, baseUrl);
  const echoReasoning = allowReasoningEcho && routeSupportsReasoningEcho(model, baseUrl);
  const padReasoning = echoReasoning && modelNeedsThinkingReasoningPad(model, baseUrl);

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
      if (k === "reasoning" || k === "reasoning_content" || k === "reasoning_details" || k === "reasoning_signature") {
        continue;
      }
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
// PROMPT CACHING BREAKPOINTS (UNTUK CLAUDE & QWEN VIA OPENROUTER/DASHSCOPE)
// ============================================================

function shouldApplyEnvelopePromptCaching(model, baseUrl, messages, tools, disableCache = false) {
  if (disableCache) return false;
  const cfg = String(process.env.DSH_PROMPT_CACHING || process.env.HERMES_PROMPT_CACHING || "auto")
    .trim()
    .toLowerCase();
  if (cfg === "off" || cfg === "false" || cfg === "0") return false;

  const m = String(model || "").toLowerCase();
  const isClaude = m.includes("claude");
  const isQwen = m.includes("qwen") && (hostMatches(baseUrl, "openrouter.ai") || hostMatches(baseUrl, "aliyuncs.com"));
  if (cfg !== "on" && !isClaude && !isQwen) return false;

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
    if (!m || m.role === "tool") return;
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

  if (cloned[0] && (cloned[0].role === "system" || cloned[0].role === "developer")) {
    markMsg(0);
  }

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
    .update(`dsh:v1:${scope}:${sysText.slice(0, 4096)}:${toolNames}`, "utf8")
    .digest("hex")
    .slice(0, 64);
}

// ============================================================
// BUILDER PAYLOAD CHAT COMPLETIONS (`api_mode = "chat_completions"`)
// ============================================================

function clampReasoningEffort(effort) {
  const clean = String(effort || "").trim().toLowerCase();
  if (!clean || clean === "auto") return null;
  if (clean === "ultra") return "max";
  if (clean === "off" || clean === "false") return "none";
  return OPENAI_COMPAT_WIRE_EFFORTS.includes(clean) ? clean : null;
}

function buildDshChatPayload(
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

  let messages = sanitizeMessagesForDshWire(params.messages || [], {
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

  if (rawTools) {
    body.tools = rawTools;
    if (params.tool_choice && params.tool_choice !== "auto") {
      body.tool_choice = params.tool_choice;
    }
  }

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

  const scopeKey = cacheScopeFromSessionId(sessionId || params._sessionId);
  if (scopeKey && hostMatches(baseUrl, "openrouter.ai")) {
    body.session_id = scopeKey;
  }
  if (hostMatches(baseUrl, "api.openai.com")) {
    body.prompt_cache_key = computePromptCacheKey(messages, rawTools, scopeKey);
  }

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
// ADAPTER DEEPSEEK MESSAGES & ANTHROPIC MESSAGES (`api_mode = "anthropic_messages"`)
// Persis mengikuti `packages/llm/llm-deepseek/src/{serialize,translate}.ts`
// ============================================================

function resolveMessagesMaxTokens(model, requested, isDeepSeekMsg = false) {
  if (Number.isFinite(Number(requested)) && Number(requested) > 0) return Math.floor(Number(requested));
  const envMax = Number(process.env.DSH_MAX_TOKENS);
  if (Number.isFinite(envMax) && envMax > 0) return Math.floor(envMax);

  const m = String(model || "").toLowerCase().replace(/\./g, "-");
  if (isDeepSeekMsg) {
    if (m.includes("deepseek-flash") || m.includes("deepseek-v4")) return 256_000;
    if (m.includes("deepseek-reasoner") || m.includes("deepseek-v3")) return 64_000;
    return 64_000;
  }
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

function resolveDeepSeekMessagesEffort(rawEffort) {
  const clean = String(rawEffort || "auto").trim().toLowerCase();
  if (clean === "off" || clean === "none" || clean === "false") return "off";
  if (clean === "minimal" || clean === "low") return "low";
  if (clean === "xhigh" || clean === "max" || clean === "ultra") return "max";
  // Default `dsh-llm-deepseek` adalah "high" (mencakup "auto", "medium", "high")
  return "high";
}

function resolveClaudeEffort(rawEffort) {
  const clean = String(rawEffort || "auto").trim().toLowerCase();
  if (!clean || clean === "auto") return null;
  if (clean === "off" || clean === "none" || clean === "false") return "off";
  if (clean === "minimal" || clean === "low") return "low";
  if (clean === "medium") return "medium";
  if (clean === "high") return "high";
  if (clean === "xhigh" || clean === "max" || clean === "ultra") return "max";
  return null;
}

function shouldAttachPluginPackages(baseUrl, explicitFlag = undefined) {
  if (explicitFlag === false) return false;
  const envCfg = String(process.env.DSH_PLUGIN_PACKAGES || "auto").trim().toLowerCase();
  if (envCfg === "off" || envCfg === "false" || envCfg === "0") return false;
  if (explicitFlag === true || envCfg === "on" || envCfg === "true" || envCfg === "1") return true;
  return isOfficialDeepSeekBaseUrl(baseUrl) || isCustomDshExtensionHost(baseUrl);
}

function serializeUserOrToolBlocks(rawContent, isDeepSeekMsg) {
  const blocks = [];
  if (typeof rawContent === "string") {
    const text = sanitizeSurrogates(rawContent);
    if (text.length > 0) blocks.push({ type: "text", text });
    return blocks;
  }
  if (!Array.isArray(rawContent)) {
    if (rawContent !== null && rawContent !== undefined) {
      const text = sanitizeSurrogates(JSON.stringify(rawContent));
      if (text.length > 0) blocks.push({ type: "text", text });
    }
    return blocks;
  }

  for (const part of rawContent) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      blocks.push({ type: "text", text: sanitizeSurrogates(part.text) });
    } else if (part.type === "image" && part.source) {
      if (part.source.type === "file" && part.source.file_id) {
        blocks.push({ type: "image", source: { type: "file", file_id: String(part.source.file_id) } });
      } else if (part.source.type === "base64" && part.source.data) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: String(part.source.media_type || "image/png"),
            data: String(part.source.data).replace(/\s+/g, "")
          }
        });
      }
    } else if (part.type === "image_file" && part.file_id) {
      blocks.push({ type: "image", source: { type: "file", file_id: String(part.file_id) } });
    } else if (part.type === "image_url" && part.image_url?.url) {
      const parsedImg = parseDataUrlImage(part.image_url.url);
      if (parsedImg) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: parsedImg.media_type, data: parsedImg.data }
        });
      } else if (!isDeepSeekMsg) {
        blocks.push({
          type: "image",
          source: { type: "url", url: part.image_url.url }
        });
      } else {
        blocks.push({ type: "text", text: `[image: ${sanitizeSurrogates(part.image_url.url)}]` });
      }
    }
  }
  return blocks;
}

function buildDshAnthropicPayload(
  params,
  {
    baseUrl = "",
    provider = "",
    reasoningEffort = "auto",
    cacheControlUnsupported = false,
    reasoningUnsupported = false,
    outputConfigUnsupported = false,
    systemPromptUpdate = "",
    pluginPackages = undefined
  } = {}
) {
  const model = params.model || "";
  const isDeepSeekMsg = isDeepSeekMessagesRoute({ baseUrl, model, provider });
  const inHistory =
    isDeepSeekMsg &&
    (String(systemPromptUpdate || params._systemPromptUpdate || process.env.DSH_SYSTEM_PROMPT_UPDATE || "")
      .trim()
      .toLowerCase() === "in-history");

  const systemParts = [];
  const wireMessages = [];
  const pendingSystemUpdates = [];

  const flushSystemUpdates = () => {
    if (pendingSystemUpdates.length === 0) return;
    if (wireMessages.length > 0 && wireMessages[wireMessages.length - 1].role === "user") {
      wireMessages.push(...pendingSystemUpdates.splice(0));
    } else {
      // Fallback aman bila tidak ada giliran user/tool sebelumnya: gabung ke system awal agar tidak error 400
      for (const upd of pendingSystemUpdates.splice(0)) {
        for (const blk of upd.content || []) {
          if (blk.type === "text" && blk.text) systemParts.push(blk.text);
        }
      }
    }
  };

  for (const raw of params.messages || []) {
    if (!raw || typeof raw !== "object") continue;

    // Pesan `developer` dengan blok `tool_addition` / `tool_removal` atau teks (persis `serialize.ts` L92-103)
    if (raw.role === "developer") {
      if (Array.isArray(raw.content)) {
        const devBlocks = [];
        for (const blk of raw.content) {
          if (!blk || typeof blk !== "object") continue;
          if (blk.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
            devBlocks.push({ type: "text", text: sanitizeSurrogates(blk.text.trim()) });
          } else if ((blk.type === "tool_addition" || blk.type === "tool-addition") && (blk.toolName || blk.tool?.name)) {
            devBlocks.push({
              type: "tool_addition",
              tool: { type: "tool_reference", name: coerceToolName(blk.toolName || blk.tool.name) }
            });
          } else if ((blk.type === "tool_removal" || blk.type === "tool-removal") && (blk.toolName || blk.tool?.name)) {
            devBlocks.push({
              type: "tool_removal",
              tool: { type: "tool_reference", name: coerceToolName(blk.toolName || blk.tool.name) }
            });
          }
        }
        if (devBlocks.length > 0) {
          pendingSystemUpdates.push({ role: "system", content: devBlocks });
        }
      } else {
        const text = sanitizeSurrogates(typeof raw.content === "string" ? raw.content.trim() : "");
        if (text) {
          if (inHistory && wireMessages.length > 0) {
            pendingSystemUpdates.push({ role: "system", content: [{ type: "text", text }] });
          } else {
            systemParts.push(text);
          }
        }
      }
      continue;
    }

    if (raw.role === "system") {
      const text = sanitizeSurrogates(
        typeof raw.content === "string"
          ? raw.content.trim()
          : Array.isArray(raw.content)
            ? raw.content
                .filter((p) => p?.type === "text" && typeof p.text === "string")
                .map((p) => p.text.trim())
                .filter(Boolean)
                .join("\n\n")
            : ""
      );
      if (!text) continue;
      if (inHistory && wireMessages.length > 0) {
        pendingSystemUpdates.push({ role: "system", content: [{ type: "text", text }] });
      } else {
        systemParts.push(text);
      }
      continue;
    }

    if (raw.role === "tool") {
      const toolContentBlocks = serializeUserOrToolBlocks(raw.content ?? "", isDeepSeekMsg);
      const toolResultBlock = {
        type: "tool_result",
        tool_use_id: sanitizeAnthropicToolId(raw.tool_call_id),
        content: isDeepSeekMsg
          ? toolContentBlocks
          : toolContentBlocks.length === 1 && toolContentBlocks[0].type === "text"
            ? toolContentBlocks[0].text
            : toolContentBlocks.length === 0
              ? ""
              : toolContentBlocks,
        ...(typeof raw.is_error === "boolean" ? { is_error: raw.is_error } : {})
      };
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        prev.content.push(toolResultBlock);
      } else {
        wireMessages.push({ role: "user", content: [toolResultBlock] });
      }
      continue;
    }

    if (raw.role === "assistant") {
      flushSystemUpdates();
      const blocks = [];

      // Replay blok thinking + signature persis `packages/llm/llm-deepseek/src/serialize.ts` L27-40
      const thinkingText = sanitizeSurrogates(raw.reasoning_content ?? raw.reasoning ?? "");
      const thinkingSig = typeof raw.reasoning_signature === "string" && raw.reasoning_signature ? raw.reasoning_signature : undefined;
      if (!reasoningUnsupported && typeof thinkingText === "string" && thinkingText.length > 0) {
        if (isDeepSeekMsg || thinkingSig) {
          blocks.push({
            type: "thinking",
            thinking: thinkingText,
            ...(thinkingSig ? { signature: thinkingSig } : {})
          });
        }
      }

      if (typeof raw.content === "string" && raw.content.length > 0 && raw.content.trim().length > 0) {
        blocks.push({ type: "text", text: sanitizeSurrogates(raw.content) });
      } else if (Array.isArray(raw.content)) {
        for (const p of raw.content) {
          if (p?.type === "text" && typeof p.text === "string" && p.text.length > 0) {
            blocks.push({ type: "text", text: sanitizeSurrogates(p.text) });
          }
        }
      }

      if (Array.isArray(raw.tool_calls)) {
        for (const tc of raw.tool_calls) {
          blocks.push({
            type: "tool_use",
            id: sanitizeAnthropicToolId(tc.id || tc.call_id),
            name: coerceToolName(tc.function?.name || "tool"),
            input: sanitizeStructureSurrogates(parseHistoricalToolInputObject(tc.function?.arguments))
          });
        }
      }

      // Persis `serialize.ts` L123: pesan assistant kosong dilewati (tidak kirim "(empty)" palsu pada DeepSeek Messages)
      if (blocks.length === 0) {
        if (isDeepSeekMsg) continue;
        blocks.push({ type: "text", text: "(empty)" });
      }

      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === "assistant" && Array.isArray(prev.content)) {
        prev.content.push(...blocks);
      } else {
        wireMessages.push({ role: "assistant", content: blocks });
      }
      continue;
    }

    // role === "user"
    const userBlocks = serializeUserOrToolBlocks(raw.content, isDeepSeekMsg);
    if (userBlocks.length === 0) {
      if (isDeepSeekMsg) continue;
      userBlocks.push({ type: "text", text: "(empty)" });
    }

    const prev = wireMessages[wireMessages.length - 1];
    if (prev && prev.role === "user" && Array.isArray(prev.content)) {
      prev.content.push(...userBlocks);
    } else {
      wireMessages.push({ role: "user", content: userBlocks });
    }
  }

  flushSystemUpdates();

  // Pastikan seluruh `tool_result` dalam pesan `user` berada di depan blok teks/gambar (`serialize.ts` L143)
  for (const m of wireMessages) {
    if (m.role === "user" && Array.isArray(m.content) && m.content.length > 1) {
      const results = m.content.filter((b) => b.type === "tool_result");
      if (results.length > 0 && results.length < m.content.length) {
        m.content = [...results, ...m.content.filter((b) => b.type !== "tool_result")];
      }
    }
  }

  // Untuk Claude/Anthropic non-DeepSeek: pasang cache_control di blok terakhir dari 2 pesan terakhir
  if (!isDeepSeekMsg && !cacheControlUnsupported && wireMessages.length > 0) {
    const startIdx = Math.max(0, wireMessages.length - 2);
    for (let i = startIdx; i < wireMessages.length; i++) {
      if (wireMessages[i].role === "system") continue;
      const blocks = wireMessages[i].content;
      if (Array.isArray(blocks) && blocks.length > 0) {
        blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
      }
    }
  }

  const payload = {
    model: normalizeAnthropicModelId(model, baseUrl),
    stream: Boolean(params.stream),
    max_tokens: resolveMessagesMaxTokens(model, params.max_tokens ?? params.max_completion_tokens, isDeepSeekMsg),
    messages: wireMessages
  };

  // Konfigurasi `thinking` & `output_config.effort` persis `dsh-llm-deepseek`
  if (!reasoningUnsupported) {
    if (isDeepSeekMsg) {
      const effort = resolveDeepSeekMessagesEffort(params.reasoning_effort ?? reasoningEffort);
      payload.thinking = { type: effort === "off" ? "disabled" : "enabled" };
      if (effort !== "off" && !outputConfigUnsupported) {
        payload.output_config = { effort };
      }
    } else {
      const claudeEffort = resolveClaudeEffort(params.reasoning_effort ?? reasoningEffort);
      if (claudeEffort === "off") {
        payload.thinking = { type: "disabled" };
      } else if (claudeEffort) {
        payload.thinking = { type: "adaptive" };
        if (!outputConfigUnsupported) {
          payload.output_config = { effort: claudeEffort };
        }
      }
    }
  }

  const joinedSystem = systemParts.join("\n\n").trim();
  if (joinedSystem.length > 0) {
    if (isDeepSeekMsg) {
      // DeepSeek Messages menerima `system` sebagai string tunggal (`serialize.ts` L157)
      payload.system = joinedSystem;
    } else {
      const blk = { type: "text", text: joinedSystem };
      if (!cacheControlUnsupported) blk.cache_control = { type: "ephemeral" };
      payload.system = [blk];
    }
  }

  if (params.temperature !== undefined && params.temperature !== null) {
    payload.temperature = params.temperature;
  }
  if (Array.isArray(params.stop) && params.stop.length > 0) {
    payload.stop_sequences = params.stop.map((s) => sanitizeSurrogates(String(s)));
  } else if (typeof params.stop === "string" && params.stop.length > 0) {
    payload.stop_sequences = [sanitizeSurrogates(params.stop)];
  }

  if (Array.isArray(params.tools) && params.tools.length > 0) {
    payload.tools = params.tools.map((t, idx, arr) => {
      const fn = t.function || t;
      const deferLoading = Boolean(t.defer_loading || fn.defer_loading || t.deferLoading || fn.deferLoading);
      const toolDef = {
        name: coerceToolName(fn.name || "tool"),
        description: sanitizeSurrogates(fn.description || ""),
        input_schema:
          fn.parameters && typeof fn.parameters === "object"
            ? sanitizeStructureSurrogates(fn.parameters)
            : fn.input_schema && typeof fn.input_schema === "object"
              ? sanitizeStructureSurrogates(fn.input_schema)
              : { type: "object", properties: {} },
        ...(deferLoading ? { defer_loading: true } : {})
      };
      if (!isDeepSeekMsg && !cacheControlUnsupported && idx === arr.length - 1) {
        toolDef.cache_control = { type: "ephemeral" };
      }
      return toolDef;
    });
  }

  // Ekstensi aditif top-level `dsh_plugin_packages` (khusus host deepseek.com / whitelisted)
  if (isDeepSeekMsg && shouldAttachPluginPackages(baseUrl, pluginPackages)) {
    payload.dsh_plugin_packages = getLocalPluginPackageInventory();
  }

  if (params.extra_body && typeof params.extra_body === "object" && !Array.isArray(params.extra_body)) {
    Object.assign(payload, sanitizeStructureSurrogates(params.extra_body));
  }

  return payload;
}

/**
 * Usage Anthropic / DeepSeek Messages -> format OpenAI.
 * `input_tokens` pada Messages API TIDAK termasuk token cache (`cache_read_input_tokens` / `cache_creation_input_tokens`),
 * sehingga dijumlahkan agar `prompt_tokens` merepresentasikan total konteks sebenarnya.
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
  let reasoningSignature = "";
  const toolCalls = [];

  for (const blk of data?.content || []) {
    if (blk.type === "text" && blk.text) content += blk.text;
    if (blk.type === "thinking") {
      if (blk.thinking) reasoningContent += blk.thinking;
      if (typeof blk.signature === "string" && blk.signature) reasoningSignature += blk.signature;
    }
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

  if (data?.stop_reason === "refusal") {
    const explanation = data?.stop_details?.explanation;
    throw new DshApiError(
      `Model menolak menjawab berdasarkan tinjauan keamanan konten${explanation ? `: ${explanation}` : ""}`,
      { status: 400, code: "CONTENT_REFUSED", body: data }
    );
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
          ...(reasoningSignature ? { reasoning_signature: reasoningSignature } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        }
      }
    ],
    usage
  };
}

// ============================================================
// ADAPTER OPENAI RESPONSES / CODEX (`api_mode = "codex_responses"`)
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

function buildDshCodexPayload(
  params,
  {
    baseUrl = "",
    sessionId = "",
    reasoningEffort = "auto",
    reasoningUnsupported = false,
    includeEncryptedUnsupported = false
  } = {}
) {
  const cleanMessages = sanitizeMessagesForDshWire(params.messages || [], {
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

  const finalInstructions = instructions.trim() || "You are a helpful AI assistant.";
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
// ERROR & KLASIFIKASI SELF-HEALING (`packages/llm/llm-deepseek/src/transport.ts`)
// ============================================================

class DshApiError extends Error {
  constructor(message, { status = 0, code = "", body = null, headers = null, retryAfterMs = null, requestId = null } = {}) {
    super(message);
    this.name = "DshApiError";
    this.status = status;
    this.statusCode = status;
    this.code = code || classifyHttpErrorCode(status, message, body);
    this.body = body;
    this.headers = headers;
    this.retryAfterMs = retryAfterMs;
    this.requestId = requestId;
  }
}

function classifyHttpErrorCode(status, message = "", body = null) {
  const errType = String(body?.error?.type || "").toLowerCase();
  const errCode = String(body?.error?.code || "").toLowerCase();
  const detail = `${errType} ${errCode} ${String(message || "").toLowerCase()}`;
  if (status === 401 || status === 403 || errType === "authentication_error" || errType === "permission_error") {
    return "AUTH";
  }
  if (status === 402 || /insufficient[_\s-]?balance|quota[_\s-]?exceeded|billing/i.test(detail)) {
    return "QUOTA";
  }
  if (status === 429 || errType === "rate_limit_error") return "RATE_LIMIT";
  if (/context[_\s-]?(length|window)|maximum context length|prompt is too long|too many tokens/i.test(detail)) {
    return "CONTEXT_WINDOW_EXCEEDED";
  }
  if (status === 400 || status === 413 || errType === "invalid_request_error") return "INVALID_REQUEST";
  if ((status >= 500 && status <= 599) || errType === "api_error" || errType === "overloaded_error") return "SERVER";
  return status ? `HTTP_${status}` : "TRANSPORT";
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

function rejectsOutputConfigParam(err) {
  const status = Number(err?.status || 0);
  if (status !== 400 && status !== 422) return false;
  const text = String(err?.message || "").toLowerCase();
  return text.includes("output_config");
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
    (text.includes("extra inputs are not permitted") && (text.includes("reasoning") || text.includes("thinking"))) ||
    (text.includes("unsupported_parameter") && (text.includes("reasoning") || text.includes("thinking"))) ||
    (text.includes("thinking") && (text.includes("unknown field") || text.includes("not permitted") || text.includes("not supported") || text.includes("budget_tokens")))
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
    if (parsed?.error || parsed?.error_message || parsed?.error_type) {
      const msg = parsed?.error?.message || parsed?.error_message || JSON.stringify(parsed.error || parsed);
      throw new DshApiError(msg, { status: Number(parsed?.error?.code) || 502, body: parsed });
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
  let startUsage = {};
  let refusedErr = null;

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
      throw new DshApiError(payload?.error?.message || "Messages stream error", {
        status: Number(payload?.error?.code) || 502,
        body: payload
      });
    }
    if (type === "message_start") {
      if (payload.message?.model) modelName = payload.message.model;
      if (payload.message?.usage) startUsage = payload.message.usage;
    } else if (type === "content_block_start") {
      const blk = payload.content_block;
      if (blk?.type === "text" && blk.text) {
        yield {
          object: "chat.completion.chunk",
          model: modelName,
          choices: [{ index: 0, delta: { content: blk.text }, finish_reason: null }]
        };
      } else if (blk?.type === "thinking") {
        const delta = {};
        if (blk.thinking) delta.reasoning_content = blk.thinking;
        if (typeof blk.signature === "string" && blk.signature) delta.reasoning_signature = blk.signature;
        if (Object.keys(delta).length > 0) {
          yield {
            object: "chat.completion.chunk",
            model: modelName,
            choices: [{ index: 0, delta, finish_reason: null }]
          };
        }
      } else if (blk?.type === "tool_use") {
        toolIdxCounter++;
        blockToToolIndex.set(payload.index, toolIdxCounter);
        const initialInput =
          blk.input && typeof blk.input === "object" && Object.keys(blk.input).length > 0
            ? JSON.stringify(blk.input)
            : "";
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
                    function: { name: blk.name || "", arguments: initialInput }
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
      } else if (d?.type === "signature_delta" && d.signature) {
        yield {
          object: "chat.completion.chunk",
          model: modelName,
          choices: [{ index: 0, delta: { reasoning_signature: d.signature }, finish_reason: null }]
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
      if (stopReason === "refusal") {
        const explanation = payload.delta?.stop_details?.explanation;
        refusedErr = new DshApiError(
          `DeepSeek/Messages menolak menjawab berdasarkan tinjauan keamanan konten${explanation ? `: ${explanation}` : ""}`,
          { status: 400, code: "CONTENT_REFUSED", body: payload }
        );
      }
      const finishReason =
        stopReason === "tool_use"
          ? "tool_calls"
          : stopReason === "max_tokens"
            ? "length"
            : stopReason
              ? "stop"
              : null;
      yield {
        object: "chat.completion.chunk",
        model: modelName,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        ...(payload.usage ? { usage: anthropicUsageToOpenAI({ ...startUsage, ...dropZeroUsage(payload.usage) }) } : {})
      };
    } else if (type === "message_stop") {
      if (refusedErr) throw refusedErr;
      break;
    }
  }
  if (refusedErr) throw refusedErr;
}

async function* streamCodexToOpenAISse(responseBody, signal, fallbackModel) {
  let toolIdxCounter = -1;
  const itemToToolState = new Map();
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

    if (evt.event === "json_fallback" || payload?.object === "response" || Array.isArray(payload?.choices)) {
      const norm = convertCodexJsonToOpenAI(payload, fallbackModel);
      yield* wrapJsonCompletionAsStream(norm);
      break;
    }

    if (type === "error" || type === "response.failed") {
      const errMsg = payload?.error?.message || payload?.response?.error?.message || "Responses stream error";
      throw new DshApiError(errMsg, { status: 502, body: payload });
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
  if (msg.reasoning_content || msg.reasoning_signature) {
    yield {
      object: "chat.completion.chunk",
      model,
      choices: [
        {
          index: 0,
          delta: {
            ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
            ...(msg.reasoning_signature ? { reasoning_signature: msg.reasoning_signature } : {})
          },
          finish_reason: null
        }
      ]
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
// ENDPOINT URL BUILDER PER MODE (`packages/llm/llm-deepseek/src/messages-api.ts`)
// ============================================================

function messagesApiRoot(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl) || "https://api.deepseek.com/anthropic";
  try {
    const pathname = new URL(clean).pathname.replace(/\/+$/, "");
    if (pathname.endsWith("/v1")) return clean;
  } catch (_) {}
  return `${clean}/v1`;
}

function resolveEndpointUrl(baseUrl, apiMode, resource = "chat") {
  const clean = normalizeBaseUrl(baseUrl) || "https://api.deepseek.com/anthropic";
  if (resource === "embeddings") {
    return `${clean}/embeddings`;
  }
  if (apiMode === "anthropic_messages") {
    try {
      const pathname = new URL(clean).pathname.replace(/\/+$/, "");
      if (pathname.endsWith("/messages")) return clean;
    } catch (_) {}
    return `${messagesApiRoot(clean)}/messages`;
  }
  if (apiMode === "codex_responses") {
    return `${clean}/responses`;
  }
  return `${clean}/chat/completions`;
}

// ============================================================
// KELAS DSH CLIENT (DROP-IN MULTI-WIRE CLIENT DEEPSEEK HARNESS)
// ============================================================

class DshClient {
  constructor({
    apiKey = "",
    baseURL = "",
    baseUrl = "",
    apiMode = "auto",
    reasoningEffort = "auto",
    provider = "",
    profile = undefined,
    userId = "",
    defaultHeaders = null,
    timeout = 180_000,
    fetchImpl = null
  } = {}) {
    this.apiKey = String(apiKey || "");
    this.baseURL = normalizeBaseUrl(baseURL || baseUrl);
    this.apiMode = apiMode || "auto";
    this.reasoningEffort = reasoningEffort || "auto";
    this.provider = provider || "";
    this.profile = profile;
    this.userId = userId || "";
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
    return new DshClient({
      apiKey: overrides.apiKey ?? this.apiKey,
      baseURL: overrides.baseURL ?? overrides.baseUrl ?? this.baseURL,
      apiMode: overrides.apiMode ?? this.apiMode,
      reasoningEffort: overrides.reasoningEffort ?? this.reasoningEffort,
      provider: overrides.provider ?? this.provider,
      profile: overrides.profile ?? this.profile,
      userId: overrides.userId ?? this.userId,
      defaultHeaders: { ...(this.defaultHeaders || {}), ...(overrides.defaultHeaders || {}) },
      timeout: overrides.timeout ?? this.timeout,
      fetchImpl: overrides.fetchImpl ?? this._fetch
    });
  }

  async _sendHttp(url, { headers, body, signal, timeoutMs, rejectRedirects = false }) {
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
      const fetchOpts = {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      };
      if (rejectRedirects) {
        fetchOpts.redirect = "error";
      }

      const res = await this._fetch(url, fetchOpts);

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

        const reqId =
          res.headers?.get?.("request-id") ||
          res.headers?.get?.("x-request-id") ||
          res.headers?.get?.("x-deepseek-request-id") ||
          null;

        throw new DshApiError(`${res.status} ${detail}`, {
          status: res.status,
          body: errJson || errText,
          headers: res.headers,
          retryAfterMs: parseRetryAfterMs(res.headers),
          requestId: reqId
        });
      }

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
      throw new DshApiError("BASE_URL belum diatur.", { status: 400, code: "INVALID_REQUEST" });
    }

    const model = params.model || "";
    const stream = Boolean(params.stream);
    const sessionId = reqOpts.sessionId || params._sessionId || "";
    const purpose = reqOpts.purpose || params._purpose || "";
    const sessionType = reqOpts.sessionType || params._sessionType || "";
    const parentSessionId = reqOpts.parentSessionId || params._parentSessionId || "";
    const requestedMode = String(reqOpts.apiMode || params._apiMode || this.apiMode || "auto").trim().toLowerCase();
    const isAutoMode = !EXPLICIT_API_MODES.has(requestedMode);
    let effectiveMode = resolveDshApiMode({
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
      let payload;
      let dynamicBetas = null;

      if (effectiveMode === "anthropic_messages") {
        payload = buildDshAnthropicPayload(params, {
          baseUrl,
          provider: this.provider,
          reasoningEffort: this.reasoningEffort,
          cacheControlUnsupported: verdict.cacheControlUnsupported,
          reasoningUnsupported: verdict.reasoningUnsupported,
          outputConfigUnsupported: verdict.outputConfigUnsupported,
          systemPromptUpdate: reqOpts.systemPromptUpdate || params._systemPromptUpdate || "",
          pluginPackages: reqOpts.pluginPackages
        });
        dynamicBetas = detectAnthropicPayloadBetas(payload);
      } else if (effectiveMode === "codex_responses") {
        payload = buildDshCodexPayload(params, {
          baseUrl,
          sessionId,
          reasoningEffort: this.reasoningEffort,
          reasoningUnsupported: verdict.reasoningUnsupported,
          includeEncryptedUnsupported: verdict.includeEncryptedUnsupported
        });
      } else {
        payload = buildDshChatPayload(params, {
          baseUrl,
          sessionId,
          reasoningEffort: this.reasoningEffort,
          streamOptionsUnsupported: verdict.streamOptionsUnsupported,
          cacheControlUnsupported: verdict.cacheControlUnsupported,
          reasoningUnsupported: verdict.reasoningUnsupported
        });
      }

      const headers = buildDshHeaders({
        baseUrl,
        apiKey: reqOpts.apiKey ?? this.apiKey,
        model,
        apiMode: effectiveMode,
        stream: effectiveMode === "codex_responses" && isOfficialCodexBaseUrl(baseUrl) ? true : stream,
        sessionId,
        purpose,
        sessionType,
        parentSessionId,
        userId: reqOpts.userId || this.userId,
        provider: this.provider,
        profile: reqOpts.profile ?? this.profile,
        betas: dynamicBetas,
        extraHeaders: mergedExtraHeaders
      });

      const url = resolveEndpointUrl(baseUrl, effectiveMode, "chat");
      const timeoutMs = reqOpts.timeout ?? params.timeout ?? this.timeout;
      const res = await this._sendHttp(url, {
        headers,
        body: payload,
        signal: reqOpts.signal,
        timeoutMs,
        rejectRedirects: isOfficialDeepSeekBaseUrl(baseUrl)
      });

      if (stream) {
        const ct = String(res.headers?.get?.("content-type") || "").toLowerCase();
        if (ct.includes("application/json")) {
          const data = await res.json();
          if (data?.error) {
            throw new DshApiError(data.error?.message || JSON.stringify(data.error), {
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
          throw new DshApiError("Response body kosong pada mode streaming.", { status: 502, code: "EMPTY_RESPONSE" });
        }
        if (effectiveMode === "anthropic_messages") {
          return streamAnthropicToOpenAISse(res.body, reqOpts.signal, model);
        }
        if (effectiveMode === "codex_responses") {
          return streamCodexToOpenAISse(res.body, reqOpts.signal, model);
        }
        return streamOpenAIChatSse(res.body, reqOpts.signal);
      }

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
        throw new DshApiError(`Gagal mem-parsing respons JSON dari ${url}: ${trimmedBody.slice(0, 240)}`, {
          status: 502,
          code: "MALFORMED_RESPONSE",
          body: rawBodyText
        });
      }
      if (data?.error) {
        throw new DshApiError(data.error?.message || JSON.stringify(data.error), {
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
        throw new DshApiError(`Router upstream timeout shim: ${ROUTER_TIMEOUT_SHIM}`, { status: 504, body: data });
      }

      return normalized;
    };

    // Self-healing compatibility retries lintas gateway
    for (let compatTry = 0; compatTry < 5; compatTry++) {
      try {
        return await attemptOnce();
      } catch (err) {
        if (isAutoMode && effectiveMode === "chat_completions" && requiresCodexResponsesEndpoint(err)) {
          verdict.forceCodexResponses = true;
          effectiveMode = "codex_responses";
          console.info(`[DSH Wire] Endpoint menonaktifkan /chat/completions; otomatis beralih ke /responses (${baseUrl}).`);
          continue;
        }
        if (effectiveMode === "codex_responses" && !verdict.includeEncryptedUnsupported && rejectsIncludeEncryptedParam(err)) {
          verdict.includeEncryptedUnsupported = true;
          console.info(`[DSH Wire] Endpoint menolak include encrypted_content; mencoba ulang tanpa include (${baseUrl}).`);
          continue;
        }
        if (stream && !verdict.streamOptionsUnsupported && rejectsStreamOptions(err)) {
          verdict.streamOptionsUnsupported = true;
          console.info(`[DSH Wire] Endpoint menolak stream_options; mencoba ulang tanpa stream_options (${baseUrl}).`);
          continue;
        }
        if (!verdict.cacheControlUnsupported && rejectsCacheControl(err)) {
          verdict.cacheControlUnsupported = true;
          console.info(`[DSH Wire] Endpoint menolak cache_control; mencoba ulang tanpa cache_control (${baseUrl}).`);
          continue;
        }
        if (effectiveMode === "anthropic_messages" && !verdict.outputConfigUnsupported && rejectsOutputConfigParam(err)) {
          verdict.outputConfigUnsupported = true;
          console.info(`[DSH Wire] Endpoint menolak output_config; mencoba ulang tanpa output_config (${baseUrl}).`);
          continue;
        }
        if (!verdict.reasoningUnsupported && rejectsReasoningParam(err)) {
          verdict.reasoningUnsupported = true;
          console.info(`[DSH Wire] Endpoint menolak parameter reasoning/thinking; mencoba ulang tanpa reasoning (${baseUrl}).`);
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
      throw new DshApiError("BASE_URL belum diatur untuk embeddings.", { status: 400, code: "INVALID_REQUEST" });
    }
    const embedModel = String(params.model || "").trim();
    const verdict = getRouteVerdict(baseUrl);
    if (embedModel && verdict.unsupportedEmbedModels.has(embedModel)) {
      throw new DshApiError(`Model embedding "${embedModel}" tidak didukung oleh endpoint ${baseUrl}.`, {
        status: 404
      });
    }
    const headers = buildDshHeaders({
      baseUrl,
      apiKey: reqOpts.apiKey ?? this.apiKey,
      model: embedModel,
      apiMode: "chat_completions",
      stream: false,
      sessionId: reqOpts.sessionId || "",
      userId: reqOpts.userId || this.userId,
      provider: this.provider,
      profile: reqOpts.profile ?? this.profile,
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
        timeoutMs: reqOpts.timeout ?? 60_000,
        rejectRedirects: isOfficialDeepSeekBaseUrl(baseUrl)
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

function createDshClient(options = {}) {
  return new DshClient(options);
}

module.exports = {
  DSH_PRODUCT,
  DSH_VERSION,
  DSH_URL,
  DSH_DEFAULT_PROFILE,
  MESSAGES_FILES_BETA,
  MESSAGES_TOOL_CHANGES_BETA,
  DshClient,
  DshApiError,
  createDshClient,
  dshUserAgent,
  attributionHeaders,
  encodeDshProfileToken,
  getOrCreateAnonymousUserId,
  resetAnonymousUserIdCache,
  resolveDshApiMode,
  resolveEndpointUrl,
  messagesApiRoot,
  buildDshHeaders,
  isDeepSeekMessagesRoute,
  isDeepSeekHarnessHeaderEligible,
  sanitizeMessagesForDshWire,
  buildDshChatPayload,
  buildDshAnthropicPayload,
  buildDshCodexPayload,
  anthropicUsageToOpenAI,
  streamAnthropicToOpenAISse,
  convertAnthropicJsonToOpenAI,
  convertCodexJsonToOpenAI,
  isRouterTimeoutShim,
  resetRouteVerdicts
};
