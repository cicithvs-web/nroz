/**
 * bot/config.js — Pengaturan model/Base URL/API key/API Mode dan client DeepSeek Harness aktif.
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

function normalizeApiMode(raw) {
  const v = String(raw || "auto").trim().toLowerCase();
  return VALID_API_MODES.has(v) ? v : "auto";
}

function normalizeReasoningEffort(raw) {
  const v = String(raw || "auto").trim().toLowerCase();
  if (v === "off" || v === "false") return "none";
  return VALID_REASONING_EFFORTS.has(v) ? v : "auto";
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

const defaultConfig = {
  apiKey: process.env.API_KEY || "",
  baseUrl: (process.env.BASE_URL || "").replace(/\/+$/, ""),
  model: process.env.MODEL || "",
  fallbackModels: parseFallbackModels(process.env.FALLBACK_MODEL || ""),
  apiMode: normalizeApiMode(process.env.API_MODE || "auto"),
  reasoningEffort: normalizeReasoningEffort(process.env.REASONING_EFFORT || "auto")
};

let currentConfig = { ...defaultConfig, fallbackModels: [...defaultConfig.fallbackModels] };

// Baca dari config.json lokal jika ada (agar langsung siap saat bot start)
try {
  if (fs.existsSync(CONFIG_FILE)) {
    const local = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
    if (local.apiKey) currentConfig.apiKey = local.apiKey;
    if (local.baseUrl) currentConfig.baseUrl = local.baseUrl.replace(/\/+$/, "");
    if (local.model) currentConfig.model = local.model;
    if (local.fallbackModels !== undefined) {
      currentConfig.fallbackModels = parseFallbackModels(local.fallbackModels);
    }
    if (local.apiMode !== undefined) {
      currentConfig.apiMode = normalizeApiMode(local.apiMode);
    }
    if (local.reasoningEffort !== undefined) {
      currentConfig.reasoningEffort = normalizeReasoningEffort(local.reasoningEffort);
    }
  }
} catch (e) {
  console.warn("[Config] Gagal membaca config.json lokal:", e.message);
}

function buildActiveClient() {
  return createDshClient({
    apiKey: currentConfig.apiKey,
    baseURL: currentConfig.baseUrl,
    apiMode: currentConfig.apiMode,
    reasoningEffort: currentConfig.reasoningEffort
  });
}

let client = buildActiveClient();

function refreshClient() {
  client = buildActiveClient();
}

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
      if (remote.baseUrl) currentConfig.baseUrl = remote.baseUrl.replace(/\/+$/, "");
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
      refreshClient();
      saveLocalConfig();
      const fbInfo = currentConfig.fallbackModels?.length
        ? `, Fallback: ${currentConfig.fallbackModels.join(" -> ")}`
        : "";
      const effMode = resolveDshApiMode(currentConfig);
      console.log(
        `[Config] Pengaturan sinkron dari PostgreSQL (Model: ${currentConfig.model}, Wire: DeepSeekHarness/${effMode}${fbInfo})`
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

/** Mengubah sebagian pengaturan, membuat ulang client DeepSeek Harness bila perlu, lalu menyimpan lokal. */
function updateConfig(patch) {
  const normalized = { ...patch };
  if (normalized.fallbackModels !== undefined) {
    normalized.fallbackModels = parseFallbackModels(normalized.fallbackModels);
  }
  if (normalized.apiMode !== undefined) {
    normalized.apiMode = normalizeApiMode(normalized.apiMode);
  }
  if (normalized.reasoningEffort !== undefined) {
    normalized.reasoningEffort = normalizeReasoningEffort(normalized.reasoningEffort);
  }
  if (normalized.baseUrl !== undefined) {
    normalized.baseUrl = String(normalized.baseUrl || "").replace(/\/+$/, "");
  }
  currentConfig = { ...currentConfig, ...normalized };
  if (
    patch.apiKey !== undefined ||
    patch.baseUrl !== undefined ||
    patch.apiMode !== undefined ||
    patch.reasoningEffort !== undefined
  ) {
    refreshClient();
  }
  saveLocalConfig();
  return currentConfig;
}

function resetConfig() {
  currentConfig = {
    ...defaultConfig,
    fallbackModels: parseFallbackModels(process.env.FALLBACK_MODEL || ""),
    apiMode: normalizeApiMode(process.env.API_MODE || "auto"),
    reasoningEffort: normalizeReasoningEffort(process.env.REASONING_EFFORT || "auto")
  };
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

/**
 * Deteksi apakah error API LLM bersifat sementara (timeout, jaringan putus, 429, 5xx, shim router)
 * sehingga layak di-retry secara otomatis.
 */
// Cooldown ringan per model agar giliran baru tidak terus menembak model yang sedang down
const modelCooldownState = new Map(); // model -> { failures, openUntil, openedCount }
const MODEL_CB_THRESHOLD = Number(process.env.CIRCUIT_FAILURE_THRESHOLD) || 2;
const MODEL_CB_BASE_MS = Number(process.env.CIRCUIT_BASE_COOLDOWN_MS) || 30_000;
const MODEL_CB_MAX_MS = Number(process.env.CIRCUIT_MAX_COOLDOWN_MS) || 300_000;

function recordModelSuccess(modelName) {
  if (!modelName) return;
  modelCooldownState.delete(String(modelName).trim());
}

function recordModelFailure(modelName, err) {
  const key = String(modelName || "").trim();
  if (!key) return;
  const st = modelCooldownState.get(key) || { failures: 0, openUntil: 0, openedCount: 0 };
  st.failures += 1;
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 401 || status === 402 || status === 404 || st.failures >= MODEL_CB_THRESHOLD) {
    st.openedCount += 1;
    const retryAfter = Number(err?.retryAfterMs || 0);
    const exp = Math.min(MODEL_CB_MAX_MS, MODEL_CB_BASE_MS * Math.pow(2, st.openedCount - 1));
    st.openUntil = Date.now() + Math.max(retryAfter, exp);
  }
  modelCooldownState.set(key, st);
}

function sortByModelHealth(models) {
  const now = Date.now();
  const healthy = [];
  const cooling = [];
  for (const m of models) {
    const st = modelCooldownState.get(m);
    if (st && st.openUntil > now) cooling.push({ m, until: st.openUntil });
    else healthy.push(m);
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooling.map((x) => x.m)];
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
 * Menyusun rantai prioritas model `[utama, fallback1, fallback2, ...]`.
 * Jika `preferredModel` sedang aktif (misal sudah pindah ke fallback1 di ronde sebelumnya),
 * rantai dimulai dari `preferredModel` lalu maju ke `fallback2, fallback3, ...` agar tidak
 * membuang waktu menembak ulang model utama yang sedang down!
 */
function getModelChain(preferredModel = "") {
  const configuredFallbacks =
    currentConfig.fallbackModels && currentConfig.fallbackModels.length > 0
      ? currentConfig.fallbackModels
      : parseFallbackModels(process.env.FALLBACK_MODEL || "");
  const primary = String(currentConfig.model || process.env.MODEL || "").trim();

  const baseList = [];
  for (const m of [primary, ...configuredFallbacks]) {
    if (m && !baseList.includes(m)) baseList.push(m);
  }

  const pref = String(preferredModel || "").trim();
  let ordered = baseList;
  if (pref) {
    const idx = baseList.indexOf(pref);
    if (idx === -1) ordered = [pref, ...baseList];
    else if (idx > 0) ordered = [...baseList.slice(idx), ...baseList.slice(0, idx)];
  }
  return sortByModelHealth(ordered);
}

/**
 * Memanggil client.chat.completions.create dengan Exponential Backoff Auto-Retry
 * serta kaskade multi-fallback berantai (`utama -> fallback 1 -> fallback 2 -> ...`).
 * Menyematkan properti `_usedModel` pada hasil agar pemanggil tahu persis model mana yang berhasil menjawab!
 */
async function createChatCompletionWithRetry(
  activeClient,
  params,
  { maxAttempts = 3, baseDelayMs = 1500, label = "AI", reqOpts = {} } = {}
) {
  let lastErr;
  const hasReqOpts = reqOpts && Object.keys(reqOpts).length > 0;
  const invoke = (callParams) =>
    hasReqOpts
      ? activeClient.chat.completions.create(callParams, reqOpts)
      : activeClient.chat.completions.create(callParams);

  const chain = getModelChain(params.model);
  if (chain.length === 0 && params.model) chain.push(params.model);

  for (let mIdx = 0; mIdx < chain.length; mIdx++) {
    const candidateModel = chain[mIdx];
    const attemptsForModel = mIdx === 0 ? maxAttempts : Math.min(2, maxAttempts);

    if (mIdx > 0) {
      console.warn(
        `[${label} Fallback ${mIdx}/${chain.length - 1}] Beralih ke model cadangan '${candidateModel}' (sebelumnya gagal: ${lastErr?.message})...`
      );
    }

    for (let attempt = 1; attempt <= attemptsForModel; attempt++) {
      try {
        const res = await invoke({ ...params, model: candidateModel });
        recordModelSuccess(candidateModel);
        if (res && typeof res === "object") {
          res._usedModel = candidateModel;
        }
        if (mIdx > 0) {
          console.log(`[${label} Fallback] ✅ Berhasil dijawab menggunakan '${candidateModel}'.`);
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < attemptsForModel && isTransientApiError(err)) {
          const retryHeaderWait = Number(err?.retryAfterMs || 0);
          const waitMs = retryHeaderWait > 0 ? retryHeaderWait : baseDelayMs * Math.pow(2, attempt - 1);
          console.warn(
            `[${label} Retry ${candidateModel}] Percobaan ${attempt}/${attemptsForModel} gagal (${err.message}); ulang dalam ${waitMs}ms...`
          );
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        recordModelFailure(candidateModel, err);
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
  normalizeApiMode,
  normalizeReasoningEffort,
  getConfig,
  getClient,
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
  createChatCompletionWithRetry
};
