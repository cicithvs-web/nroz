/**
 * whatsapp/messageHandler.js — Handler `messages.upsert` Baileys v7 dengan anti-replay 5 lapis.
 *
 * Anti-replay (diadopsi dari `cicithvs-web/wa` v5.0.0):
 *   1. Hanya memproses `type === "notify"` (blokir total `"append"` / offline replay)
 *   2. Abaikan broadcast, `status@broadcast`, grup (`@g.us`), dan channel (`@newsletter`)
 *   3. Abaikan pesan buatan bot sendiri (`wasSentByBot`)
 *   4. Validasi timestamp ketat: tolak timestamp kosong/0, umur > 60 detik, atau sebelum socket boot
 *   5. Dedup persisten per-user berdasarkan `msg.key.id` saja (`processed_msgs.json`)
 *
 * Kontrol cepat `fromMe` (oleh pemilik nomor WA langsung di chat pribadi tsb):
 *   - `.aioff`   : jeda AI untuk kontak di chat ini
 *   - `.aion`    : aktifkan lagi AI untuk kontak di chat ini
 *   - `.newchat` : mulai topik baru (reset konteks memori kontak ini)
 *   - `.stop`    : hentikan giliran AI yang sedang berjalan di kontak ini
 */

const { WA_MAX_MESSAGE_AGE_MS, isPrivateJid, extractPhoneFromJid } = require("./config");
const { loadBaileys } = require("./baileysLoader");
const {
  loadUserState,
  isContactMuted,
  setContactMuted,
  recordContactActivity,
  resolveCanonicalContact,
  isDuplicateMessage,
  wasSentByBot,
  rememberSentMessage
} = require("./store");
const { enqueueWhatsAppMessage } = require("./agentBridge");
const { extractPlainText } = require("./mediaHandler");

const { isChatPaused, setChatPaused, newTopic } = require("../dbHelper.js");
const { activeTurnSessions } = require("../bot/agentLoop");
const {
  collectSessionProgressSnapshot,
  formatInstantStatusReport,
  generateReadOnlyProgressSummary
} = require("../bot/progressMonitor");
const { cancelPendingAsks } = require("../tools/ask");
const { clearSessionTodos } = require("../tools/todo");
const { clearSessionApprovals } = require("../lib/toolHooks");
const { clearTurnTraces, invalidateMemorySnapshot } = require("../workspaceMemoryManager.js");

/** Parse messageTimestamp secara aman (number, BigInt, string, Long protobuf). */
function parseMessageTimestampMs(rawTs) {
  if (rawTs == null) return 0;
  let sec = 0;
  if (typeof rawTs === "number") sec = rawTs;
  else if (typeof rawTs === "bigint") sec = Number(rawTs);
  else if (typeof rawTs === "string") sec = Number(rawTs);
  else if (typeof rawTs === "object") {
    if (typeof rawTs.toNumber === "function") sec = rawTs.toNumber();
    else if (typeof rawTs.low === "number") sec = rawTs.low >>> 0;
  }
  if (!Number.isFinite(sec) || sec <= 0) return 0;
  return sec > 1e12 ? sec : sec * 1000;
}

async function sendControlReply(tgUserId, sock, jid, text, quoted) {
  try {
    const res = await sock.sendMessage(jid, { text }, quoted ? { quoted } : {});
    if (res) rememberSentMessage(tgUserId, res);
  } catch (err) {
    console.warn(`[WhatsApp Control] Gagal balas di ${jid}:`, err.message);
  }
}

/**
 * Kontrol cepat oleh pemilik WA sendiri (`fromMe`) di chat pribadi mana pun.
 * Mengembalikan `true` jika pesan adalah perintah kontrol.
 */
async function handleOwnerQuickControl({ tgUserId, sock, msg, text, contactKey, replyJid, sessionId }) {
  const cmd = String(text || "").trim().toLowerCase();
  if (!cmd.startsWith(".")) return false;

  if (cmd === ".aioff") {
    setContactMuted(tgUserId, contactKey, true);
    await setChatPaused(sessionId, true).catch(() => {});
    await sendControlReply(tgUserId, sock, replyJid, "⏸️ AI Agent dijeda untuk chat ini. Ketik *.aion* untuk mengaktifkan lagi.", msg);
    return true;
  }

  if (cmd === ".aion") {
    setContactMuted(tgUserId, contactKey, false);
    await setChatPaused(sessionId, false).catch(() => {});
    await sendControlReply(tgUserId, sock, replyJid, "▶️ AI Agent aktif kembali untuk chat ini.", msg);
    return true;
  }

  if (cmd === ".newchat") {
    await newTopic(sessionId);
    clearSessionTodos(sessionId);
    clearTurnTraces(sessionId);
    clearSessionApprovals(sessionId);
    invalidateMemorySnapshot(sessionId);
    await sendControlReply(tgUserId, sock, replyJid, "🔄 Topik baru dimulai — konteks percakapan AI di chat ini sudah dibersihkan.", msg);
    return true;
  }

  if (cmd === ".status" || cmd === ".status ai") {
    const turnState = activeTurnSessions.get(sessionId) || null;
    const snap = collectSessionProgressSnapshot(sessionId, turnState);
    if (cmd === ".status ai" && (snap.active || snap.activeJobs.length > 0)) {
      const aiRes = await generateReadOnlyProgressSummary(snap);
      const txt = aiRes.ok
        ? formatInstantStatusReport(snap, { aiSummary: aiRes.summary, aiModel: aiRes.usedModel })
        : formatInstantStatusReport(snap);
      await sendControlReply(tgUserId, sock, replyJid, txt, msg);
    } else {
      await sendControlReply(tgUserId, sock, replyJid, formatInstantStatusReport(snap), msg);
    }
    return true;
  }

  if (cmd === ".stop") {
    let stopped = false;
    const ts = activeTurnSessions.get(sessionId);
    if (ts) {
      ts.cancelled = true;
      if (typeof ts.abort === "function") ts.abort();
      stopped = true;
    }
    const cancelledAsks = cancelPendingAsks(sessionId, "dihentikan oleh pemilik");
    if (cancelledAsks > 0) stopped = true;
    await sendControlReply(
      tgUserId,
      sock,
      replyJid,
      stopped ? "🛑 Pekerjaan AI di chat ini dihentikan." : "ℹ️ Tidak ada pekerjaan AI yang sedang berjalan di chat ini.",
      msg
    );
    return true;
  }

  return false;
}

/**
 * Handler utama `messages.upsert` untuk satu sesi WhatsApp.
 */
async function handleUpsert(session, payload) {
  if (!payload || payload.type !== "notify") return; // Blokir total 'append' / history replay

  const { tgUserId, sock, bootTimeMs } = session;
  const baileys = await loadBaileys();
  const ownPhone = extractPhoneFromJid(sock?.user?.id || sock?.authState?.creds?.me?.id || "");
  const ownLid = extractPhoneFromJid(sock?.user?.lid || sock?.authState?.creds?.me?.lid || "");

  for (const msg of payload.messages || []) {
    try {
      if (!msg || !msg.message) continue;
      const jid = msg.key?.remoteJid || "";
      const msgId = msg.key?.id || "";
      const fromMe = Boolean(msg.key?.fromMe);

      if (!jid || jid === "status@broadcast" || baileys.isJidBroadcast(jid)) continue;
      if (!isPrivateJid(jid)) continue; // Hanya layani chat pribadi
      if (wasSentByBot(tgUserId, msgId)) continue; // Anti self-loop

      // Validasi timestamp ketat
      const msgTimeMs = parseMessageTimestampMs(msg.messageTimestamp);
      if (!msgTimeMs) continue;
      const ageMs = Date.now() - msgTimeMs;
      if (ageMs > WA_MAX_MESSAGE_AGE_MS) continue;
      if (msgTimeMs < bootTimeMs - 10_000) continue;

      // Dedup persisten by msg.key.id
      if (isDuplicateMessage(tgUserId, msgId)) continue;

      const { contactKey, replyJid, sessionId } = await resolveCanonicalContact(tgUserId, sock, msg);
      const plainText = extractPlainText(msg, baileys.extractMessageContent);

      // Pesan dari pemilik nomor WA sendiri (`fromMe`)
      if (fromMe) {
        if (plainText) {
          const handledCtrl = await handleOwnerQuickControl({
            tgUserId,
            sock,
            msg,
            text: plainText,
            contactKey,
            replyJid,
            sessionId
          });
          if (handledCtrl) continue;
        }

        // Cek apakah ini self-chat ("Message yourself") & fitur selfChatEnabled aktif
        const isSelfChat = Boolean(
          (ownPhone && contactKey === ownPhone) ||
            (ownLid && (contactKey === ownLid || contactKey === `lid_${ownLid}`))
        );
        const state = loadUserState(tgUserId);
        if (!isSelfChat || !state.selfChatEnabled || !state.aiEnabled) {
          continue;
        }
        // Lanjutkan self-chat ke AI Agent di bawah
      }

      const state = loadUserState(tgUserId);
      if (!state.aiEnabled) continue;
      if (isContactMuted(tgUserId, contactKey)) continue;
      if (await isChatPaused(sessionId)) continue;

      // Pastikan pesan punya konten yang bisa diproses AI
      const inner = baileys.extractMessageContent(msg.message) || msg.message;
      const hasSupportedContent = Boolean(
        plainText ||
          inner.imageMessage ||
          inner.documentMessage ||
          inner.audioMessage ||
          inner.videoMessage
      );
      if (!hasSupportedContent) continue;

      recordContactActivity(tgUserId, {
        contactKey,
        replyJid,
        name: fromMe ? "Self Chat" : msg.pushName || contactKey
      });

      await enqueueWhatsAppMessage({
        tgUserId,
        sock,
        msg,
        contactKey,
        replyJid,
        sessionId
      });
    } catch (err) {
      console.error(`[WhatsApp Handler] Error memproses pesan (tgUser=${tgUserId}):`, err.message);
    }
  }
}

module.exports = {
  parseMessageTimestampMs,
  handleUpsert
};
