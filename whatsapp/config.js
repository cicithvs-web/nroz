/**
 * whatsapp/config.js — Konfigurasi terpusat & helper identitas untuk konektor WhatsApp Nroz.
 *
 * Seluruh data runtime disimpan terisolasi di `<ROOT_DIR>/whatsapp-data/<tgUserId>/`.
 */

const path = require("path");
const { ROOT_DIR } = require("../lib/paths");

const WA_DATA_DIR = path.resolve(process.env.WA_DATA_DIR || path.join(ROOT_DIR, "whatsapp-data"));
const WA_SESSIONS_INDEX_FILE = path.join(WA_DATA_DIR, "sessions.json");

const WA_ENABLED = (process.env.WA_ENABLED || "on").toLowerCase() !== "off";
const WA_MAX_SESSIONS = Math.max(1, Number(process.env.WA_MAX_SESSIONS) || 10);
const WA_MAX_CONCURRENT_TURNS = Math.max(1, Number(process.env.WA_MAX_CONCURRENT_TURNS) || 4);

const WA_DEBOUNCE_MS = Math.max(0, Number(process.env.WA_DEBOUNCE_MS) || 4_000);
const WA_MAX_WAIT_MS = Math.max(WA_DEBOUNCE_MS, Number(process.env.WA_MAX_WAIT_MS) || 15_000);

const WA_MAX_MESSAGE_AGE_MS = Math.max(10_000, Number(process.env.WA_MAX_MESSAGE_AGE_MS) || 60_000);
const WA_PROCESSED_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 hari
const WA_PROCESSED_MAX_ITEMS = 5_000;

const WA_RECONNECT_DELAY_MS = Math.max(1_000, Number(process.env.WA_RECONNECT_DELAY_MS) || 5_000);
const WA_MAX_RECONNECT = Math.max(1, Number(process.env.WA_MAX_RECONNECT) || 10);
const WA_LOGIN_TIMEOUT_MS = Math.max(30_000, Number(process.env.WA_LOGIN_TIMEOUT_MS) || 120_000);
const WA_MAX_QR_RETRIES = Math.max(1, Number(process.env.WA_MAX_QR_RETRIES) || 5);
const WA_TYPING_REFRESH_MS = 10_000;

const WA_CHAT_PREFIX = "wa:";

/** Cek apakah chatId milik konektor WhatsApp (format `wa:<tgUserId>:<jid>`). */
function isWhatsAppChatId(chatId) {
  return typeof chatId === "string" && chatId.startsWith(WA_CHAT_PREFIX);
}

/** Bangun chatId standar untuk routing balasan ke WhatsApp. */
function buildWaChatId(tgUserId, jid) {
  return `${WA_CHAT_PREFIX}${String(tgUserId).trim()}:${String(jid).trim()}`;
}

/** Parse `wa:<tgUserId>:<jid>` -> `{ tgUserId, jid }` atau `null`. */
function parseWaChatId(chatId) {
  if (!isWhatsAppChatId(chatId)) return null;
  const rest = chatId.slice(WA_CHAT_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const tgUserId = rest.slice(0, sep).trim();
  const jid = rest.slice(sep + 1).trim();
  if (!tgUserId || !jid) return null;
  return { tgUserId, jid };
}

/** Sanitasi identifier kontak WA (PN digit atau `lid_<digits>`). */
function sanitizeContactKey(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_]/g, "");
  return clean || "unknown";
}

/**
 * Bangun sessionId Nroz yang terisolasi per pemilik Telegram & kontak WA.
 * Contoh: `wa_7368157605_6281234567890`
 * Aman untuk nama folder workspace, container Docker sandbox, & PostgreSQL TEXT.
 */
function buildWaSessionId(tgUserId, contactKey) {
  const safeOwner = String(tgUserId || "").replace(/[^a-zA-Z0-9]/g, "") || "0";
  const safeContact = sanitizeContactKey(contactKey);
  return `wa_${safeOwner}_${safeContact}`;
}

/**
 * Normalisasi input nomor telepon untuk Pairing Code:
 * - Hapus spasi, +, -, (, )
 * - Ubah awalan lokal Indonesia `08...` -> `628...`
 * - Validasi panjang internasional 8..15 digit
 */
function normalizePhone(raw) {
  let digits = String(raw || "").replace(/[^0-9]/g, "");
  if (!digits) return { ok: false, error: "Nomor telepon tidak boleh kosong." };
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("08")) digits = "62" + digits.slice(1);
  if (digits.length < 8 || digits.length > 15) {
    return {
      ok: false,
      error: "Nomor telepon harus 8–15 digit dalam format internasional (contoh: 6281234567890)."
    };
  }
  if (digits.startsWith("0")) {
    return {
      ok: false,
      error: "Gunakan kode negara di depan nomor tanpa 0 atau + (contoh: 6281234567890)."
    };
  }
  return { ok: true, phone: digits };
}

/** Cek apakah JID adalah chat pribadi WhatsApp (bukan grup / broadcast / newsletter). */
function isPrivateJid(jid = "") {
  const s = String(jid || "");
  return s.endsWith("@s.whatsapp.net") || s.endsWith("@lid");
}

function isGroupJid(jid = "") {
  return String(jid || "").endsWith("@g.us");
}

/** Ambil nomor bersih dari JID (`628123456:12@s.whatsapp.net` -> `628123456`). */
function extractPhoneFromJid(jid = "") {
  const s = String(jid || "");
  const left = s.split("@")[0] || "";
  return left.split(":")[0].replace(/[^0-9]/g, "");
}

function getUserDataDir(tgUserId) {
  const safeId = String(tgUserId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) throw new Error("tgUserId tidak valid");
  return path.join(WA_DATA_DIR, safeId);
}

function getUserAuthDir(tgUserId) {
  return path.join(getUserDataDir(tgUserId), "auth_info");
}

function getUserStateFile(tgUserId) {
  return path.join(getUserDataDir(tgUserId), "state.json");
}

function getUserProcessedFile(tgUserId) {
  return path.join(getUserDataDir(tgUserId), "processed_msgs.json");
}

module.exports = {
  WA_DATA_DIR,
  WA_SESSIONS_INDEX_FILE,
  WA_ENABLED,
  WA_MAX_SESSIONS,
  WA_MAX_CONCURRENT_TURNS,
  WA_DEBOUNCE_MS,
  WA_MAX_WAIT_MS,
  WA_MAX_MESSAGE_AGE_MS,
  WA_PROCESSED_TTL_MS,
  WA_PROCESSED_MAX_ITEMS,
  WA_RECONNECT_DELAY_MS,
  WA_MAX_RECONNECT,
  WA_LOGIN_TIMEOUT_MS,
  WA_MAX_QR_RETRIES,
  WA_TYPING_REFRESH_MS,
  WA_CHAT_PREFIX,
  isWhatsAppChatId,
  buildWaChatId,
  parseWaChatId,
  sanitizeContactKey,
  buildWaSessionId,
  normalizePhone,
  isPrivateJid,
  isGroupJid,
  extractPhoneFromJid,
  getUserDataDir,
  getUserAuthDir,
  getUserStateFile,
  getUserProcessedFile
};
