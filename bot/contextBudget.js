/**
 * bot/contextBudget.js — Anggaran konteks berbasis token, disesuaikan dengan context window model aktif.
 *
 * Dipakai untuk:
 *  1. Berapa banyak riwayat chat mentah + transkrip tool giliran lalu yang ikut dikirim tiap giliran (getHistoryBudget).
 *  2. Kapan Mid-Turn Context Compression mulai memadatkan langkah lama (createContextTracker / getMidTurnCompressThresholdChars).
 *
 * Sumber angka token:
 *  - Utama: `usage.prompt_tokens` asli dari respons API (dicatat lewat createContextTracker). Ambang kompresi dihitung
 *    relatif terhadap pengukuran terakhir, jadi hanya pertambahan sejak pengukuran itu yang masih perkiraan.
 *  - Kalibrasi: dari dua pengukuran berurutan, rasio karakter/token model dipelajari (Δkarakter / Δtoken) dan dipakai
 *    untuk perkiraan berikutnya, termasuk anggaran riwayat. Selisih token di luar pesan (skema tools dsb.) juga dipelajari.
 *  - Cadangan: perkiraan dari jumlah karakter (CONTEXT_CHARS_PER_TOKEN, default 3.5) bila API tidak mengirim usage.
 *
 * Context window diambil dari MODEL_CONTEXT_TOKENS bila diisi, selain itu ditebak dari nama model.
 * CONTEXT_MAX_TOKENS membatasi window efektif supaya model 1M token tidak membuat tiap ronde mengirim ratusan ribu token.
 */

const DEFAULT_CONTEXT_TOKENS = 128_000;
const DEFAULT_MAX_EFFECTIVE_TOKENS = 128_000;
const DEFAULT_CHARS_PER_TOKEN = 3.5;
const DEFAULT_COMPRESS_RATIO = 0.7;
const DEFAULT_HISTORY_RATIO = 0.15;
const DEFAULT_TRANSCRIPT_RATIO = 0.2;
const DEFAULT_HISTORY_MAX_MESSAGES = 40;
const DEFAULT_HISTORY_MIN_MESSAGES = 4;

// Batas wajar hasil kalibrasi karakter/token (di luar ini dianggap sampel rusak, mis. gambar base64).
const MIN_CALIBRATED_CPT = 1.5;
const MAX_CALIBRATED_CPT = 8;
// Sampel kalibrasi hanya dipakai jika pertambahan karakternya cukup besar agar tidak berisik.
const MIN_CALIBRATION_DELTA_CHARS = 2000;
const CALIBRATION_EMA_WEIGHT = 0.3;

// Urutan penting: pola lebih spesifik dulu.
const MODEL_CONTEXT_PATTERNS = [
  [/gpt-4\.1/, 1_000_000],
  [/gpt-5/, 400_000],
  [/gpt-4o|gpt-4-turbo/, 128_000],
  [/gpt-4(?!\.|o|-turbo)/, 8_192],
  [/gpt-3\.5/, 16_385],
  [/(^|[^a-z])o[134](-|$)/, 200_000],
  [/claude/, 200_000],
  [/gemini/, 1_000_000],
  [/deepseek/, 128_000],
  [/qwen|kimi|moonshot|glm|llama|mistral|codestral|grok|minimax/, 128_000]
];

function envNumber(name, fallback, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > min ? n : fallback;
}

function modelKey(model) {
  return String(model || "").toLowerCase().trim() || "(default)";
}

/** Context window (token) model; MODEL_CONTEXT_TOKENS menang, lalu "…-32k" di nama model, lalu tabel pola. */
function getModelContextTokens(model = "") {
  const fromEnv = envNumber("MODEL_CONTEXT_TOKENS", 0);
  if (fromEnv > 0) return Math.floor(fromEnv);

  const name = String(model || "").toLowerCase().split("/").pop();
  const sized = name.match(/(?:^|[-_:])(\d{1,4})k(?:$|[-_:])/);
  if (sized) return Number(sized[1]) * 1000;

  for (const [re, tokens] of MODEL_CONTEXT_PATTERNS) {
    if (re.test(name)) return tokens;
  }
  return DEFAULT_CONTEXT_TOKENS;
}

/** Window yang benar-benar dipakai = min(window model, CONTEXT_MAX_TOKENS). */
function getEffectiveContextTokens(model = "") {
  const cap = envNumber("CONTEXT_MAX_TOKENS", DEFAULT_MAX_EFFECTIVE_TOKENS);
  return Math.floor(Math.min(getModelContextTokens(model), cap));
}

// ============================================================
// KALIBRASI DARI USAGE API (per model, di memori proses)
// ============================================================

/** model -> { cpt, overheadTokens, samples } */
const calibrations = new Map();

function getCalibration(model) {
  return calibrations.get(modelKey(model)) || null;
}

function resetCalibrations() {
  calibrations.clear();
}

/**
 * Rasio karakter per token. CONTEXT_CHARS_PER_TOKEN (jika diisi) selalu menang;
 * selain itu hasil kalibrasi model, lalu default 3.5.
 */
function getCharsPerToken(model = "") {
  const fromEnv = envNumber("CONTEXT_CHARS_PER_TOKEN", 0);
  if (fromEnv > 0) return fromEnv;
  return getCalibration(model)?.cpt || DEFAULT_CHARS_PER_TOKEN;
}

function estimateTokensFromChars(chars, model = "") {
  return Math.ceil(Number(chars || 0) / getCharsPerToken(model));
}

/**
 * Mencatat satu pengukuran: `chars` = estimateMessagesChars pesan yang dikirim, `promptTokens` = usage.prompt_tokens.
 * `previous` = pengukuran sebelumnya di giliran yang sama (untuk kalibrasi Δkarakter/Δtoken).
 */
function recordUsageSample(model, { chars, promptTokens }, previous = null) {
  const tokens = Number(promptTokens);
  const c = Number(chars);
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(c) || c <= 0) return getCalibration(model);

  const key = modelKey(model);
  const cal = calibrations.get(key) || { cpt: null, overheadTokens: null, samples: 0 };

  if (previous && Number(previous.promptTokens) > 0) {
    const dChars = c - Number(previous.chars);
    const dTokens = tokens - Number(previous.promptTokens);
    if (dChars >= MIN_CALIBRATION_DELTA_CHARS && dTokens > 0) {
      const sample = dChars / dTokens;
      if (sample >= MIN_CALIBRATED_CPT && sample <= MAX_CALIBRATED_CPT) {
        cal.cpt = cal.cpt ? cal.cpt * (1 - CALIBRATION_EMA_WEIGHT) + sample * CALIBRATION_EMA_WEIGHT : sample;
        cal.samples++;
      }
    }
  }

  // Token di luar teks pesan (skema tools, format pesan): sisa setelah teks dikonversi pakai rasio terbaik saat ini.
  const cpt = cal.cpt || DEFAULT_CHARS_PER_TOKEN;
  const overhead = Math.max(0, tokens - c / cpt);
  cal.overheadTokens = cal.overheadTokens == null ? overhead : cal.overheadTokens * 0.5 + overhead * 0.5;

  calibrations.set(key, cal);
  return cal;
}

function getCompressRatio() {
  return Math.min(0.9, envNumber("MID_TURN_COMPRESS_RATIO", DEFAULT_COMPRESS_RATIO));
}

/**
 * Ambang karakter Mid-Turn Compression tanpa pengukuran giliran ini (pakai overhead hasil kalibrasi bila ada).
 * MID_TURN_COMPRESS_CHARS (angka karakter tetap, perilaku lama) tetap dihormati bila diisi.
 */
function getMidTurnCompressThresholdChars(model = "") {
  const fixed = envNumber("MID_TURN_COMPRESS_CHARS", 0);
  if (fixed > 0) return Math.floor(fixed);
  const targetTokens = getEffectiveContextTokens(model) * getCompressRatio();
  const overhead = getCalibration(model)?.overheadTokens || 0;
  return Math.floor(Math.max(targetTokens * 0.25, targetTokens - overhead) * getCharsPerToken(model));
}

/**
 * Pelacak ukuran konteks untuk satu giliran agent.
 *  - noteRequest(chars) dipanggil tepat sebelum request ke model.
 *  - noteUsage(usage) dipanggil saat respons membawa `usage`.
 *  - thresholdChars() -> ambang karakter (skala estimateMessagesChars) untuk Mid-Turn Compression.
 *  - estimateTokens(chars) -> perkiraan prompt token bila pesan sebesar `chars` dikirim sekarang.
 */
function createContextTracker(initialModel = "") {
  let model = initialModel;
  let pendingChars = null;
  let last = null; // { chars, promptTokens }

  return {
    setModel(m) {
      if (m && m !== model) {
        model = m;
        last = null; // tokenizer & window bisa berbeda; jangan pakai pengukuran model lain
      }
    },
    noteRequest(chars) {
      pendingChars = Number(chars) || 0;
    },
    noteUsage(usage) {
      const promptTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens);
      if (!pendingChars || !Number.isFinite(promptTokens) || promptTokens <= 0) return false;
      const sample = { chars: pendingChars, promptTokens };
      recordUsageSample(model, sample, last);
      last = sample;
      return true;
    },
    get lastMeasurement() {
      return last ? { ...last } : null;
    },
    get model() {
      return model;
    },
    estimateTokens(chars) {
      const cpt = getCharsPerToken(model);
      if (last) return Math.ceil(last.promptTokens + (Number(chars) - last.chars) / cpt);
      return Math.ceil((getCalibration(model)?.overheadTokens || 0) + Number(chars) / cpt);
    },
    thresholdChars() {
      const fixed = envNumber("MID_TURN_COMPRESS_CHARS", 0);
      if (fixed > 0) return Math.floor(fixed);
      if (!last) return getMidTurnCompressThresholdChars(model);
      const targetTokens = getEffectiveContextTokens(model) * getCompressRatio();
      return Math.max(1, Math.floor(last.chars + (targetTokens - last.promptTokens) * getCharsPerToken(model)));
    }
  };
}

/**
 * Anggaran riwayat per giliran:
 *  - maxChars / maxMessages / minMessages: teks pesan user & jawaban final.
 *  - transcriptMaxChars: transkrip tool giliran-giliran lalu (assistant tool_calls + hasil tool).
 */
function getHistoryBudget(model = "") {
  const ratio = Math.min(0.5, envNumber("HISTORY_BUDGET_RATIO", DEFAULT_HISTORY_RATIO));
  const transcriptRatio = Math.min(0.5, envNumber("TRANSCRIPT_BUDGET_RATIO", DEFAULT_TRANSCRIPT_RATIO, { min: -1 }));
  const maxMessages = Math.floor(envNumber("HISTORY_MAX_MESSAGES", DEFAULT_HISTORY_MAX_MESSAGES));
  const minMessages = Math.min(maxMessages, Math.floor(envNumber("HISTORY_MIN_MESSAGES", DEFAULT_HISTORY_MIN_MESSAGES)));
  const windowChars = getEffectiveContextTokens(model) * getCharsPerToken(model);
  return {
    maxChars: Math.floor(windowChars * ratio),
    maxMessages,
    minMessages,
    transcriptMaxChars: Math.max(0, Math.floor(windowChars * transcriptRatio))
  };
}

/** Anggaran riwayat untuk model aktif saat ini (dibaca dari config bot). */
function getTurnHistoryBudget() {
  // require di dalam fungsi agar modul ini tetap murni & bebas siklus require saat diuji.
  const { getConfig } = require("./config");
  return getHistoryBudget(getConfig().model);
}

module.exports = {
  getTurnHistoryBudget,
  getModelContextTokens,
  getEffectiveContextTokens,
  getCharsPerToken,
  estimateTokensFromChars,
  getMidTurnCompressThresholdChars,
  getHistoryBudget,
  createContextTracker,
  recordUsageSample,
  getCalibration,
  resetCalibrations
};
