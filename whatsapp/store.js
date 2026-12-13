/**
 * whatsapp/store.js — Persistensi state WA multi-sesi, anti-duplikat persisten,
 * sent-message cache (untuk Baileys getMessage retry & anti-echo), dan pemetaan LID -> PN.
 */

const fs = require("fs");
const path = require("path");
const { writeJsonAtomic, readJsonSafe } = require("../lib/atomicFile");
const {
  WA_DATA_DIR,
  WA_SESSIONS_INDEX_FILE,
  WA_PROCESSED_TTL_MS,
  WA_PROCESSED_MAX_ITEMS,
  getUserStateFile,
  getUserProcessedFile,
  getUserAuthDir,
  extractPhoneFromJid,
  buildWaSessionId
} = require("./config");

const SENT_CACHE_MAX = 1_000;
const SENT_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 jam

// ============================================================
// INDEX SESI GLOBAL (untuk auto-restore saat bot restart)
// ============================================================

function ensureDataDir() {
  fs.mkdirSync(WA_DATA_DIR, { recursive: true });
}

function loadSessionIndex() {
  const raw = readJsonSafe(WA_SESSIONS_INDEX_FILE, { users: [] });
  if (!raw || !Array.isArray(raw.users)) return [];
  return [...new Set(raw.users.map((u) => String(u).trim()).filter(Boolean))];
}

function saveSessionIndex(users) {
  ensureDataDir();
  const unique = [...new Set(users.map((u) => String(u).trim()).filter(Boolean))];
  writeJsonAtomic(WA_SESSIONS_INDEX_FILE, { users: unique, updatedAt: Date.now() });
}

function registerSessionInIndex(tgUserId) {
  const id = String(tgUserId).trim();
  if (!id) return;
  const users = loadSessionIndex();
  if (!users.includes(id)) {
    users.push(id);
    saveSessionIndex(users);
  }
}

function unregisterSessionFromIndex(tgUserId) {
  const id = String(tgUserId).trim();
  const users = loadSessionIndex().filter((u) => u !== id);
  saveSessionIndex(users);
}

function hasSavedAuth(tgUserId) {
  try {
    return fs.existsSync(path.join(getUserAuthDir(tgUserId), "creds.json"));
  } catch (_) {
    return false;
  }
}

// ============================================================
// STATE PER USER TELEGRAM (whatsapp-data/<tgUserId>/state.json)
// ============================================================

const DEFAULT_USER_STATE = () => ({
  aiEnabled: false,       // default OFF saat baru login demi keamanan nomor pribadi
  richUi: true,           // AI Rich Response Baileys v7 (code block + tabel responsif)
  selfChatEnabled: false, // chat "Message yourself" default OFF, bisa di-toggle di /whatsapp
  phone: "",
  mutedContacts: {},      // contactKey -> true
  lidToPn: {},            // lidDigits -> pnDigits
  contacts: {},           // contactKey -> { name, replyJid, sessionId, lastActiveAt, msgCount }
  updatedAt: 0
});

const userStates = new Map(); // tgUserId -> state object

function loadUserState(tgUserId) {
  const id = String(tgUserId);
  if (userStates.has(id)) return userStates.get(id);

  const saved = readJsonSafe(getUserStateFile(id), null);
  const state = {
    ...DEFAULT_USER_STATE(),
    ...(saved && typeof saved === "object" ? saved : {})
  };
  if (!state.mutedContacts || typeof state.mutedContacts !== "object") state.mutedContacts = {};
  if (!state.lidToPn || typeof state.lidToPn !== "object") state.lidToPn = {};
  if (!state.contacts || typeof state.contacts !== "object") state.contacts = {};
  userStates.set(id, state);
  return state;
}

function saveUserState(tgUserId) {
  const id = String(tgUserId);
  const state = loadUserState(id);
  state.updatedAt = Date.now();
  try {
    writeJsonAtomic(getUserStateFile(id), state);
  } catch (err) {
    console.error(`[WhatsApp Store] Gagal simpan state user ${id}:`, err.message);
  }
}

function updateUserState(tgUserId, patch) {
  const state = loadUserState(tgUserId);
  Object.assign(state, patch);
  saveUserState(tgUserId);
  return state;
}

function isContactMuted(tgUserId, contactKey) {
  const state = loadUserState(tgUserId);
  return Boolean(state.mutedContacts[contactKey]);
}

function setContactMuted(tgUserId, contactKey, muted) {
  const state = loadUserState(tgUserId);
  if (muted) state.mutedContacts[contactKey] = true;
  else delete state.mutedContacts[contactKey];
  saveUserState(tgUserId);
}

function recordContactActivity(tgUserId, { contactKey, replyJid, name }) {
  const state = loadUserState(tgUserId);
  const prev = state.contacts[contactKey] || {};
  const sessionId = buildWaSessionId(tgUserId, contactKey);
  state.contacts[contactKey] = {
    name: (name && String(name).trim()) || prev.name || contactKey,
    replyJid: replyJid || prev.replyJid || `${contactKey}@s.whatsapp.net`,
    sessionId,
    lastActiveAt: Date.now(),
    msgCount: (prev.msgCount || 0) + 1
  };
  // Batasi maksimal 300 kontak tersimpan di metadata agar state.json tetap ramping
  const keys = Object.keys(state.contacts);
  if (keys.length > 300) {
    keys
      .sort((a, b) => (state.contacts[a].lastActiveAt || 0) - (state.contacts[b].lastActiveAt || 0))
      .slice(0, keys.length - 300)
      .forEach((k) => delete state.contacts[k]);
  }
  saveUserState(tgUserId);
  return state.contacts[contactKey];
}

function listContacts(tgUserId) {
  const state = loadUserState(tgUserId);
  return Object.entries(state.contacts)
    .map(([contactKey, info]) => ({
      contactKey,
      ...info,
      muted: Boolean(state.mutedContacts[contactKey])
    }))
    .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
}

function getContact(tgUserId, contactKey) {
  const state = loadUserState(tgUserId);
  const info = state.contacts[contactKey];
  if (!info) return null;
  return {
    contactKey,
    ...info,
    muted: Boolean(state.mutedContacts[contactKey])
  };
}

// ============================================================
// PEMETAAN LID -> PN (agar 1 kontak tidak terpecah jadi 2 sesi)
// ============================================================

function rememberLidMapping(tgUserId, lidJid, pnJid) {
  const lid = extractPhoneFromJid(lidJid);
  const pn = extractPhoneFromJid(pnJid);
  if (!lid || !pn || !String(lidJid).endsWith("@lid") || !String(pnJid).endsWith("@s.whatsapp.net")) return;
  const state = loadUserState(tgUserId);
  if (state.lidToPn[lid] !== pn) {
    state.lidToPn[lid] = pn;
    saveUserState(tgUserId);
  }
}

/**
 * Menentukan kunci kontak kanonik (PN digit jika tersedia, fallback `lid_<digits>`).
 * Mengembalikan `{ contactKey, replyJid, sessionId }`.
 */
async function resolveCanonicalContact(tgUserId, sock, msg) {
  const remoteJid = String(msg?.key?.remoteJid || "");
  const remoteJidAlt = String(msg?.key?.remoteJidAlt || "");

  if (remoteJid.endsWith("@lid") && remoteJidAlt.endsWith("@s.whatsapp.net")) {
    rememberLidMapping(tgUserId, remoteJid, remoteJidAlt);
    const pn = extractPhoneFromJid(remoteJidAlt);
    return {
      contactKey: pn,
      replyJid: remoteJid,
      sessionId: buildWaSessionId(tgUserId, pn)
    };
  }

  if (remoteJid.endsWith("@s.whatsapp.net")) {
    if (remoteJidAlt.endsWith("@lid")) {
      rememberLidMapping(tgUserId, remoteJidAlt, remoteJid);
    }
    const pn = extractPhoneFromJid(remoteJid);
    return {
      contactKey: pn,
      replyJid: remoteJid,
      sessionId: buildWaSessionId(tgUserId, pn)
    };
  }

  if (remoteJid.endsWith("@lid")) {
    const lidDigits = extractPhoneFromJid(remoteJid);
    const state = loadUserState(tgUserId);
    if (state.lidToPn[lidDigits]) {
      const pn = state.lidToPn[lidDigits];
      return {
        contactKey: pn,
        replyJid: remoteJid,
        sessionId: buildWaSessionId(tgUserId, pn)
      };
    }

    // Coba lookup dari Baileys v7 signalRepository.lidMapping jika tersedia
    try {
      const getPn = sock?.signalRepository?.lidMapping?.getPNForLID;
      if (typeof getPn === "function") {
        const pnJid = await getPn.call(sock.signalRepository.lidMapping, remoteJid);
        if (pnJid && String(pnJid).includes("@")) {
          const normPnJid = String(pnJid).includes("@s.whatsapp.net")
            ? String(pnJid)
            : `${extractPhoneFromJid(pnJid)}@s.whatsapp.net`;
          rememberLidMapping(tgUserId, remoteJid, normPnJid);
          const pn = extractPhoneFromJid(normPnJid);
          if (pn) {
            return {
              contactKey: pn,
              replyJid: remoteJid,
              sessionId: buildWaSessionId(tgUserId, pn)
            };
          }
        }
      }
    } catch (_) {}

    const lidKey = `lid_${lidDigits || "unknown"}`;
    return {
      contactKey: lidKey,
      replyJid: remoteJid,
      sessionId: buildWaSessionId(tgUserId, lidKey)
    };
  }

  const fallback = extractPhoneFromJid(remoteJid) || "unknown";
  return {
    contactKey: fallback,
    replyJid: remoteJid,
    sessionId: buildWaSessionId(tgUserId, fallback)
  };
}

// ============================================================
// ANTI-DUPLIKAT PERSISTEN (processed_msgs.json, TTL 7 hari, maks 5000)
// ============================================================

const processedByUser = new Map(); // tgUserId -> Map<msgId, firstSeenMs>
const persistTimers = new Map();   // tgUserId -> Timeout

function getProcessedMap(tgUserId) {
  const id = String(tgUserId);
  if (processedByUser.has(id)) return processedByUser.get(id);

  const map = new Map();
  const raw = readJsonSafe(getUserProcessedFile(id), null);
  const now = Date.now();
  if (raw && typeof raw === "object") {
    for (const [msgId, ts] of Object.entries(raw)) {
      if (typeof ts === "number" && now - ts < WA_PROCESSED_TTL_MS) {
        map.set(msgId, ts);
      }
    }
  }
  processedByUser.set(id, map);
  return map;
}

function flushProcessedMsgs(tgUserId) {
  const id = String(tgUserId);
  const timer = persistTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    persistTimers.delete(id);
  }
  const map = processedByUser.get(id);
  if (!map) return;
  try {
    writeJsonAtomic(getUserProcessedFile(id), Object.fromEntries(map));
  } catch (err) {
    console.warn(`[WhatsApp Store] Gagal flush processed_msgs user ${id}:`, err.message);
  }
}

function flushAllProcessedMsgs() {
  for (const id of processedByUser.keys()) {
    flushProcessedMsgs(id);
  }
}

function schedulePersistProcessed(tgUserId) {
  const id = String(tgUserId);
  if (persistTimers.has(id)) return;
  const t = setTimeout(() => {
    persistTimers.delete(id);
    flushProcessedMsgs(id);
  }, 2_000);
  if (typeof t.unref === "function") t.unref();
  persistTimers.set(id, t);
}

/**
 * Cek duplikat berdasarkan `msg.key.id` SAJA (kebal LID vs PN & tahan restart).
 * Jika baru, langsung tandai sebagai sudah diproses.
 */
function isDuplicateMessage(tgUserId, msgId) {
  if (!msgId) return false;
  const map = getProcessedMap(tgUserId);
  const now = Date.now();
  const seenAt = map.get(msgId);
  if (seenAt && now - seenAt < WA_PROCESSED_TTL_MS) {
    return true;
  }
  map.set(msgId, now);

  if (map.size > WA_PROCESSED_MAX_ITEMS) {
    for (const [k, ts] of map) {
      if (now - ts >= WA_PROCESSED_TTL_MS || map.size > WA_PROCESSED_MAX_ITEMS) {
        map.delete(k);
      } else {
        break;
      }
    }
  }
  schedulePersistProcessed(tgUserId);
  return false;
}

// ============================================================
// SENT MESSAGE CACHE (getMessage retry + anti-echo)
// ============================================================

const sentByUser = new Map(); // tgUserId -> Map<msgId, { message, ts }>

function getSentMap(tgUserId) {
  const id = String(tgUserId);
  if (!sentByUser.has(id)) sentByUser.set(id, new Map());
  return sentByUser.get(id);
}

function rememberSentMessage(tgUserId, waMsg) {
  const msgId = waMsg?.key?.id;
  if (!msgId) return;
  const map = getSentMap(tgUserId);
  const now = Date.now();
  map.set(msgId, { message: waMsg.message || null, ts: now });

  if (map.size > SENT_CACHE_MAX) {
    for (const [k, v] of map) {
      if (now - v.ts > SENT_CACHE_TTL_MS || map.size > SENT_CACHE_MAX) {
        map.delete(k);
      } else {
        break;
      }
    }
  }
}

function wasSentByBot(tgUserId, msgId) {
  if (!msgId) return false;
  return getSentMap(tgUserId).has(msgId);
}

function getCachedMessage(tgUserId, key) {
  const msgId = key?.id;
  if (!msgId) return undefined;
  return getSentMap(tgUserId).get(msgId)?.message || undefined;
}

function clearUserRuntimeCaches(tgUserId) {
  const id = String(tgUserId);
  flushProcessedMsgs(id);
  sentByUser.delete(id);
}

/** Reset total in-memory state (khusus unit test). */
function _resetForTests() {
  for (const t of persistTimers.values()) clearTimeout(t);
  persistTimers.clear();
  userStates.clear();
  processedByUser.clear();
  sentByUser.clear();
}

module.exports = {
  loadSessionIndex,
  saveSessionIndex,
  registerSessionInIndex,
  unregisterSessionFromIndex,
  hasSavedAuth,
  loadUserState,
  saveUserState,
  updateUserState,
  isContactMuted,
  setContactMuted,
  recordContactActivity,
  listContacts,
  getContact,
  rememberLidMapping,
  resolveCanonicalContact,
  isDuplicateMessage,
  flushProcessedMsgs,
  flushAllProcessedMsgs,
  rememberSentMessage,
  wasSentByBot,
  getCachedMessage,
  clearUserRuntimeCaches,
  _resetForTests
};
