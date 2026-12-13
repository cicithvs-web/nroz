/**
 * whatsapp/sessionManager.js — Pengelola siklus hidup multi-sesi Baileys v7 per user Telegram.
 *
 * Setiap user Telegram yang di-approve dapat memiliki 1 koneksi WhatsApp terisolasi:
 *   - Auth kredensial: `whatsapp-data/<tgUserId>/auth_info/`
 *   - Login via QR Code (PNG buffer -> dikirim & di-update di Telegram) atau Pairing Code (8 karakter)
 *   - Cleanup socket lama agar tidak ada double listener
 *   - Reconnect backoff otomatis & auto-restore sesi aktif saat bot Nroz restart
 *   - Handling `DisconnectReason.loggedOut` (hapus auth_info & beri notifikasi ke Telegram)
 */

const fs = require("fs");
const QRCode = require("qrcode");
const {
  WA_ENABLED,
  WA_MAX_SESSIONS,
  WA_RECONNECT_DELAY_MS,
  WA_MAX_RECONNECT,
  WA_LOGIN_TIMEOUT_MS,
  WA_MAX_QR_RETRIES,
  getUserAuthDir,
  extractPhoneFromJid
} = require("./config");
const { loadBaileys, getBaileysVersion, silentLogger } = require("./baileysLoader");
const {
  loadSessionIndex,
  registerSessionInIndex,
  unregisterSessionFromIndex,
  hasSavedAuth,
  loadUserState,
  updateUserState,
  getCachedMessage,
  flushAllProcessedMsgs,
  clearUserRuntimeCaches
} = require("./store");
const { handleUpsert } = require("./messageHandler");
const { clearPendingBuffersForUser } = require("./agentBridge");

/** @type {Map<string, object>} tgUserId -> session state */
const sessions = new Map();
let tgBotRef = null;
let isShuttingDown = false;

function setTelegramBot(bot) {
  tgBotRef = bot;
}

function cleanupSocket(sock) {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners();
  } catch (_) {}
  try {
    sock.ws?.close();
  } catch (_) {}
}

function clearSessionTimers(session) {
  if (!session) return;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.loginTimer) {
    clearTimeout(session.loginTimer);
    session.loginTimer = null;
  }
}

function getSessionStatus(tgUserId) {
  const id = String(tgUserId);
  const s = sessions.get(id);
  const state = loadUserState(id);
  return {
    tgUserId: id,
    status: s?.status || (hasSavedAuth(id) ? "disconnected" : "unlinked"),
    connected: s?.status === "connected",
    phone: s?.phone || state.phone || "",
    connectedAt: s?.connectedAt || null,
    aiEnabled: Boolean(state.aiEnabled),
    richUi: state.richUi !== false,
    selfChatEnabled: Boolean(state.selfChatEnabled),
    hasAuth: hasSavedAuth(id),
    contactCount: Object.keys(state.contacts || {}).length,
    mode: s?.mode || null
  };
}

function getActiveSocket(tgUserId) {
  const s = sessions.get(String(tgUserId));
  return s && s.status === "connected" && s.sock ? s.sock : null;
}

function countActiveSessions() {
  let count = 0;
  for (const s of sessions.values()) {
    if (s.status !== "disconnected" && s.status !== "unlinked") count++;
  }
  return count;
}

function notifyTelegramOwner(tgUserId, text) {
  if (!tgBotRef) return;
  tgBotRef
    .sendMessage(String(tgUserId), text, { parse_mode: "Markdown" })
    .catch((err) => console.warn(`[WhatsApp Notify] Gagal kirim ke TG ${tgUserId}:`, err.message));
}

function removeAuthDir(tgUserId) {
  try {
    fs.rmSync(getUserAuthDir(tgUserId), { recursive: true, force: true });
  } catch (err) {
    console.warn(`[WhatsApp] Gagal hapus auth_info user ${tgUserId}:`, err.message);
  }
}

/**
 * Mulai / hubungkan sesi WhatsApp untuk satu user Telegram.
 * @param {string} tgUserId
 * @param {{ mode?: "restore"|"qr"|"pairing", phone?: string, callbacks?: object, isReconnect?: boolean }} opts
 */
async function startSession(tgUserId, opts = {}) {
  if (!WA_ENABLED) {
    throw new Error("Konektor WhatsApp sedang dimatikan (WA_ENABLED=off).");
  }

  const id = String(tgUserId);
  const mode = opts.mode || "restore";
  const callbacks = opts.callbacks || {};

  // Cek kuota sesi global bila belum punya sesi aktif
  const existing = sessions.get(id);
  if (!existing && countActiveSessions() >= WA_MAX_SESSIONS) {
    throw new Error(`Batas maksimal sesi WhatsApp aktif (${WA_MAX_SESSIONS}) di server telah tercapai.`);
  }

  // Untuk login baru (QR / Pairing), bersihkan sesi lama & kredensial usang agar tidak konflik
  if (mode === "qr" || mode === "pairing") {
    if (existing) {
      clearSessionTimers(existing);
      cleanupSocket(existing.sock);
      existing.sock = null;
    }
    removeAuthDir(id);
  } else if (existing?.isConnecting) {
    return existing;
  } else if (existing?.sock) {
    clearSessionTimers(existing);
    cleanupSocket(existing.sock);
    existing.sock = null;
  }

  const session = existing || {
    tgUserId: id,
    sock: null,
    status: "connecting",
    mode,
    phone: loadUserState(id).phone || "",
    bootTimeMs: Date.now(),
    connectedAt: null,
    reconnectCount: 0,
    qrCount: 0,
    isConnecting: false,
    reconnectTimer: null,
    loginTimer: null,
    callbacks: {}
  };

  session.mode = mode;
  session.callbacks = callbacks;
  session.isConnecting = true;
  session.status = mode === "qr" ? "qr" : mode === "pairing" ? "pairing" : "connecting";
  session.qrCount = 0;
  if (!opts.isReconnect) session.reconnectCount = 0;
  sessions.set(id, session);

  // Pasang timeout login jika mode QR / Pairing agar socket tidak menggantung selamanya
  if (mode === "qr" || mode === "pairing") {
    session.loginTimer = setTimeout(() => {
      if (session.status !== "connected") {
        cancelLoginSession(id, "timeout");
      }
    }, WA_LOGIN_TIMEOUT_MS);
    if (typeof session.loginTimer.unref === "function") session.loginTimer.unref();
  }

  try {
    const baileys = await loadBaileys();
    const version = await getBaileysVersion();
    const authDir = getUserAuthDir(id);
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await baileys.useMultiFileAuthState(authDir);

    const sock = baileys.makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: baileys.makeCacheableSignalKeyStore(state.keys, silentLogger)
      },
      logger: silentLogger,
      browser: ["Ubuntu", "Chrome", "22.04"],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      generateHighQualityLinkPreview: false,
      keepAliveIntervalMs: 25_000,
      retryRequestDelayMs: 2_000,
      getMessage: async (key) => getCachedMessage(id, key)
    });

    session.sock = sock;
    session.bootTimeMs = Date.now();
    let pairingRequested = false;
    const pairingPhone = String(opts.phone || "").replace(/[^0-9]/g, "");

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      if (session.sock !== sock) return; // Abaikan event socket lama

      const { connection, lastDisconnect, qr } = update;

      // 1. Pairing Code: diminta pada event QR pertama saat creds belum terdaftar
      if (qr && mode === "pairing" && pairingPhone && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(pairingPhone);
          const formatted = String(code || "").match(/.{1,4}/g)?.join("-") || String(code || "");
          session.status = "pairing";
          if (typeof session.callbacks.onPairingCode === "function") {
            await session.callbacks.onPairingCode(formatted, pairingPhone);
          }
        } catch (err) {
          pairingRequested = false;
          console.error(`[WhatsApp] Gagal requestPairingCode (${id}):`, err.message);
          cancelLoginSession(id, `Gagal meminta pairing code: ${err.message}`);
        }
        return;
      }

      // 2. QR Code: render PNG buffer dan teruskan ke Telegram UI
      if (qr && mode === "qr") {
        session.qrCount++;
        if (session.qrCount > WA_MAX_QR_RETRIES) {
          cancelLoginSession(id, "QR kedaluwarsa (tidak di-scan setelah beberapa kali refresh).");
          return;
        }
        try {
          const pngBuffer = await QRCode.toBuffer(qr, { width: 420, margin: 2 });
          session.status = "qr";
          if (typeof session.callbacks.onQr === "function") {
            await session.callbacks.onQr(pngBuffer, session.qrCount, WA_MAX_QR_RETRIES);
          }
        } catch (err) {
          console.error(`[WhatsApp] Gagal generate PNG QR (${id}):`, err.message);
        }
        return;
      }

      // Jika mode restore tapi WA minta QR (sesi rusak/tercabut di HP)
      if (qr && mode === "restore") {
        console.warn(`[WhatsApp] Sesi restore user ${id} butuh login ulang.`);
        clearSessionTimers(session);
        cleanupSocket(sock);
        session.sock = null;
        session.isConnecting = false;
        session.status = "unlinked";
        removeAuthDir(id);
        unregisterSessionFromIndex(id);
        notifyTelegramOwner(
          id,
          "⚠️ *Sesi WhatsApp terputus / perlu login ulang.*\nGunakan /whatsapp untuk menghubungkan kembali."
        );
        return;
      }

      if (connection === "connecting") {
        session.status = "connecting";
      }

      if (connection === "open") {
        clearSessionTimers(session);
        session.isConnecting = false;
        session.reconnectCount = 0;
        session.status = "connected";
        session.connectedAt = Date.now();
        session.bootTimeMs = Date.now();

        const phone = extractPhoneFromJid(sock.user?.id || state.creds.me?.id || "");
        session.phone = phone;
        updateUserState(id, { phone });
        registerSessionInIndex(id);

        console.log(`[WhatsApp] User ${id} terhubung (+${phone || "unknown"}).`);
        if (typeof session.callbacks.onConnected === "function") {
          const cb = session.callbacks.onConnected;
          session.callbacks = {}; // hanya panggil sekali saat selesai login
          try {
            await cb(phone);
          } catch (err) {
            console.warn(`[WhatsApp] onConnected callback error (${id}):`, err.message);
          }
        }
      }

      if (connection === "close") {
        session.isConnecting = false;
        cleanupSocket(sock);
        if (session.sock === sock) session.sock = null;

        if (isShuttingDown) {
          session.status = "disconnected";
          return;
        }

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === baileys.DisconnectReason.loggedOut;

        if (loggedOut) {
          clearSessionTimers(session);
          session.status = "unlinked";
          session.phone = "";
          removeAuthDir(id);
          unregisterSessionFromIndex(id);
          clearUserRuntimeCaches(id);
          clearPendingBuffersForUser(id);
          console.warn(`[WhatsApp] User ${id} logged out dari perangkat utama.`);
          notifyTelegramOwner(
            id,
            "🚪 *WhatsApp Anda telah terputus (Logged Out dari HP).*\nKredensial sesi lokal dibersihkan. Gunakan /whatsapp jika ingin menghubungkan kembali."
          );
          return;
        }

        // Baileys mengirim restartRequired (515) tepat setelah scan QR / pairing — reconnect cepat & pertahankan callbacks!
        if (statusCode === baileys.DisconnectReason.restartRequired) {
          session.status = "connecting";
          const carryCallbacks = session.callbacks;
          setTimeout(() => {
            if (isShuttingDown) return;
            startSession(id, { mode: "restore", callbacks: carryCallbacks, isReconnect: true }).catch((e) =>
              console.error(`[WhatsApp] Restart post-scan gagal (${id}):`, e.message)
            );
          }, 800);
          return;
        }

        // Jika masih dalam fase login (QR/Pairing) yang ditutup oleh pembatalan
        if ((session.mode === "qr" || session.mode === "pairing") && !state.creds.registered) {
          return;
        }

        // Jadwalkan reconnect backoff
        if (session.reconnectCount >= WA_MAX_RECONNECT) {
          session.status = "disconnected";
          console.error(`[WhatsApp] User ${id} gagal reconnect setelah ${WA_MAX_RECONNECT}x percobaan.`);
          notifyTelegramOwner(
            id,
            "⚠️ *Koneksi WhatsApp terputus* dan gagal menyambung otomatis.\nBuka /whatsapp lalu klik *Reconnect*."
          );
          return;
        }

        session.reconnectCount++;
        session.status = "connecting";
        const delay = WA_RECONNECT_DELAY_MS * Math.min(session.reconnectCount, 4);
        console.warn(`[WhatsApp] Reconnect user ${id} (${session.reconnectCount}/${WA_MAX_RECONNECT}) dalam ${delay}ms...`);
        session.reconnectTimer = setTimeout(() => {
          session.reconnectTimer = null;
          startSession(id, { mode: "restore", isReconnect: true }).catch((e) =>
            console.error(`[WhatsApp] Reconnect error (${id}):`, e.message)
          );
        }, delay);
        if (typeof session.reconnectTimer.unref === "function") session.reconnectTimer.unref();
      }
    });

    sock.ev.on("messages.upsert", (payload) => {
      if (session.sock !== sock) return;
      handleUpsert(session, payload).catch((err) => {
        console.error(`[WhatsApp] messages.upsert error (${id}):`, err.message);
      });
    });

    return session;
  } catch (err) {
    clearSessionTimers(session);
    session.isConnecting = false;
    session.status = "disconnected";
    throw err;
  }
}

/**
 * Batalkan proses login QR / Pairing yang sedang berlangsung.
 */
function cancelLoginSession(tgUserId, reason = "dibatalkan") {
  const id = String(tgUserId);
  const session = sessions.get(id);
  if (!session) return false;
  if (session.status === "connected") return false;

  clearSessionTimers(session);
  cleanupSocket(session.sock);
  session.sock = null;
  session.isConnecting = false;
  session.status = hasSavedAuth(id) ? "disconnected" : "unlinked";
  const onCancelled = session.callbacks?.onCancelled;
  session.callbacks = {};

  if (typeof onCancelled === "function") {
    Promise.resolve(onCancelled(reason)).catch(() => {});
  }
  return true;
}

/**
 * Logout penuh dari WhatsApp & hapus seluruh kredensial `auth_info/` user.
 */
async function logoutSession(tgUserId) {
  const id = String(tgUserId);
  const session = sessions.get(id);
  if (session) {
    clearSessionTimers(session);
    if (session.sock) {
      try {
        await session.sock.logout();
      } catch (_) {}
      cleanupSocket(session.sock);
      session.sock = null;
    }
    session.status = "unlinked";
    session.phone = "";
    session.callbacks = {};
    sessions.delete(id);
  }
  clearPendingBuffersForUser(id);
  clearUserRuntimeCaches(id);
  removeAuthDir(id);
  unregisterSessionFromIndex(id);
  updateUserState(id, { phone: "", aiEnabled: false });
}

/**
 * Reconnect manual dari panel Telegram.
 */
async function reconnectSession(tgUserId) {
  const id = String(tgUserId);
  if (!hasSavedAuth(id)) {
    throw new Error("Belum ada sesi tersimpan. Silakan login ulang dengan QR atau Pairing Code.");
  }
  return await startSession(id, { mode: "restore" });
}

/**
 * Auto-restore semua sesi tersimpan saat bot Nroz menyala (berjalan di background).
 */
async function restoreSavedSessions(tgBot) {
  setTelegramBot(tgBot);
  if (!WA_ENABLED) {
    console.log("[WhatsApp] Konektor nonaktif (WA_ENABLED=off).");
    return;
  }

  const users = loadSessionIndex().filter((u) => hasSavedAuth(u));
  if (users.length === 0) {
    console.log("[WhatsApp] Konektor siap (belum ada sesi WA tersimpan).");
    return;
  }

  console.log(`[WhatsApp] Memulihkan ${users.length} sesi WhatsApp tersimpan...`);
  for (const tgUserId of users) {
    if (isShuttingDown) break;
    try {
      await startSession(tgUserId, { mode: "restore" });
    } catch (err) {
      console.warn(`[WhatsApp] Gagal memulihkan sesi user ${tgUserId}:`, err.message);
    }
    // Jeda ringan antar-restore agar tidak terjadi spike koneksi simultan
    await new Promise((r) => setTimeout(r, 1200));
  }
}

/**
 * Shutdown rapi semua socket WhatsApp & flush dedup cache saat SIGINT/SIGTERM.
 */
async function shutdownAllSessions() {
  isShuttingDown = true;
  flushAllProcessedMsgs();
  for (const [id, session] of sessions.entries()) {
    clearSessionTimers(session);
    clearPendingBuffersForUser(id);
    cleanupSocket(session.sock);
    session.sock = null;
    session.status = "disconnected";
  }
  sessions.clear();
}

module.exports = {
  setTelegramBot,
  getSessionStatus,
  getActiveSocket,
  countActiveSessions,
  startSession,
  cancelLoginSession,
  logoutSession,
  reconnectSession,
  restoreSavedSessions,
  shutdownAllSessions
};
