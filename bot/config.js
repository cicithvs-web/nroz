/**
 * bot/config.js — Pengaturan Default (Base URL, API key, Model, Fallback Default)
 *                 + daftar Provider Cadangan berurutan (`/provider add` & `/provider fallback`).
 *
 * Urutan fallback otomatis saat error:
 *   1. Model utama Default (`/setmodel`, pakai `/setbaseurl` + `/setapikey`)
 *   2. Daftar fallback Default (`/setfallback`, tetap pakai `/setbaseurl` + `/setapikey`)
 *   3. Provider cadangan #1 -> semua model di `/provider fallback <nama1>` (pakai URL + key provider #1)
 *   4. Provider cadangan #2 -> semua model di `/provider fallback <nama2>`, dst.
 *
 * Seluruh panggilan keluar menggunakan `lib/dshClient.js` (format kawat DeepSeek Harness,
 * tanpa fingerprint OpenAI Node.js SDK `OpenAI/JS` maupun `X-Stainless-*`).
 *
 * Urutan prioritas: .env < config.json lokal < tabel bot_config di PostgreSQL.
 */

const fs = require("fs");
const path = require("path");
const { createDshClient, resolveDshApiMode } = require("../lib/dshClient");
const { getBotConfig } = require("../dbHelper.js");
const { ROOT_DIR } = require("../lib/paths");

const OWNER_ID = process.env.OWNER_ID ? String(process.env.OWNER_ID).trim() : "7368157605";
const CONFIG_FILE = path.join(ROOT_DIR, "config.json");

// Bot API menolak upload > 50 MB, jadi video di atas ambang ini dikirim sebagai link unduhan.
const TELEGRAM_SEND_MAX_MB = Number(process.env.TELEGRAM_SEND_MAX_MB) || 48;

const VALID_API_MODES = new Set(["auto", "chat_completions", "anthropic_messages", "codex_responses"]);
const VALID_REASONING_EFFORTS = new Set(["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const PROVIDER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_PROVIDER_NAMES = new Set(["default"]);

function normalizeApiMode(raw) {
  const v = String(raw || "auto").trim().toLowerCase();
  return VALID_API_MODES.has(v) ? v : "auto";
}

function normalizeReasoningEffort(raw) {
  const v = String(raw || "auto").trim().toLowerCase();
  if (v === "off" || v === "false") return "none";
  return VALID_REASONING_EFFORTS.has(v) ? v : "auto";
}

function normalizeProviderName(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!PROVIDER_NAME_RE.test(clean) || RESERVED_PROVIDER_NAMES.has(clean)) return null;
  return clean;
}

/**
 * Mengurai string daftar model cadangan (dipisah spasi atau koma) menjadi array nama model unik.
 */
function parseFallbackModels(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = String(item || "").trim();
    if (!clean || /^(off|none|clear|-)$/i.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizeProviderEntry(raw = {}, fallback = {}) {
  return {
    baseUrl: String(raw?.baseUrl ?? raw?.baseURL ?? fallback.baseUrl ?? "").trim().replace(/\/+$/, ""),
    apiKey: String(raw?.apiKey ?? fallback.apiKey ?? "").trim(),
    apiMode: normalizeApiMode(raw?.apiMode ?? fallback.apiMode ?? "auto"),
    reasoningEffort: normalizeReasoningEffort(raw?.reasoningEffort ?? fallback.reasoningEffort ?? "auto"),
    models: parseFallbackModels(raw?.models !== undefined ? raw.models : fallback.models || [])
  };
}

/**
 * Mengurai peta provider cadangan (terpisah dari Default — awal kosong `{}` = 0 provider).
 */
function parseProvidersMap(raw) {
  let obj = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      obj = JSON.parse(raw);
    } catch (_) {
      obj = null;
    }
  }
  const out = {};
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      const name = normalizeProviderName(k);
      if (!name || !v || typeof v !== "object") continue;
      out[name] = normalizeProviderEntry(v);
    }
  }
  return out;
}

function buildDefaultConfig() {
  return {
    apiKey: String(process.env.API_KEY || "").trim(),
    baseUrl: String(process.env.BASE_URL || "").trim().replace(/\/+$/, ""),
    model: String(process.env.MODEL || "").trim(),
    fallbackModels: parseFallbackModels(process.env.FALLBACK_MODEL || ""),
    apiMode: normalizeApiMode(process.env.API_MODE || "auto"),
    reasoningEffort: normalizeReasoningEffort(process.env.REASONING_EFFORT || "auto"),
    providers: parseProvidersMap(process.env.PROVIDERS_JSON || "")
  };
}

function ensureConfigInvariants(cfg) {
  return {
    apiKey: String(cfg.apiKey || "").trim(),
    baseUrl: String(cfg.baseUrl || "").trim().replace(/\/+$/, ""),
    model: String(cfg.model || "").trim(),
    fallbackModels: parseFallbackModels(cfg.fallbackModels),
    apiMode: normalizeApiMode(cfg.apiMode),
    reasoningEffort: normalizeReasoningEffort(cfg.reasoningEffort),
    providers: parseProvidersMap(cfg.providers)
  };
}

let currentConfig = ensureConfigInvariants(buildDefaultConfig());

// Baca dari config.json lokal jika ada (agar langsung siap saat bot start)
try {
  if (fs.existsSync(CONFIG_FILE)) {
    const local = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
    if (local.apiKey !== undefined) currentConfig.apiKey = local.apiKey;
    if (local.baseUrl !== undefined) currentConfig.baseUrl = local.baseUrl;
    if (local.model !== undefined) currentConfig.model = local.model;
    if (local.fallbackModels !== undefined) {
      currentConfig.fallbackModels = parseFallbackModels(local.fallbackModels);
    }
    if (local.apiMode !== undefined) {
      currentConfig.apiMode = normalizeApiMode(local.apiMode);
    }
    if (local.reasoningEffort !== undefined) {
      currentConfig.reasoningEffort = normalizeReasoningEffort(local.reasoningEffort);
    }
    if (local.providers !== undefined) {
      currentConfig.providers = parseProvidersMap(local.providers);
    }
    currentConfig = ensureConfigInvariants(currentConfig);
  }
} catch (e) {
  console.warn("[Config] Gagal membaca config.json lokal:", e.message);
}

// ============================================================
// CLIENT POOL (DEFAULT + PER-PROVIDER CADANGAN)
// ============================================================

const providerClientCache = new Map(); // "__default__" | providerName -> { sig, client }

function buildManagedClient(entry) {
  const c = createDshClient({
    apiKey: entry.apiKey,
    baseURL: entry.baseUrl,
    apiMode: entry.apiMode,
    reasoningEffort: entry.reasoningEffort
  });
  Object.defineProperty(c, "_nrozManagedClient", { value: true, enumerable: false });
  return c;
}

function getClientForProvider(providerName = null) {
  const clean = String(providerName || "").trim().toLowerCase();
  const isDefault = !clean || clean === "default";
  const cacheKey = isDefault ? "__default__" : clean;
  const entry = isDefault
    ? {
        baseUrl: currentConfig.baseUrl,
        apiKey: currentConfig.apiKey,
        apiMode: currentConfig.apiMode,
        reasoningEffort: currentConfig.reasoningEffort
      }
    : currentConfig.providers[clean] || {
        baseUrl: currentConfig.baseUrl,
        apiKey: currentConfig.apiKey,
        apiMode: currentConfig.apiMode,
        reasoningEffort: currentConfig.reasoningEffort
      };

  const sig = JSON.stringify([entry.baseUrl, entry.apiKey, entry.apiMode, entry.reasoningEffort]);
  const cached = providerClientCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.client;
  }
  const nextClient = buildManagedClient(entry);
  providerClientCache.set(cacheKey, { sig, client: nextClient });
  return nextClient;
}

let client = getClientForProvider("default");

function refreshClient() {
  providerClientCache.clear();
  client = getClientForProvider("default");
}

// ============================================================
// PARSER & RESOLVER TARGET (`model` default vs `provider:model`)
// ============================================================

function parseModelSpec(rawSpec, cfg = currentConfig) {
  const spec = String(rawSpec || "").trim();
  const providers = cfg?.providers || {};

  const colonIdx = spec.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = spec.slice(0, colonIdx).trim();
    const rest = spec.slice(colonIdx + 1).trim();
    if (!rawPrefix.includes("/") && rest) {
      const normPrefix = normalizeProviderName(rawPrefix);
      if (normPrefix && providers[normPrefix]) {
        return {
          providerName: normPrefix,
          modelName: rest,
          isDefaultProvider: false,
          rawSpec: spec,
          canonicalSpec: `${normPrefix}:${rest}`
        };
      }
    }
  }

  return {
    providerName: "default",
    modelName: spec,
    isDefaultProvider: true,
    rawSpec: spec,
    canonicalSpec: spec ? `default:${spec}` : ""
  };
}

function resolveModelTarget(rawSpec, cfg = currentConfig) {
  const parsed = parseModelSpec(rawSpec, cfg);
  const entry =
    !parsed.isDefaultProvider && cfg?.providers?.[parsed.providerName]
      ? cfg.providers[parsed.providerName]
      : {
          baseUrl: cfg?.baseUrl || "",
          apiKey: cfg?.apiKey || "",
          apiMode: cfg?.apiMode || "auto",
          reasoningEffort: cfg?.reasoningEffort || "auto"
        };
  return {
    spec: parsed.rawSpec,
    canonicalSpec: parsed.canonicalSpec,
    healthKey: parsed.canonicalSpec || parsed.modelName,
    providerName: parsed.providerName,
    isDefaultProvider: parsed.isDefaultProvider,
    modelName: parsed.modelName,
    baseUrl: entry.baseUrl,
    apiKey: entry.apiKey,
    apiMode: entry.apiMode,
    reasoningEffort: entry.reasoningEffort
  };
}

function getClientForModel(rawSpec, fallbackClient = null) {
  const target = resolveModelTarget(rawSpec, currentConfig);
  // Jika pemanggil (mis. unit test) menyerahkan mock client custom, pertahankan mock tersebut!
  if (fallbackClient && !fallbackClient._nrozManagedClient) {
    return { client: fallbackClient, target };
  }
  return { client: getClientForProvider(target.providerName), target };
}

function formatModelLabel(rawSpec, cfg = currentConfig) {
  const target = resolveModelTarget(rawSpec, cfg);
  if (!target.modelName) return "(belum diatur)";
  return target.isDefaultProvider ? target.modelName : `${target.providerName}:${target.modelName}`;
}

// ============================================================
// PERSISTENSI LOKAL & SINKRONISASI POSTGRESQL
// ============================================================

function saveLocalConfig() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(currentConfig, null, 2), { encoding: "utf-8", mode: 0o600 });
  } catch (e) {
    console.warn("[Config] Gagal menyimpan config.json lokal:", e.message);
  }
}

/** Sinkronisasi dari PostgreSQL saat startup. */
async function syncConfigFromDb() {
  try {
    const remote = await getBotConfig();
    if (remote) {
      if (remote.apiKey) currentConfig.apiKey = remote.apiKey;
      if (remote.baseUrl) currentConfig.baseUrl = remote.baseUrl;
      if (remote.model) currentConfig.model = remote.model;
      if (remote.fallbackModels !== null && remote.fallbackModels !== undefined) {
        currentConfig.fallbackModels = parseFallbackModels(remote.fallbackModels);
      }
      if (remote.apiMode) {
        currentConfig.apiMode = normalizeApiMode(remote.apiMode);
      }
      if (remote.reasoningEffort) {
        currentConfig.reasoningEffort = normalizeReasoningEffort(remote.reasoningEffort);
      }
      if (remote.providers !== null && remote.providers !== undefined) {
        currentConfig.providers = parseProvidersMap(remote.providers);
      }
      currentConfig = ensureConfigInvariants(currentConfig);
      refreshClient();
      saveLocalConfig();
      const fbInfo = currentConfig.fallbackModels?.length
        ? `, Fallback Default: ${currentConfig.fallbackModels.join(" -> ")}`
        : "";
      const provCount = Object.keys(currentConfig.providers || {}).length;
      const provInfo = provCount > 0 ? `, Provider Cadangan: ${provCount}` : "";
      const effMode = resolveDshApiMode(currentConfig);
      console.log(
        `[Config] Pengaturan sinkron dari PostgreSQL (Model: ${currentConfig.model}, Wire: DeepSeekHarness/${effMode}${fbInfo}${provInfo})`
      );
    } else {
      const effMode = resolveDshApiMode(currentConfig);
      console.log(`[Config] Menggunakan pengaturan default (Model: ${currentConfig.model}, Wire: DeepSeekHarness/${effMode})`);
    }
  } catch (err) {
    console.warn("[Config] Gagal sinkronisasi DB saat startup:", err.message);
  }
}

function getConfig() {
  return currentConfig;
}

function getClient() {
  return client;
}

/** Mengubah pengaturan Default (atau daftar providers), refresh client bila perlu, lalu simpan lokal. */
function updateConfig(patch = {}) {
  const next = {
    ...currentConfig,
    providers: { ...currentConfig.providers }
  };

  if (patch.apiKey !== undefined) next.apiKey = String(patch.apiKey || "").trim();
  if (patch.baseUrl !== undefined) next.baseUrl = String(patch.baseUrl || "").trim().replace(/\/+$/, "");
  if (patch.model !== undefined) next.model = String(patch.model || "").trim();
  if (patch.fallbackModels !== undefined) next.fallbackModels = parseFallbackModels(patch.fallbackModels);
  if (patch.apiMode !== undefined) next.apiMode = normalizeApiMode(patch.apiMode);
  if (patch.reasoningEffort !== undefined) next.reasoningEffort = normalizeReasoningEffort(patch.reasoningEffort);
  if (patch.providers !== undefined) next.providers = parseProvidersMap(patch.providers);

  currentConfig = ensureConfigInvariants(next);
  if (
    patch.apiKey !== undefined ||
    patch.baseUrl !== undefined ||
    patch.apiMode !== undefined ||
    patch.reasoningEffort !== undefined ||
    patch.providers !== undefined
  ) {
    refreshClient();
  }
  saveLocalConfig();
  return currentConfig;
}

// ============================================================
// MANAJEMEN PROVIDER CADANGAN (`/provider add`, `/provider fallback`, ...)
// ============================================================

function upsertProvider(rawName, patch = {}) {
  const name = normalizeProviderName(rawName);
  if (!name) {
    throw new Error(
      "Nama provider tidak valid. Gunakan huruf kecil/angka/`_`/`-`, diawali huruf (maks 32 karakter, bukan `default`)."
    );
  }
  const existing = currentConfig.providers[name] || {};
  const merged = normalizeProviderEntry(
    {
      baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl,
      apiKey: patch.apiKey !== undefined ? patch.apiKey : existing.apiKey,
      apiMode: patch.apiMode !== undefined ? patch.apiMode : existing.apiMode,
      reasoningEffort: patch.reasoningEffort !== undefined ? patch.reasoningEffort : existing.reasoningEffort,
      models: patch.models !== undefined ? patch.models : existing.models
    },
    existing
  );
  if (!merged.baseUrl) {
    throw new Error(`Base URL untuk provider '${name}' wajib diisi.`);
  }
  const providers = { ...currentConfig.providers, [name]: merged };
  updateConfig({ providers });
  return { name, provider: currentConfig.providers[name] };
}

function setProviderFallbackModels(rawName, rawModels) {
  const name = normalizeProviderName(rawName);
  if (!name || !currentConfig.providers[name]) {
    throw new Error(`Provider '${rawName}' tidak ditemukan. Tambahkan dulu lewat \`/provider add ${rawName} <baseUrl> <apiKey>\`.`);
  }
  const models = parseFallbackModels(rawModels);
  const res = upsertProvider(name, { models });
  return { name: res.name, models: res.provider.models, provider: res.provider };
}

function removeProvider(rawName) {
  const name = normalizeProviderName(rawName);
  if (!name || !currentConfig.providers[name]) {
    throw new Error(`Provider '${rawName}' tidak ditemukan.`);
  }
  const providers = { ...currentConfig.providers };
  delete providers[name];
  updateConfig({ providers });
  return { removed: name };
}

/**
 * Memindahkan satu provider cadangan ke posisi baru (1-based, atau "top"/"bottom"/"up"/"down").
 * Urutan key di `currentConfig.providers` langsung menentukan urutan kaskade fallback `getModelChain()`.
 */
function moveProviderOrder(rawName, targetPos) {
  const name = normalizeProviderName(rawName);
  const keys = Object.keys(currentConfig.providers || {});
  const fromIdx = name ? keys.indexOf(name) : -1;
  if (fromIdx === -1) {
    throw new Error(`Provider '${rawName}' tidak ditemukan.`);
  }
  if (keys.length <= 1) {
    return { name, fromOrder: 1, toOrder: 1, order: keys };
  }

  const posRaw = String(targetPos ?? "").trim().toLowerCase();
  let toIdx;
  if (posRaw === "top" || posRaw === "first" || posRaw === "atas") {
    toIdx = 0;
  } else if (posRaw === "bottom" || posRaw === "last" || posRaw === "bawah") {
    toIdx = keys.length - 1;
  } else if (posRaw === "up" || posRaw === "naik") {
    toIdx = Math.max(0, fromIdx - 1);
  } else if (posRaw === "down" || posRaw === "turun") {
    toIdx = Math.min(keys.length - 1, fromIdx + 1);
  } else {
    const num = Number(posRaw);
    if (!Number.isInteger(num) || num < 1 || num > keys.length) {
      throw new Error(`Posisi harus angka 1..${keys.length} (atau top/bottom/up/down).`);
    }
    toIdx = num - 1;
  }

  const nextKeys = [...keys];
  const [picked] = nextKeys.splice(fromIdx, 1);
  nextKeys.splice(toIdx, 0, picked);

  const nextProviders = {};
  for (const k of nextKeys) {
    nextProviders[k] = currentConfig.providers[k];
  }
  updateConfig({ providers: nextProviders });
  return {
    name,
    fromOrder: fromIdx + 1,
    toOrder: toIdx + 1,
    order: nextKeys
  };
}

/**
 * Menyusun ulang urutan provider sesuai array nama yang diberikan.
 * Provider lain yang tidak disebut tetap dipertahankan di bagian belakang sesuai urutan sebelumnya.
 */
function reorderProviders(orderedNames = []) {
  const keys = Object.keys(currentConfig.providers || {});
  if (keys.length === 0) {
    throw new Error("Belum ada provider cadangan yang terdaftar.");
  }

  const seen = new Set();
  const front = [];
  for (const raw of orderedNames) {
    const clean = normalizeProviderName(raw);
    if (!clean || !currentConfig.providers[clean]) {
      throw new Error(`Provider '${raw}' tidak ditemukan.`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      front.push(clean);
    }
  }
  if (front.length === 0) {
    throw new Error("Berikan minimal 1 nama provider untuk diurutkan.");
  }

  const nextKeys = [...front, ...keys.filter((k) => !seen.has(k))];
  const nextProviders = {};
  for (const k of nextKeys) {
    nextProviders[k] = currentConfig.providers[k];
  }
  updateConfig({ providers: nextProviders });
  return { order: nextKeys };
}

function listProviders() {
  const now = Date.now();
  return Object.entries(currentConfig.providers || {}).map(([name, entry], idx) => {
    const provCb = providerCooldownState.get(name);
    const cooldownSec = provCb && provCb.openUntil > now ? Math.ceil((provCb.openUntil - now) / 1000) : 0;
    return {
      order: idx + 1,
      name,
      baseUrl: entry.baseUrl,
      apiKeyMasked: maskKey(entry.apiKey),
      apiMode: entry.apiMode,
      resolvedApiMode: resolveDshApiMode({
        baseUrl: entry.baseUrl,
        apiMode: entry.apiMode,
        model: entry.models?.[0] || currentConfig.model
      }),
      reasoningEffort: entry.reasoningEffort,
      models: [...(entry.models || [])],
      healthy: cooldownSec === 0,
      cooldownSec
    };
  });
}

function resetConfig() {
  currentConfig = ensureConfigInvariants(buildDefaultConfig());
  clearModelHealthState();
  refreshClient();
  saveLocalConfig();
  return currentConfig;
}

function maskKey(key) {
  if (!key) return "(belum diatur)";
  if (key.length <= 10) return "********";
  return key.slice(0, 7) + "..." + key.slice(-4);
}

function isOwner(msgOrUserId) {
  if (msgOrUserId === null || msgOrUserId === undefined) return false;
  const senderId =
    typeof msgOrUserId === "object"
      ? String(msgOrUserId.from?.id || "")
      : String(msgOrUserId);
  return Boolean(OWNER_ID) && senderId === OWNER_ID;
}

// ============================================================
// CIRCUIT BREAKER PER TARGET (`provider:model`) & PER PROVIDER
// ============================================================

const modelCooldownState = new Map(); // healthKey -> { failures, openUntil, openedCount }
const providerCooldownState = new Map(); // "default" | providerName -> { failures, openUntil, openedCount }
const MODEL_CB_THRESHOLD = Number(process.env.CIRCUIT_FAILURE_THRESHOLD) || 2;
const MODEL_CB_BASE_MS = Number(process.env.CIRCUIT_BASE_COOLDOWN_MS) || 30_000;
const MODEL_CB_MAX_MS = Number(process.env.CIRCUIT_MAX_COOLDOWN_MS) || 300_000;

function clearModelHealthState() {
  modelCooldownState.clear();
  providerCooldownState.clear();
}

function recordModelSuccess(spec) {
  if (!spec) return;
  const target = resolveModelTarget(spec);
  modelCooldownState.delete(target.healthKey);
  modelCooldownState.delete(String(spec).trim());
  providerCooldownState.delete(target.providerName);
}

function recordModelFailure(spec, err) {
  const raw = String(spec || "").trim();
  if (!raw) return;
  const target = resolveModelTarget(raw);
  const key = target.healthKey || raw;
  const st = modelCooldownState.get(key) || { failures: 0, openUntil: 0, openedCount: 0 };
  st.failures += 1;
  const status = Number(err?.status || err?.statusCode || 0);
  const msg = String(err?.message || err || "");
  if (status === 401 || status === 402 || status === 404 || st.failures >= MODEL_CB_THRESHOLD) {
    st.openedCount += 1;
    const retryAfter = Number(err?.retryAfterMs || 0);
    const exp = Math.min(MODEL_CB_MAX_MS, MODEL_CB_BASE_MS * Math.pow(2, st.openedCount - 1));
    st.openUntil = Date.now() + Math.max(retryAfter, exp);
  }
  modelCooldownState.set(key, st);

  const isProviderFatal =
    status === 401 ||
    status === 402 ||
    /ECONNREFUSED|ENOTFOUND|ERR_TLS|invalid api key|insufficient.*quota|insufficient.*balance/i.test(msg);
  if (isProviderFatal && target.providerName) {
    const pSt = providerCooldownState.get(target.providerName) || { failures: 0, openUntil: 0, openedCount: 0 };
    pSt.failures += 1;
    pSt.openedCount += 1;
    const exp = Math.min(MODEL_CB_MAX_MS, MODEL_CB_BASE_MS * Math.pow(2, pSt.openedCount - 1));
    pSt.openUntil = Date.now() + exp;
    providerCooldownState.set(target.providerName, pSt);
  }
}

function sortByModelHealth(specs) {
  const now = Date.now();
  const healthy = [];
  const cooling = [];
  for (const s of specs) {
    const target = resolveModelTarget(s);
    const mSt = modelCooldownState.get(target.healthKey) || modelCooldownState.get(s);
    const pSt = providerCooldownState.get(target.providerName);
    const openUntil = Math.max(mSt?.openUntil || 0, pSt?.openUntil || 0);
    if (openUntil > now) cooling.push({ s, until: openUntil });
    else healthy.push(s);
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooling.map((x) => x.s)];
}

function isTransientApiError(err) {
  if (err?.code === "STREAM_STALL" || err?.isTransient) return true;
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  const msg = String(err?.message || err || "");
  return /timed?\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|rate limit|overloaded|Connect timeout|\b(502|503|504|520|522|524)\b/i.test(
    msg
  );
}

/**
 * Menyusun rantai prioritas model secara berurutan:
 *   1. Model Utama Default (`/setmodel`)
 *   2. Semua Fallback Default (`/setfallback`)
 *   3. Provider Cadangan #1 -> semua model di `/provider fallback <prov1>`
 *   4. Provider Cadangan #2 -> semua model di `/provider fallback <prov2>`, dst.
 */
function getModelChain(preferredModel = "") {
  const defaultFallbacks =
    currentConfig.fallbackModels && currentConfig.fallbackModels.length > 0
      ? currentConfig.fallbackModels
      : parseFallbackModels(process.env.FALLBACK_MODEL || "");
  const primary = String(currentConfig.model || process.env.MODEL || "").trim();

  // Provider cadangan berurutan sesuai urutan `/provider add`
  const providerFallbackSpecs = [];
  for (const [provName, provEntry] of Object.entries(currentConfig.providers || {})) {
    for (const m of provEntry.models || []) {
      providerFallbackSpecs.push(`${provName}:${m}`);
    }
  }

  const baseList = [];
  const seenCanon = new Set();
  for (const m of [primary, ...defaultFallbacks, ...providerFallbackSpecs]) {
    if (!m) continue;
    const canon = resolveModelTarget(m).canonicalSpec || m;
    if (!seenCanon.has(canon)) {
      seenCanon.add(canon);
      baseList.push(m);
    }
  }

  const pref = String(preferredModel || "").trim();
  let ordered = baseList;
  if (pref) {
    const prefCanon = resolveModelTarget(pref).canonicalSpec || pref;
    const idx = baseList.findIndex((item) => item === pref || resolveModelTarget(item).canonicalSpec === prefCanon);
    if (idx === -1) ordered = [pref, ...baseList];
    else if (idx > 0) ordered = [...baseList.slice(idx), ...baseList.slice(0, idx)];
  }
  return sortByModelHealth(ordered);
}

/**
 * Memanggil client.chat.completions.create dengan Exponential Backoff Auto-Retry
 * serta kaskade Default -> Fallback Default -> Provider #1 -> Provider #2 -> ...
 */
async function createChatCompletionWithRetry(
  activeClient,
  params,
  { maxAttempts = 3, baseDelayMs = 1500, label = "AI", reqOpts = {} } = {}
) {
  let lastErr;
  const hasReqOpts = reqOpts && Object.keys(reqOpts).length > 0;

  const chain = getModelChain(params.model);
  if (chain.length === 0 && params.model) chain.push(params.model);

  for (let mIdx = 0; mIdx < chain.length; mIdx++) {
    const candidateSpec = chain[mIdx];
    const { client: candidateClient, target } = getClientForModel(candidateSpec, activeClient);
    const attemptsForModel = mIdx === 0 ? maxAttempts : Math.min(2, maxAttempts);
    const invoke = (callParams) =>
      hasReqOpts
        ? candidateClient.chat.completions.create(callParams, reqOpts)
        : candidateClient.chat.completions.create(callParams);

    if (mIdx > 0) {
      console.warn(
        `[${label} Fallback ${mIdx}/${chain.length - 1}] Beralih ke '${formatModelLabel(candidateSpec)}' (sebelumnya gagal: ${lastErr?.message})...`
      );
    }

    for (let attempt = 1; attempt <= attemptsForModel; attempt++) {
      if (reqOpts?.signal?.aborted) {
        const abortErr = reqOpts.signal.reason instanceof Error
          ? reqOpts.signal.reason
          : Object.assign(new Error("Request aborted"), { name: "AbortError" });
        throw abortErr;
      }
      try {
        const res = await invoke({ ...params, model: target.modelName });
        recordModelSuccess(candidateSpec);
        if (res && typeof res === "object") {
          res._usedModel = candidateSpec;
          res._usedProvider = target.providerName;
        }
        if (mIdx > 0) {
          console.log(`[${label} Fallback] ✅ Berhasil dijawab menggunakan '${formatModelLabel(candidateSpec)}'.`);
        }
        return res;
      } catch (err) {
        if (reqOpts?.signal?.aborted || err?.name === "AbortError") {
          throw err;
        }
        lastErr = err;
        if (attempt < attemptsForModel && isTransientApiError(err)) {
          const retryHeaderWait = Number(err?.retryAfterMs || 0);
          const waitMs = retryHeaderWait > 0 ? retryHeaderWait : baseDelayMs * Math.pow(2, attempt - 1);
          console.warn(
            `[${label} Retry ${formatModelLabel(candidateSpec)}] Percobaan ${attempt}/${attemptsForModel} gagal (${err.message}); ulang dalam ${waitMs}ms...`
          );
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        recordModelFailure(candidateSpec, err);
        break;
      }
    }
  }

  throw lastErr;
}

module.exports = {
  OWNER_ID,
  TELEGRAM_SEND_MAX_MB,
  VALID_API_MODES,
  VALID_REASONING_EFFORTS,
  PROVIDER_NAME_RE,
  normalizeApiMode,
  normalizeReasoningEffort,
  normalizeProviderName,
  normalizeProviderEntry,
  parseProvidersMap,
  parseModelSpec,
  resolveModelTarget,
  formatModelLabel,
  getConfig,
  getClient,
  getClientForProvider,
  getClientForModel,
  listProviders,
  upsertProvider,
  setProviderFallbackModels,
  removeProvider,
  moveProviderOrder,
  reorderProviders,
  updateConfig,
  resetConfig,
  syncConfigFromDb,
  maskKey,
  isOwner,
  parseFallbackModels,
  getModelChain,
  isTransientApiError,
  recordModelSuccess,
  recordModelFailure,
  clearModelHealthState,
  createChatCompletionWithRetry
};
