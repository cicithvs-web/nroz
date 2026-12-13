/**
 * whatsapp/telegramUi.js — Antarmuka kontrol WhatsApp di bot Telegram (`/whatsapp`).
 *
 * Fitur:
 *  - Hanya bisa dipakai di chat pribadi Telegram & oleh user yang lolos `checkUserAccess`
 *  - Panel status koneksi + tombol inline (`wa:...`)
 *  - Login QR Code: kirim foto PNG QR ke Telegram, perbarui otomatis di pesan yang sama saat refresh
 *  - Login Pairing Code: intersep input nomor HP sementara di Telegram, tampilkan kode `XXXX-XXXX`
 *  - Toggle AI Auto-Reply (default OFF saat baru connect), AI Rich UI, & Self-Chat ("Message yourself")
 *  - Panel "Kelola Chat WA": daftar kontak WA terpaginasi + Pause/Resume, Topik Baru, Stop AI per kontak
 *  - Reconnect & Logout penuh (dengan konfirmasi)
 */

const ctx = require("../bot/context");
const { checkUserAccess, handleAccessDenied } = require("../bot/access");
const { getConfig } = require("../bot/config");
const { activeTurnSessions } = require("../bot/agentLoop");
const { isChatPaused, setChatPaused, newTopic } = require("../dbHelper.js");
const { cancelPendingAsks } = require("../tools/ask");
const { clearSessionTodos } = require("../tools/todo");
const { clearSessionApprovals } = require("../lib/toolHooks");
const { clearTurnTraces, invalidateMemorySnapshot } = require("../workspaceMemoryManager.js");

const { WA_ENABLED, normalizePhone } = require("./config");
const {
  loadUserState,
  updateUserState,
  listContacts,
  getContact,
  setContactMuted
} = require("./store");
const {
  getSessionStatus,
  startSession,
  cancelLoginSession,
  logoutSession,
  reconnectSession
} = require("./sessionManager");
const { getActiveWaTurnCount } = require("./agentBridge");

const CHATS_PER_PAGE = 6;
const PENDING_INPUT_TTL_MS = 2 * 60 * 1000;

/** tgUserId -> { chatId, promptMsgId, expiresAt } untuk menangkap input nomor HP pairing code */
const pendingPhoneInput = new Map();

/** tgUserId -> { chatId, qrMsgId, statusMsgId } untuk membersihkan pesan QR saat selesai/batal */
const activeLoginUi = new Map();

function escapeMd(s) {
  return String(s || "").replace(/([_*`\[])/g, "\\$1");
}

function formatStatusBadge(status) {
  switch (status) {
    case "connected":
      return "🟢 Terhubung";
    case "connecting":
      return "🟡 Menghubungkan...";
    case "qr":
      return "🟡 Menunggu scan QR";
    case "pairing":
      return "🟡 Menunggu pairing code";
    case "disconnected":
      return "🟠 Terputus (sesi tersimpan)";
    default:
      return "⚪ Belum terhubung";
  }
}

function buildMainPanel(tgUserId) {
  const st = getSessionStatus(tgUserId);
  const modelName = getConfig()?.model || "(default)";

  const lines = [
    "📱 *Konektor WhatsApp — Nroz AI Agent*",
    "",
    `• *Status:* ${formatStatusBadge(st.status)}`,
    ...(st.phone ? [`• *Nomor:* \`+${st.phone}\``] : []),
    `• *AI Auto-Reply:* ${st.aiEnabled ? "🟢 AKTIF" : "🔴 NONAKTIF"}`,
    `• *Model Nroz:* \`${modelName}\``,
    `• *AI Rich UI (Code/Tabel):* ${st.richUi ? "ON" : "OFF"}`,
    `• *Self-Chat (Message yourself):* ${st.selfChatEnabled ? "ON" : "OFF"}`,
    `• *Kontak WA tercatat:* ${st.contactCount} sesi (aktif berjalan: ${getActiveWaTurnCount()})`
  ];

  const keyboard = [];

  if (st.connected) {
    keyboard.push([
      {
        text: st.aiEnabled ? "🔴 Matikan AI Auto-Reply" : "🟢 Aktifkan AI Auto-Reply",
        callback_data: "wa:toggle_ai"
      }
    ]);
    keyboard.push([
      { text: `💬 Kelola Chat WA (${st.contactCount})`, callback_data: "wa:chats:0" }
    ]);
    keyboard.push([
      { text: `✨ Rich UI: ${st.richUi ? "ON" : "OFF"}`, callback_data: "wa:toggle_rich" },
      { text: `🪞 Self-Chat: ${st.selfChatEnabled ? "ON" : "OFF"}`, callback_data: "wa:toggle_self" }
    ]);
    keyboard.push([
      { text: "🔄 Reconnect", callback_data: "wa:reconnect" },
      { text: "🚪 Logout & Putus", callback_data: "wa:logout_confirm" }
    ]);
  } else if (st.status === "qr" || st.status === "pairing") {
    keyboard.push([{ text: "❌ Batalkan Proses Login", callback_data: "wa:cancel_login" }]);
  } else {
    keyboard.push([
      { text: "📷 Login dengan QR Code", callback_data: "wa:qr" },
      { text: "🔢 Login Pairing Code", callback_data: "wa:pair" }
    ]);
    if (st.hasAuth) {
      keyboard.push([
        { text: "🔄 Sambungkan Ulang Sesi Lama", callback_data: "wa:reconnect" },
        { text: "🗑️ Hapus Sesi Lama", callback_data: "wa:logout_confirm" }
      ]);
    }
    if (st.contactCount > 0) {
      keyboard.push([{ text: `💬 Kelola Chat WA (${st.contactCount})`, callback_data: "wa:chats:0" }]);
    }
  }

  keyboard.push([{ text: "🔄 Refresh Status", callback_data: "wa:panel" }]);

  lines.push("");
  lines.push(
    st.connected
      ? "_Tip: Di WA sendiri kamu juga bisa ketik `.aioff`, `.aion`, `.newchat`, atau `.stop` di chat kontak mana pun._"
      : "_Pilih QR Code atau Pairing Code untuk menautkan WhatsApp Anda ke Nroz AI Agent._"
  );

  return { text: lines.join("\n"), keyboard };
}

function buildChatsPanel(tgUserId, page = 0) {
  const all = listContacts(tgUserId);
  const totalPages = Math.max(1, Math.ceil(all.length / CHATS_PER_PAGE));
  const curPage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = all.slice(curPage * CHATS_PER_PAGE, (curPage + 1) * CHATS_PER_PAGE);

  if (all.length === 0) {
    return {
      text: "💬 *Daftar Sesi Chat WhatsApp*\n\nBelum ada kontak WhatsApp yang tercatat di sesi Anda.",
      keyboard: [[{ text: "⬅️ Kembali ke Panel WA", callback_data: "wa:panel" }]]
    };
  }

  const lines = [`💬 *Kelola Sesi Chat WhatsApp* (Hal. ${curPage + 1}/${totalPages})`, ""];
  const keyboard = [];

  for (const c of slice) {
    const running = activeTurnSessions.has(c.sessionId) ? " ⚡" : "";
    const icon = c.muted ? "⏸️" : "🟢";
    const label = `${c.name || c.contactKey}`.slice(0, 26);
    lines.push(`${icon} *${escapeMd(label)}* (\`${c.contactKey}\`)${running} — ${c.msgCount || 0} pesan`);
    keyboard.push([
      {
        text: `${icon} ${label}${running}`,
        callback_data: `wa:chat:${c.contactKey}`
      }
    ]);
  }

  const navRow = [];
  if (curPage > 0) navRow.push({ text: "◀️ Sebelumnya", callback_data: `wa:chats:${curPage - 1}` });
  if (curPage < totalPages - 1) navRow.push({ text: "Berikutnya ▶️", callback_data: `wa:chats:${curPage + 1}` });
  if (navRow.length) keyboard.push(navRow);

  keyboard.push([{ text: "⬅️ Kembali ke Panel WA", callback_data: "wa:panel" }]);
  return { text: lines.join("\n"), keyboard };
}

async function buildContactDetailPanel(tgUserId, contactKey) {
  const c = getContact(tgUserId, contactKey);
  if (!c) {
    return {
      text: "❌ Kontak tidak ditemukan.",
      keyboard: [[{ text: "⬅️ Daftar Chat WA", callback_data: "wa:chats:0" }]]
    };
  }

  const paused = c.muted || (await isChatPaused(c.sessionId).catch(() => false));
  const running = activeTurnSessions.has(c.sessionId);

  const text =
    `👤 *Detail Sesi Kontak WhatsApp*\n\n` +
    `• *Nama:* ${escapeMd(c.name || c.contactKey)}\n` +
    `• *Nomor/ID:* \`${c.contactKey}\`\n` +
    `• *Session ID:* \`${c.sessionId}\`\n` +
    `• *Status AI:* ${paused ? "⏸️ Dijeda (Paused)" : "🟢 Aktif"}\n` +
    `• *Tugas AI:* ${running ? "⚡ Sedang berjalan" : "💤 Idle"}\n` +
    `• *Total pesan:* ${c.msgCount || 0}`;

  const keyboard = [
    [
      {
        text: paused ? "▶️ Aktifkan AI (Resume)" : "⏸️ Jeda AI (Pause)",
        callback_data: `wa:c_toggle:${contactKey}`
      }
    ],
    [
      { text: "🔄 Topik Baru (Reset Memori)", callback_data: `wa:c_newtopic:${contactKey}` },
      ...(running ? [{ text: "🛑 Stop AI", callback_data: `wa:c_stop:${contactKey}` }] : [])
    ],
    [{ text: "⬅️ Daftar Chat WA", callback_data: "wa:chats:0" }]
  ];

  return { text, keyboard };
}

async function safeEditOrSend(bot, chatId, messageId, text, keyboard) {
  const opts = {
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: keyboard }
  };
  if (messageId) {
    try {
      return await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...opts });
    } catch (err) {
      if (/message is not modified/i.test(err.message)) return null;
    }
  }
  return await bot.sendMessage(chatId, text, opts);
}

async function cleanupLoginUiMessages(bot, tgUserId) {
  const ui = activeLoginUi.get(String(tgUserId));
  activeLoginUi.delete(String(tgUserId));
  if (!ui) return;
  for (const mid of [ui.qrMsgId, ui.statusMsgId]) {
    if (!mid) continue;
    try {
      await bot.deleteMessage(ui.chatId, mid);
    } catch (_) {}
  }
}

async function startQrLoginFlow(bot, tgUserId, chatId) {
  pendingPhoneInput.delete(String(tgUserId));
  await cleanupLoginUiMessages(bot, tgUserId);

  const ui = { chatId, qrMsgId: null, statusMsgId: null };
  activeLoginUi.set(String(tgUserId), ui);

  const waitMsg = await bot.sendMessage(chatId, "⏳ Menyiapkan QR Code WhatsApp...", {
    reply_markup: { inline_keyboard: [[{ text: "❌ Batalkan Login", callback_data: "wa:cancel_login" }]] }
  });
  ui.statusMsgId = waitMsg.message_id;

  try {
    await startSession(tgUserId, {
      mode: "qr",
      callbacks: {
        async onQr(pngBuffer, attempt, maxRetries) {
          const caption =
            `📷 *Scan QR Code WhatsApp* (${attempt}/${maxRetries})\n\n` +
            `1. Buka WhatsApp di HP Anda\n` +
            `2. Ketuk *Perangkat Tertaut* → *Tautkan Perangkat*\n` +
            `3. Arahkan kamera ke QR ini\n\n` +
            `_QR otomatis diperbarui bila belum di-scan._`;

          const replyMarkup = { inline_keyboard: [[{ text: "❌ Batalkan Login", callback_data: "wa:cancel_login" }]] };

          // Hapus pesan "Menyiapkan..." begitu QR pertama datang
          if (ui.statusMsgId) {
            bot.deleteMessage(chatId, ui.statusMsgId).catch(() => {});
            ui.statusMsgId = null;
          }

          // Hapus foto QR lama lalu kirim baru (paling andal untuk buffer PNG di node-telegram-bot-api)
          if (ui.qrMsgId) {
            bot.deleteMessage(chatId, ui.qrMsgId).catch(() => {});
            ui.qrMsgId = null;
          }

          const sentPhoto = await bot.sendPhoto(
            chatId,
            pngBuffer,
            { caption, parse_mode: "Markdown", reply_markup: replyMarkup },
            { filename: "whatsapp_qr.png", contentType: "image/png" }
          );
          ui.qrMsgId = sentPhoto.message_id;
        },

        async onConnected(phone) {
          await cleanupLoginUiMessages(bot, tgUserId);
          const st = loadUserState(tgUserId);
          const panel = buildMainPanel(tgUserId);
          const note = st.aiEnabled
            ? "AI Auto-Reply sudah aktif."
            : "⚠️ AI Auto-Reply masih *NONAKTIF* (default aman). Tekan *Aktifkan AI Auto-Reply* di bawah saat Anda siap.";
          await bot.sendMessage(
            chatId,
            `✅ *WhatsApp berhasil terhubung!*\n• Nomor: \`+${phone || "terhubung"}\`\n\n${note}`,
            { parse_mode: "Markdown" }
          );
          await bot.sendMessage(chatId, panel.text, {
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: panel.keyboard }
          });
        },

        async onCancelled(reason) {
          await cleanupLoginUiMessages(bot, tgUserId);
          await bot.sendMessage(chatId, `ℹ️ Login QR WhatsApp dihentikan: ${reason}\nGunakan /whatsapp untuk mencoba lagi.`);
        }
      }
    });
  } catch (err) {
    await cleanupLoginUiMessages(bot, tgUserId);
    await bot.sendMessage(chatId, `❌ Gagal memulai login QR: ${err.message}`);
  }
}

async function startPairingLoginFlow(bot, tgUserId, chatId, phone) {
  await cleanupLoginUiMessages(bot, tgUserId);

  const ui = { chatId, qrMsgId: null, statusMsgId: null };
  activeLoginUi.set(String(tgUserId), ui);

  const waitMsg = await bot.sendMessage(chatId, `⏳ Meminta Pairing Code untuk \`+${phone}\`...`, {
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: [[{ text: "❌ Batalkan Login", callback_data: "wa:cancel_login" }]] }
  });
  ui.statusMsgId = waitMsg.message_id;

  try {
    await startSession(tgUserId, {
      mode: "pairing",
      phone,
      callbacks: {
        async onPairingCode(formattedCode, cleanPhone) {
          const text =
            `🔑 *Pairing Code WhatsApp*\n\n` +
            `• Nomor: \`+${cleanPhone}\`\n` +
            `• Kode (tap untuk salin): \`${formattedCode}\`\n\n` +
            `*Cara menautkan di HP:*\n` +
            `1. Buka WhatsApp → *Perangkat Tertaut* → *Tautkan Perangkat*\n` +
            `2. Pilih *Tautkan dengan nomor telepon saja*\n` +
            `3. Masukkan kode *${formattedCode}*\n\n` +
            `_Berlaku ±2 menit._`;

          await safeEditOrSend(bot, chatId, ui.statusMsgId, text, [
            [{ text: "❌ Batalkan Login", callback_data: "wa:cancel_login" }]
          ]);
        },

        async onConnected(connectedPhone) {
          await cleanupLoginUiMessages(bot, tgUserId);
          const st = loadUserState(tgUserId);
          const panel = buildMainPanel(tgUserId);
          const note = st.aiEnabled
            ? "AI Auto-Reply sudah aktif."
            : "⚠️ AI Auto-Reply masih *NONAKTIF* (default aman). Tekan *Aktifkan AI Auto-Reply* di bawah saat Anda siap.";
          await bot.sendMessage(
            chatId,
            `✅ *WhatsApp berhasil terhubung via Pairing Code!*\n• Nomor: \`+${connectedPhone || phone}\`\n\n${note}`,
            { parse_mode: "Markdown" }
          );
          await bot.sendMessage(chatId, panel.text, {
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: panel.keyboard }
          });
        },

        async onCancelled(reason) {
          await cleanupLoginUiMessages(bot, tgUserId);
          await bot.sendMessage(chatId, `ℹ️ Login Pairing Code dihentikan: ${reason}\nGunakan /whatsapp untuk mencoba lagi.`);
        }
      }
    });
  } catch (err) {
    await cleanupLoginUiMessages(bot, tgUserId);
    await bot.sendMessage(chatId, `❌ Gagal memulai Pairing Code: ${err.message}`);
  }
}

/**
 * Daftarkan perintah `/whatsapp` ke bot Telegram.
 */
function registerWhatsAppCommands(bot) {
  bot.onText(/^\/(?:whatsapp|wa)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    if (msg.chat?.type !== "private") {
      return bot.sendMessage(
        msg.chat.id,
        "🔒 Perintah /whatsapp hanya dapat digunakan di *chat pribadi* dengan bot demi keamanan QR & Pairing Code Anda.",
        {
          parse_mode: "Markdown",
          ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {})
        }
      );
    }

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    if (!WA_ENABLED) {
      return bot.sendMessage(msg.chat.id, "⚠️ Konektor WhatsApp sedang dimatikan di konfigurasi server (`WA_ENABLED=off`).", {
        parse_mode: "Markdown"
      });
    }

    const tgUserId = String(msg.from.id);
    const panel = buildMainPanel(tgUserId);
    await bot.sendMessage(msg.chat.id, panel.text, {
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: panel.keyboard }
    });
  });
}

/**
 * Intersep pesan teks di Telegram saat user sedang diminta mengetik nomor HP Pairing Code.
 * Dipanggil dari `bot/handlers.js` sebelum pesan masuk ke AI Telegram.
 * @returns {Promise<boolean>} `true` jika pesan sudah ditangani.
 */
async function handlePendingWhatsAppInput(msg) {
  if (!msg || msg.chat?.type !== "private" || !msg.from?.id || !msg.text) return false;
  const tgUserId = String(msg.from.id);
  const pending = pendingPhoneInput.get(tgUserId);
  if (!pending) return false;

  if (Date.now() > pending.expiresAt) {
    pendingPhoneInput.delete(tgUserId);
    return false;
  }

  const raw = String(msg.text || "").trim();
  if (/^(?:\/?batal|cancel)$/i.test(raw)) {
    pendingPhoneInput.delete(tgUserId);
    await ctx.bot.sendMessage(msg.chat.id, "ℹ️ Input nomor Pairing Code dibatalkan.");
    return true;
  }

  const check = normalizePhone(raw);
  if (!check.ok) {
    await ctx.bot.sendMessage(
      msg.chat.id,
      `❌ ${check.error}\nSilakan ketik ulang nomor WhatsApp Anda (mis. \`6281234567890\`), atau ketik *batal*.`,
      { parse_mode: "Markdown" }
    );
    return true;
  }

  pendingPhoneInput.delete(tgUserId);
  await startPairingLoginFlow(ctx.bot, tgUserId, msg.chat.id, check.phone);
  return true;
}

/**
 * Handler seluruh callback tombol inline `wa:*`.
 */
async function handleWhatsAppCallback(query) {
  const bot = ctx.bot;
  const data = String(query.data || "");
  const tgUserId = String(query.from?.id || "");
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;

  if (!tgUserId || !chatId || query.message?.chat?.type !== "private") {
    return bot.answerCallbackQuery(query.id, { text: "Gunakan /whatsapp di chat pribadi bot.", show_alert: true });
  }

  // Pastikan user memang sudah approved
  const access = await checkUserAccess({ chat: { id: chatId, type: "private" }, from: query.from });
  if (!access.allowed) {
    return bot.answerCallbackQuery(query.id, { text: "⛔ Akses belum disetujui.", show_alert: true });
  }

  if (data === "wa:panel") {
    const panel = buildMainPanel(tgUserId);
    await bot.answerCallbackQuery(query.id);
    return await safeEditOrSend(bot, chatId, messageId, panel.text, panel.keyboard);
  }

  if (data === "wa:qr") {
    await bot.answerCallbackQuery(query.id, { text: "Memulai login QR..." });
    return await startQrLoginFlow(bot, tgUserId, chatId);
  }

  if (data === "wa:pair") {
    cancelLoginSession(tgUserId, "beralih ke Pairing Code");
    const promptMsg = await bot.sendMessage(
      chatId,
      "🔢 *Login dengan Pairing Code*\n\n" +
        "Ketik nomor WhatsApp Anda dengan kode negara (contoh: `6281234567890` atau `081234567890`).\n" +
        "_Berlaku 2 menit._",
      {
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "wa:cancel_input" }]] }
      }
    );
    pendingPhoneInput.set(tgUserId, {
      chatId,
      promptMsgId: promptMsg.message_id,
      expiresAt: Date.now() + PENDING_INPUT_TTL_MS
    });
    return await bot.answerCallbackQuery(query.id);
  }

  if (data === "wa:cancel_input") {
    pendingPhoneInput.delete(tgUserId);
    await bot.answerCallbackQuery(query.id, { text: "Dibatalkan." });
    try {
      await bot.editMessageText("ℹ️ Input nomor Pairing Code dibatalkan.", {
        chat_id: chatId,
        message_id: messageId
      });
    } catch (_) {}
    return;
  }

  if (data === "wa:cancel_login") {
    pendingPhoneInput.delete(tgUserId);
    cancelLoginSession(tgUserId, "dibatalkan oleh pengguna");
    await bot.answerCallbackQuery(query.id, { text: "Proses login dibatalkan." });
    return;
  }

  if (data === "wa:toggle_ai") {
    const cur = loadUserState(tgUserId);
    const next = !cur.aiEnabled;
    updateUserState(tgUserId, { aiEnabled: next });
    const panel = buildMainPanel(tgUserId);
    await bot.answerCallbackQuery(query.id, {
      text: next ? "🟢 AI Auto-Reply WhatsApp AKTIF" : "🔴 AI Auto-Reply WhatsApp NONAKTIF"
    });
    return await safeEditOrSend(bot, chatId, messageId, panel.text, panel.keyboard);
  }

  if (data === "wa:toggle_rich") {
    const cur = loadUserState(tgUserId);
    const next = cur.richUi === false;
    updateUserState(tgUserId, { richUi: next });
    const panel = buildMainPanel(tgUserId);
    await bot.answerCallbackQuery(query.id, { text: `AI Rich UI: ${next ? "ON" : "OFF"}` });
    return await safeEditOrSend(bot, chatId, messageId, panel.text, panel.keyboard);
  }

  if (data === "wa:toggle_self") {
    const cur = loadUserState(tgUserId);
    const next = !cur.selfChatEnabled;
    updateUserState(tgUserId, { selfChatEnabled: next });
    const panel = buildMainPanel(tgUserId);
    await bot.answerCallbackQuery(query.id, {
      text: next ? "🪞 Self-Chat WA AKTIF" : "🪞 Self-Chat WA NONAKTIF"
    });
    return await safeEditOrSend(bot, chatId, messageId, panel.text, panel.keyboard);
  }

  if (data === "wa:reconnect") {
    await bot.answerCallbackQuery(query.id, { text: "Menyambungkan ulang..." });
    try {
      await reconnectSession(tgUserId);
      const panel = buildMainPanel(tgUserId);
      await safeEditOrSend(bot, chatId, messageId, panel.text, panel.keyboard);
    } catch (err) {
      await bot.sendMessage(chatId, `❌ Gagal reconnect: ${err.message}`);
    }
    return;
  }

  if (data === "wa:logout_confirm") {
    await bot.answerCallbackQuery(query.id);
    return await safeEditOrSend(
      bot,
      chatId,
      messageId,
      "⚠️ *Konfirmasi Logout WhatsApp*\n\n" +
        "Tindakan ini akan memutuskan tautan perangkat dan menghapus kredensial sesi WA lokal Anda. " +
        "(Riwayat memori & workspace kontak tidak dihapus).\n\nYakin ingin logout?",
      [
        [
          { text: "🚪 Ya, Logout & Putus", callback_data: "wa:logout_yes" },
          { text: "⬅️ Batal", callback_data: "wa:panel" }
        ]
      ]
    );
  }

  if (data === "wa:logout_yes") {
    await bot.answerCallbackQuery(query.id, { text: "Memutus sesi WhatsApp..." });
    pendingPhoneInput.delete(tgUserId);
    await cleanupLoginUiMessages(bot, tgUserId);
    await logoutSession(tgUserId);
    const panel = buildMainPanel(tgUserId);
    return await safeEditOrSend(bot, chatId, messageId, panel.text, panel.keyboard);
  }

  if (data.startsWith("wa:chats:")) {
    const page = Number(data.slice("wa:chats:".length)) || 0;
    const chatsPanel = buildChatsPanel(tgUserId, page);
    await bot.answerCallbackQuery(query.id);
    return await safeEditOrSend(bot, chatId, messageId, chatsPanel.text, chatsPanel.keyboard);
  }

  if (data.startsWith("wa:chat:")) {
    const contactKey = data.slice("wa:chat:".length);
    const detail = await buildContactDetailPanel(tgUserId, contactKey);
    await bot.answerCallbackQuery(query.id);
    return await safeEditOrSend(bot, chatId, messageId, detail.text, detail.keyboard);
  }

  if (data.startsWith("wa:c_toggle:")) {
    const contactKey = data.slice("wa:c_toggle:".length);
    const c = getContact(tgUserId, contactKey);
    if (!c) return bot.answerCallbackQuery(query.id, { text: "Kontak tidak ditemukan." });
    const nextMuted = !c.muted;
    setContactMuted(tgUserId, contactKey, nextMuted);
    await setChatPaused(c.sessionId, nextMuted).catch(() => {});
    await bot.answerCallbackQuery(query.id, {
      text: nextMuted ? "⏸️ AI dijeda untuk kontak ini." : "▶️ AI diaktifkan kembali untuk kontak ini."
    });
    const detail = await buildContactDetailPanel(tgUserId, contactKey);
    return await safeEditOrSend(bot, chatId, messageId, detail.text, detail.keyboard);
  }

  if (data.startsWith("wa:c_newtopic:")) {
    const contactKey = data.slice("wa:c_newtopic:".length);
    const c = getContact(tgUserId, contactKey);
    if (!c) return bot.answerCallbackQuery(query.id, { text: "Kontak tidak ditemukan." });
    await newTopic(c.sessionId);
    clearSessionTodos(c.sessionId);
    clearTurnTraces(c.sessionId);
    clearSessionApprovals(c.sessionId);
    invalidateMemorySnapshot(c.sessionId);
    await bot.answerCallbackQuery(query.id, { text: "🔄 Topik baru dimulai untuk kontak ini." });
    const detail = await buildContactDetailPanel(tgUserId, contactKey);
    return await safeEditOrSend(bot, chatId, messageId, detail.text, detail.keyboard);
  }

  if (data.startsWith("wa:c_stop:")) {
    const contactKey = data.slice("wa:c_stop:".length);
    const c = getContact(tgUserId, contactKey);
    if (!c) return bot.answerCallbackQuery(query.id, { text: "Kontak tidak ditemukan." });
    const ts = activeTurnSessions.get(c.sessionId);
    if (ts) {
      ts.cancelled = true;
      if (typeof ts.abort === "function") ts.abort();
    }
    cancelPendingAsks(c.sessionId, "dihentikan dari Telegram");
    await bot.answerCallbackQuery(query.id, { text: "🛑 Tugas AI dihentikan." });
    const detail = await buildContactDetailPanel(tgUserId, contactKey);
    return await safeEditOrSend(bot, chatId, messageId, detail.text, detail.keyboard);
  }

  await bot.answerCallbackQuery(query.id);
}

module.exports = {
  registerWhatsAppCommands,
  handleWhatsAppCallback,
  handlePendingWhatsAppInput,
  buildMainPanel,
  buildChatsPanel
};
