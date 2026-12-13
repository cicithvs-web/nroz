/**
 * bot/commands.js — Semua perintah slash (/start, /tasks, /config, ...) dan daftar menu perintah.
 */

const fs = require("fs");
const path = require("path");
const ctx = require("./context");
const {
  OWNER_ID,
  VALID_API_MODES,
  VALID_REASONING_EFFORTS,
  getConfig,
  updateConfig,
  resetConfig,
  parseFallbackModels,
  maskKey,
  isOwner
} = require("./config");
const { getTurnHistoryBudget } = require("./contextBudget");
const { DSH_VERSION, dshUserAgent, resolveDshApiMode } = require("../lib/dshClient");
const { replyText, startTyping, stopTyping } = require("./send");
const { turnQueue } = require("./turnQueue");
const { runQueued } = require("./queuedTurn");
const { getSessionId, checkUserAccess, handleAccessDenied } = require("./access");
const { getChatWorkspace, cleanupOldWorkspaceFiles } = require("./workspace");
const { buildMessagesWithSystem } = require("./prompt");
const { activeTurnSessions, executeAICompletionAndReply } = require("./agentLoop");
const {
  getHistoryForAI,
  getChatState,
  newTopic,
  saveBotConfig,
  resetBotConfig,
  getUserAccess,
  setUserAccess,
  setChatPaused
} = require("../dbHelper.js");
const { resetSandbox, getSandboxInfo } = require("../sandboxManager.js");
const { handleBackup, handleBackupFull, handleRestore } = require("./dbBackup");
const { listTasks, removeTask, formatInZone, REPEAT_LABEL } = require("../schedulerManager.js");
const skillsManager = require("../skillsManager.js");
const webhookManager = require("../webhookManager.js");
const { cancelPendingAsks } = require("../tools/ask");
const { clearSessionTodos } = require("../tools/todo");
const { invalidateMemorySnapshot, clearTurnTraces } = require("../workspaceMemoryManager.js");
const { getApprovalMode, setSessionApprovalMode, clearSessionApprovals } = require("../lib/toolHooks");
const {
  startDesktopTunnel,
  stopDesktopTunnel,
  captureDesktopScreenshot,
  getDesktopStatus
} = require("../desktopManager.js");

/** URL tunnel webhook yang sedang aktif (diset /webhookurl). */
let tunnelUrlCache = null;

/**
 * Menu perintah yang tampil saat user mengetik "/" di Telegram (setMyCommands).
 * Deskripsi maksimal 256 karakter; perintah hanya huruf kecil, angka, dan garis bawah.
 */
const PUBLIC_COMMANDS = [
  { command: "start", description: "Menu utama dan daftar fitur" },
  { command: "newtopic", description: "Mulai topik baru (bersihkan konteks obrolan)" },
  { command: "stop", description: "Hentikan pekerjaan AI yang sedang berjalan" },
  { command: "approval", description: "🛡️ Mode konfirmasi keamanan tool (smart/strict/off)" },
  { command: "tasks", description: "Lihat & batalkan pengingat dan pemantau web" },
  { command: "canceltask", description: "Batalkan tugas atau pengingat berdasarkan ID" },
  { command: "workspace", description: "Daftar file di workspace kamu" },
  { command: "desktop", description: "🖥️ Buka Layar Komputer Virtual (Live Web Desktop)" },
  { command: "stopdesktop", description: "🛑 Tutup link publik Live Desktop" },
  { command: "sandbox", description: "Status container sandbox Docker kamu" },
  { command: "resetsandbox", description: "Reset container sandbox jika error" },
  { command: "summary", description: "Ringkasan memori percakapan" },
  { command: "skills", description: "Katalog keahlian AI" },
  { command: "learn", description: "Simpan solusi terakhir sebagai keahlian baru" },
  { command: "clean", description: "Hapus semua file di workspace kamu" },
  { command: "whatsapp", description: "📱 Hubungkan & kelola WhatsApp AI Agent (QR / Pairing)" },
  { command: "pause", description: "Jeda respons bot di chat ini" },
  { command: "resume", description: "Aktifkan kembali respons bot" }
];

const OWNER_COMMANDS = [
  ...PUBLIC_COMMANDS,
  { command: "config", description: "👑 Lihat model, Base URL, API mode, API key" },
  { command: "setmodel", description: "👑 Ganti model AI" },
  { command: "setfallback", description: "👑 Set daftar model cadangan (bisa >1 model)" },
  { command: "setbaseurl", description: "👑 Ganti Base URL API" },
  { command: "setapimode", description: "👑 Ganti mode protokol wire DSH (auto/chat/anthropic/codex)" },
  { command: "setreasoning", description: "👑 Set level reasoning DSH (auto/none/low/medium/high/max)" },
  { command: "setapikey", description: "👑 Ganti API key" },
  { command: "resetconfig", description: "👑 Kembalikan pengaturan ke .env" },
  { command: "approve", description: "👑 Setujui akses user" },
  { command: "reject", description: "👑 Tolak/cabut akses user" },
  { command: "cleanall", description: "👑 Bersihkan workspace lama semua user" },
  { command: "backup", description: "👑 Backup database (kirim file .sql)" },
  { command: "backupfull", description: "👑 Backup penuh: database + workspace (.tar.gz)" },
  { command: "restore", description: "👑 Restore database dari file .sql" },
  { command: "hooks", description: "👑 Daftar webhook masuk" },
  { command: "addhook", description: "👑 Buat webhook baru: /addhook nama [notify|agent]" },
  { command: "delhook", description: "👑 Hapus webhook: /delhook nama" },
  { command: "webhookurl", description: "👑 Buka URL publik untuk webhook" }
];

/** Pasang menu perintah: umum untuk semua chat, versi lengkap untuk chat pribadi owner. */
async function registerBotCommands(bot) {
  try {
    await bot.setMyCommands(PUBLIC_COMMANDS);
    if (OWNER_ID) {
      await bot.setMyCommands(OWNER_COMMANDS, { scope: { type: "chat", chat_id: Number(OWNER_ID) } });
    }
    console.log(`[Bot] Menu perintah terpasang (${PUBLIC_COMMANDS.length} umum, ${OWNER_COMMANDS.length} owner).`);
  } catch (err) {
    console.warn("[Bot] Gagal memasang menu perintah:", err.message);
  }
}

/** Isi pesan /tasks plus tombol batal per tugas. */
function buildTasksMessage(sessionId) {
  const { reminders: rList, watchdogs: wList, agentTasks: aList } = listTasks(sessionId);
  if (rList.length === 0 && wList.length === 0 && aList.length === 0) {
    return {
      text:
        "⏰ *Tidak ada pengingat, pemantau, atau tugas terjadwal aktif.*\n\n" +
        "Kamu bisa meminta AI Agent membuat pengingat (misal: _ingatkan saya 15 menit lagi untuk meeting_), " +
        "pemantau web (misal: _pantau https://example.com tiap 10 menit_), atau tugas otonom terjadwal " +
        "(misal: _tiap pagi jam 7 cek harga emas dan laporkan perubahannya_).",
      keyboard: []
    };
  }

  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const noMd = (s) => String(s).replace(/[*_`\[\]]/g, "");
  let text = "📋 *Daftar Tugas & Pengingat Aktif:*\n\n";
  const keyboard = [];

  if (rList.length > 0) {
    text += "*⏰ Pengingat:*\n";
    rList.forEach((r, i) => {
      const repeat = r.repeat && r.repeat !== "none" ? ` · 🔁 ${REPEAT_LABEL[r.repeat]}` : "";
      text += `${i + 1}. "${noMd(clip(r.message, 80))}"\n    ${formatInZone(r.targetTime, r.timezone)}${repeat}\n`;
      keyboard.push([
        { text: `❌ Batalkan pengingat ${i + 1}: ${clip(r.message, 24)}`, callback_data: `task_cancel:${r.id}` }
      ]);
    });
    text += "\n";
  }

  if (aList.length > 0) {
    text += "*🤖 Tugas Agent Terjadwal (dikerjakan otomatis):*\n";
    aList.forEach((t, i) => {
      const repeat = t.repeat && t.repeat !== "none" ? ` · 🔁 ${REPEAT_LABEL[t.repeat]}` : "";
      text += `${i + 1}. "${noMd(clip(t.task, 80))}"\n    eksekusi: ${formatInZone(t.targetTime, t.timezone)}${repeat}\n`;
      keyboard.push([
        { text: `❌ Batalkan tugas ${i + 1}: ${clip(t.task, 24)}`, callback_data: `task_cancel:${t.id}` }
      ]);
    });
    text += "\n";
  }

  if (wList.length > 0) {
    text += "*🚨 Pemantau Web (Watchdog):*\n";
    wList.forEach((w, i) => {
      const status = w.isCurrentlyDown ? "🔴 down" : w.lastChecked ? "🟢 normal" : "⏳ belum dicek";
      const lastCheck = w.lastChecked ? formatInZone(w.lastChecked) : "belum";
      const healBadge = w.autoHealTask ? " · 🔧 Self-Healing" : "";
      text += `${i + 1}. ${noMd(w.url)}\n    tiap ${w.intervalMinutes} menit · ${status}${healBadge} · terakhir ${lastCheck}\n`;
      keyboard.push([
        {
          text: `❌ Hentikan pemantau ${i + 1}: ${clip(w.url.replace(/^https?:\/\//, ""), 24)}`,
          callback_data: `task_cancel:${w.id}`
        }
      ]);
    });
  }

  text += `\n_💡 Ketuk tombol di bawah untuk membatalkan, atau ketik /canceltask <id>._`;
  return { text, keyboard };
}

function registerCommands(bot) {
  bot.onText(/^\/start(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return; // Cegah bot merespons bot

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    let text =
      "Halo! Saya *Nroz AI Agent* 🤖\n\nSiap membantumu berdiskusi, mengeksekusi kode, memeriksa server VPS, browsing internet, mengelola proyek coding di *Persistent Docker Sandbox* terisolasi, serta berbagai fitur canggih:\n• 🎙️ *Voice Note Transcriber* (bicara langsung via pesan suara)\n• 📊 *Data Analyst & Code Intelligence* (`code_intel` AST, `ripgrep`, & grafik otomatis)\n• 🎥 *Remotion React Video Creator* (bikin video MP4 animasi dari React)\n• 🌐 *Instant Web Preview & Live Desktop* (link publik HTTPS & `noVNC` via Cloudflare Tunnel)\n• ⏰ *Pengingat & Self-Healing Watchdog* (Reminder, Cron Agent, & Pemantau Server)\n• 🎬 *Media Downloader & Converter* (yt-dlp & ffmpeg)\n\n*Perintah Tersedia:*\n• /newtopic : Mulai obrolan / topik baru\n• /stop : Hentikan pekerjaan AI yang sedang berjalan\n• /approval : Cek / atur mode gerbang keamanan tool (`smart`/`strict`/`off`)\n• /workspace : Cek daftar file di folder server kamu\n• /desktop & /stopdesktop : Buka / tutup layar komputer virtual live (`noVNC`)\n• /sandbox & /resetsandbox : Cek status atau reset container sandbox Docker\n• /tasks & /canceltask : Cek atau batalkan jadwal pengingat & pemantau web\n• /skills & /learn : Lihat katalog skill AI atau simpan skill baru\n• /summary : Lihat ringkasan memori percakapan\n• /clean : Hapus & bersihkan file di workspace kamu\n• /pause & /resume : Jeda / aktifkan respon bot";
    if (isOwner(msg)) {
      text +=
        "\n\n👑 *Menu Khusus Owner:*\n• /config : Cek & kelola Model, Fallback, Base URL, API Mode, Reasoning, & API Key\n• /setmodel, /setfallback, /setbaseurl, /setapimode, /setreasoning, /setapikey, /resetconfig\n• /hooks, /addhook, /delhook, /webhookurl : Kelola endpoint webhook masuk\n• /cleanall : Bersihkan semua workspace > 3 hari\n• /approve <id> & /reject <id> : Izinkan / cabut akses user\n• /backup, /backupfull, & /restore : Backup & restore database/workspace";
    }
    await replyText(msg, text);
  });

  // --- PERINTAH CEK ISI WORKSPACE PENGGUNA ---
  bot.onText(/^\/(?:workspace|myfiles|files)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const dir = getChatWorkspace(sessionId);

    try {
      const items = fs.readdirSync(dir);
      if (items.length === 0) {
        return replyText(
          msg,
          "📁 *Workspace kamu masih kosong.*\n\nKirimkan file dokumen, ZIP, script, atau gambar untuk mulai bekerja dengan AI Agent!"
        );
      }

      let fileList = [];
      let totalBytes = 0;

      for (const item of items) {
        const itemPath = path.join(dir, item);
        try {
          const stats = fs.statSync(itemPath);
          totalBytes += stats.size;
          const icon = stats.isDirectory() ? "📁" : "📄";
          const sizeStr = stats.isDirectory() ? "" : ` (${(stats.size / 1024).toFixed(1)} KB)`;
          fileList.push(`• ${icon} \`${item}\`${sizeStr}`);
        } catch (_) {
          fileList.push(`• ❓ \`${item}\``);
        }
      }

      const totalKb = (totalBytes / 1024).toFixed(1);
      await replyText(
        msg,
        `📁 *Isi Workspace Server Kamu:*\n\n` +
          `Lokasi: \`${dir}\`\n` +
          `Total item: ${items.length} (${totalKb} KB)\n\n` +
          fileList.join("\n") +
          `\n\n_💡 Ketik /clean kapan saja untuk membersihkan file ini._`
      );
    } catch (err) {
      await replyText(msg, `❌ Gagal membaca workspace: ${err.message}`);
    }
  });

  // --- PERINTAH CLEAN WORKSPACE (HAPUS FILE USER) ---
  bot.onText(/^\/(?:clean|cleanworkspace|clearfiles)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const dir = getChatWorkspace(sessionId);

    try {
      const items = fs.readdirSync(dir);
      if (items.length === 0) {
        return replyText(msg, "ℹ️ Workspace kamu sudah bersih (tidak ada file).");
      }

      let count = 0;
      for (const item of items) {
        const p = path.join(dir, item);
        fs.rmSync(p, { recursive: true, force: true });
        count++;
      }

      await replyText(
        msg,
        `🧹 *Workspace Dibersihkan!*\n\nBerhasil menghapus ${count} file/folder dari workspace kamu.`
      );
    } catch (err) {
      await replyText(msg, `❌ Gagal membersihkan workspace: ${err.message}`);
    }
  });

  // --- PERINTAH OWNER: CLEAN ALL WORKSPACES (> 3 HARI) ---
  bot.onText(/^\/cleanall(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const { deletedCount, freedBytes } = cleanupOldWorkspaceFiles(3);
    const freedMb = (freedBytes / (1024 * 1024)).toFixed(2);
    await replyText(
      msg,
      `🧹 *Pembersihan Global Workspace Selesai*\n\n` +
        `• File lama (> 3 hari) dihapus: ${deletedCount} item\n` +
        `• Kapasitas disk dibebaskan: ${freedMb} MB`
    );
  });

  // --- PERINTAH CEK STATUS SANDBOX DOCKER ---
  bot.onText(/^\/(?:sandbox|sbinfo)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const info = getSandboxInfo(sessionId);
    if (info.exists) {
      await replyText(
        msg,
        `🐳 *Status Unified Sandbox Docker Kamu (v3 Golden Image + Browser noVNC):*\n\n` +
          `• Container: \`${info.containerName}\`\n` +
          `• Info: \`${info.info}\`\n` +
          `• Workspace & Downloads: \`/workspace\` & \`/workspace/Downloads\`\n` +
          `• Browser GUI & CLI: **100% Menyatu** (\`DISPLAY=:99\`, \`CDP 127.0.0.1:9222\`, \`browser-cli\`, \`xdg-open\`)\n` +
          `• Shared Cache & Paket: \`/opt/shared\` (terhubung lintas sesi)\n` +
          `• Starter Templates: \`/opt/templates\` (\`fastapi-starter\`, \`node-ts-api\`, \`web-tailwind-starter\`, \`python-data-report\`)\n\n` +
          `_💡 Ketik /desktop untuk membuka layar live noVNC atau /resetsandbox jika sistem error._`
      );
    } else {
      await replyText(
        msg,
        `🐳 *Unified Sandbox Docker (v3 Golden Image + Browser noVNC):* Belum dinyalakan.\n` +
          `Container lengkap (Python 3.12, Node 22, FFmpeg, Pandas, FastAPI, Pandoc, Blender, + \`/opt/shared\`) akan otomatis menyala dalam <1 detik begitu dibutuhkan.`
      );
    }
  });

  // --- PERINTAH RESET DOCKER SANDBOX ---
  bot.onText(/^\/(?:resetsandbox|resetsb)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const ok = resetSandbox(sessionId);
    if (ok) {
      await replyText(
        msg,
        "🔄 *Container Sandbox Docker Berhasil Direset!*\n\nContainer lama telah dihapus. Saat kamu meminta AI menjalankan perintah lagi, container baru yang bersih akan dibuat secara otomatis."
      );
    } else {
      await replyText(msg, "ℹ️ Sandbox belum aktif atau sudah dalam keadaan bersih.");
    }
  });

  // --- PERINTAH DAFTAR PENGINGAT & WATCHDOG (dengan tombol batal) ---
  bot.onText(/^\/(?:tasks|reminders|jadwal)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const { text, keyboard } = buildTasksMessage(getSessionId(msg));
    await replyText(msg, text, keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {});
  });

  // --- PERINTAH BATALKAN PENGINGAT / WATCHDOG ---
  bot.onText(/^\/canceltask(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const taskId = match && match[1] ? match[1].trim() : "";
    if (!taskId) {
      return replyText(msg, "ℹ️ Format: `/canceltask <id_tugas>`\nLihat daftar ID dengan `/tasks`");
    }

    const sessionId = getSessionId(msg);
    const removed = removeTask(sessionId, taskId);
    if (removed) {
      await replyText(msg, `✅ Tugas \`${taskId}\` berhasil dibatalkan.`);
    } else {
      await replyText(msg, `❌ Tugas dengan ID \`${taskId}\` tidak ditemukan.`);
    }
  });

  // --- PERINTAH REM DARURAT: STOP / CANCEL PROSES MARATON AI ---
  bot.onText(/^\/(?:stop|cancel|abort)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const dropped = turnQueue.cancelPending(sessionId);
    const askedDropped = cancelPendingAsks(sessionId, "dihentikan lewat /stop");
    if (activeTurnSessions.has(sessionId)) {
      const ts = activeTurnSessions.get(sessionId);
      ts.cancelled = true;
      if (typeof ts.abort === "function") ts.abort();
      await replyText(
        msg,
        "🛑 Menghentikan proses AI yang sedang berjalan..." +
          (dropped ? `\n${dropped} pesan yang menunggu di antrean juga dibatalkan.` : "")
      );
    } else if (dropped) {
      await replyText(msg, `🛑 ${dropped} pesan yang menunggu di antrean dibatalkan.`);
    } else {
      await replyText(msg, "ℹ Tidak ada proses AI maraton yang sedang berjalan di sesi ini.");
    }
  });

  // --- PERINTAH MODE KEBIJAKAN PERSETUJUAN PRETOOLUSE (/approval) ---
  bot.onText(/^\/approval(?:@\w+)?(?:\s+(\S+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const arg = (match && match[1] ? match[1] : "").trim().toLowerCase();

    if (!arg) {
      const current = getApprovalMode(sessionId);
      await replyText(
        msg,
        `🛡️ *Mode PreToolUse Approval Sesi Ini:* \`${current}\`\n\n` +
          `Gunakan \`/approval <mode>\` untuk mengubah:\n` +
          `• \`smart\` *(default)* — coding normal bebas; hanya konfirmasi \`git push --force\`, \`rm -rf\` root workspace, \`npm/cargo publish\`, & deploy prod.\n` +
          `• \`strict\` — konfirmasi tambahan untuk semua \`git push\`, SSH eksternal, & HTTP mutasi.\n` +
          `• \`off\` — full-auto tanpa konfirmasi (tetap memblokir fork bomb & SSRF metadata).\n` +
          `• \`reset\` — kembali ke nilai bawaan \`.env\` & hapus whitelist sesi.`
      );
      return;
    }

    if (arg === "off" && !isOwner(msg)) {
      await replyText(msg, "⛔ Hanya Owner yang dapat menonaktifkan gerbang keamanan (`/approval off`).");
      return;
    }

    try {
      if (arg === "reset" || arg === "default") {
        clearSessionApprovals(sessionId);
      }
      const next = setSessionApprovalMode(sessionId, arg);
      await replyText(msg, `✅ Mode PreToolUse Approval untuk sesi ini diatur ke: *${next}*`);
    } catch (err) {
      await replyText(msg, `❌ ${err.message}`);
    }
  });

  bot.onText(/^\/newtopic(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return; // Cegah bot merespons bot

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    await newTopic(sessionId);
    clearSessionTodos(sessionId);
    clearTurnTraces(sessionId);
    clearSessionApprovals(sessionId);
    invalidateMemorySnapshot(sessionId);

    // Jika dipanggil di dalam Forum Topic Supergroup, coba hapus forum topic di Telegram secara otomatis
    if (msg.message_thread_id && msg.chat.type === "supergroup") {
      try {
        await ctx.bot.deleteForumTopic(msg.chat.id, msg.message_thread_id);
        return; // Topic forum Telegram dan seluruh pesannya berhasil terhapus
      } catch (err) {
        console.warn(
          "[Forum] Gagal menghapus topic forum Telegram (mungkin kurang hak admin manage topics):",
          err.message
        );
      }
    }

    const replyMsg = msg.message_thread_id ? "berhasil mengganti topic di forum ini." : "berhasil mengganti topic.";
    await replyText(msg, replyMsg);
  });

  // --- PERINTAH CEK RINGKASAN MEMORI TOPIK AKTIF ---
  bot.onText(/^\/summary(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const state = await getChatState(sessionId);
    if (!state.summary || state.summary.trim().length === 0) {
      return replyText(msg, "ℹ️ Belum ada ringkasan memori untuk topik ini (obrolan masih sedikit atau baru dimulai).");
    }
    await replyText(msg, `📝 *Ringkasan Memori Topik Saat Ini:*\n\n${state.summary}`);
  });

  // --- PERINTAH KATALOG SKILL AKTIF (GLOBAL & WORKSPACE) ---
  bot.onText(/^\/(?:skills|keahlian)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const allSkills = skillsManager.listSkills(sessionId);
    const globals = allSkills.filter((s) => s.scope !== "workspace");
    const userLearned = allSkills.filter((s) => s.scope === "workspace");

    let reply = `📚 *Katalog Keahlian AI (@NrozBot)*\n\n`;
    reply += `🌐 *Keahlian Bawaan Sistem (${globals.length}):*\n`;
    for (const s of globals) {
      reply += `• \`${s.name}\`: ${s.description}\n`;
    }

    reply += `\n👤 *Keahlian Khusus Kamu (${userLearned.length}):*\n`;
    if (userLearned.length === 0) {
      reply += `_(Belum ada keahlian khusus yang dipelajari. Gunakan /learn [topik] untuk merekam keahlian baru.)_\n`;
    } else {
      for (const s of userLearned) {
        reply += `• \`${s.name}\`: ${s.description}\n`;
      }
    }

    reply += `\n💡 Tips: AI membaca panduan skill secara otomatis menggunakan tool \`read_skill\`.`;
    await replyText(msg, reply);
  });

  // --- PERINTAH /learn (REKAM KEAHLIAN / RESEP BARU DARI PENGALAMAN) ---
  bot.onText(/^\/learn(?:@\w+)?(?:\s+([\s\S]+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const topic = match && match[1] ? match[1].trim() : "";
    const promptInstruction = topic
      ? `Rangkum dan dokumentasikan seluruh langkah, konfigurasi, dan solusi yang telah kita lakukan mengenai '${topic}' menjadi sebuah keahlian baru menggunakan tool 'save_skill'. Tuliskan panduan teknis yang presisi, perintah terminal yang berhasil, dan template kodenya.`
      : `Rangkum dan dokumentasikan solusi atau alur kerja terbaik dari percakapan kita baru-baru ini menjadi sebuah keahlian baru menggunakan tool 'save_skill'. Tuliskan panduan teknis yang presisi, perintah terminal yang berhasil, dan template kodenya.`;

    await replyText(
      msg,
      `🧠 *Mempelajari Keahlian Baru...*\nAI sedang menganalisis pengalaman obrolan dan menyusun file SOP di folder \`/workspace/skills/\` kamu.`
    );

    await runQueued(msg, sessionId, async () => {
      const typing = startTyping(msg.chat.id, msg.message_thread_id);
      try {
        await executeAICompletionAndReply({
          msg,
          sessionId,
          messages: buildMessagesWithSystem(await getHistoryForAI(sessionId, getTurnHistoryBudget()), sessionId),
          userPromptForFiles: promptInstruction,
          typing
        });
      } catch (err) {
        console.error("LEARN ERROR:", err);
        await replyText(msg, "Gagal mempelajari keahlian baru.");
      } finally {
        stopTyping(typing);
      }
    });
  });

  // --- PERINTAH PAUSE (Jeda Bot untuk Diskusi Sesama Member) ---
  bot.onText(/^\/pause(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    await setChatPaused(sessionId, true);

    const scopeText = msg.message_thread_id
      ? "di topik forum ini"
      : msg.chat.type === "private"
        ? "di chat pribadi ini"
        : "di grup ini";

    await replyText(
      msg,
      `⏸️ *Bot dijeda ${scopeText}.*\n\nBot tidak akan merespons pesan biasa agar kalian bebas berdiskusi.\nKetik \`/resume\` kapan saja untuk mengaktifkan kembali bot.`
    );
  });

  // --- PERINTAH RESUME (Aktifkan Kembali Bot) ---
  bot.onText(/^\/resume(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    await setChatPaused(sessionId, false);

    const scopeText = msg.message_thread_id
      ? "di topik forum ini"
      : msg.chat.type === "private"
        ? "di chat pribadi ini"
        : "di grup ini";

    await replyText(
      msg,
      `▶️ *Bot kembali aktif ${scopeText}!*\n\nSilakan ajukan pertanyaan atau berdiskusi seperti biasa.`
    );
  });

  // --- PERINTAH OWNER: LIHAT PENGATURAN ---
  bot.onText(/^\/(?:config|settings)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const currentConfig = getConfig();
    const resolvedMode = resolveDshApiMode(currentConfig);
    const modeLabel =
      (currentConfig.apiMode || "auto") === "auto"
        ? `\`auto\` → \`${resolvedMode}\``
        : `\`${currentConfig.apiMode}\``;
    const fbDisplay =
      currentConfig.fallbackModels && currentConfig.fallbackModels.length > 0
        ? currentConfig.fallbackModels.map((m, idx) => `${idx + 1}. \`${m}\``).join(" → ")
        : "`(belum diatur)`";
    const text = `⚙️ *Pengaturan Nroz AI Bot (DeepSeek Harness Wire v${DSH_VERSION})*

• *Client Identity:* \`${dshUserAgent()}\` _(tanpa SDK fingerprint)_
• *API Wire Mode:* ${modeLabel}
• *Reasoning Effort:* \`${currentConfig.reasoningEffort || "auto"}\`
• *Model Utama:* \`${currentConfig.model || "(belum diatur)"}\`
• *Fallback Model:* ${fbDisplay}
• *Base URL:* \`${currentConfig.baseUrl || "(belum diatur)"}\`
• *API Key:* \`${maskKey(currentConfig.apiKey)}\`
• *PreToolUse Approval:* \`${getApprovalMode(getSessionId(msg))}\`
• *Owner ID:* \`${OWNER_ID}\`

*Perintah untuk mengubah:*
• \`/setmodel <nama_model>\`
Contoh: \`/setmodel gpt-4o\`

• \`/setfallback <model1> [model2] ...\`
Contoh: \`/setfallback glm/glm-5.3-flash deepseek/deepseek-v4.1-flash-1017 anthropic/haiku-5.5\`
_(Ketik \`/setfallback off\` untuk menonaktifkan fallback)_

• \`/setbaseurl <url>\`
Contoh: \`/setbaseurl https://router.clouvia.id/v1\`

• \`/setapimode <auto|chat_completions|anthropic_messages|codex_responses>\`
Contoh: \`/setapimode auto\`

• \`/setreasoning <auto|none|low|medium|high|xhigh|max>\`
Contoh: \`/setreasoning medium\`

• \`/approval <smart|strict|off|reset>\`
Atur mode konfirmasi keamanan tool (\`PreToolUse\`)

• \`/setapikey <api_key>\`
Contoh: \`/setapikey clv_live_xxxxxx\`

• \`/approve <user_id>\`
Setujui akses pengguna secara manual

• \`/reject <user_id>\`
Tolak atau cabut akses pengguna

• \`/resetconfig\`
Kembalikan ke pengaturan awal dari .env`;

    await replyText(msg, text);
  });

  // --- PERINTAH OWNER: UBAH MODEL ---
  bot.onText(/^\/setmodel(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const newModel = match[1]?.trim();
    if (!newModel) {
      return replyText(
        msg,
        "Format salah. Silakan ketik:\n`/setmodel <nama_model>`\n\nContoh:\n`/setmodel gpt-4o`\n`/setmodel qwen-3.8-max-thinking-agentic`"
      );
    }

    updateConfig({ model: newModel });
    try {
      await saveBotConfig(getConfig());
    } catch (err) {
      console.warn("[Config] Gagal simpan ke PostgreSQL:", err.message);
    }

    await replyText(msg, `✅ *Model AI berhasil diubah!*\n\nModel aktif sekarang:\n\`${newModel}\``);
  });

  // --- PERINTAH OWNER: UBAH FALLBACK MODEL (BISA BANYAK MODEL) ---
  bot.onText(/^\/setfallback(?:@\w+)?(?:\s+([\s\S]+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const rawArg = (match[1] || "").trim();
    if (!rawArg) {
      const current = getConfig().fallbackModels || [];
      const curText = current.length
        ? current.map((m, i) => `${i + 1}. \`${m}\``).join("\n")
        : "_(Belum ada model cadangan)_";
      return replyText(
        msg,
        `🛡️ *Daftar Fallback Model Saat Ini:*\n${curText}\n\n` +
          `*Cara mengatur (bisa 1 atau beberapa model berurutan):*\n` +
          `\`/setfallback glm/glm-5.3-flash deepseek/deepseek-v4.1-flash-1017 anthropic/haiku-5.5 openai/gpt-6-luna\`\n\n` +
          `Atau ketik \`/setfallback off\` untuk mengosongkan daftar fallback.`
      );
    }

    const models = parseFallbackModels(rawArg);
    updateConfig({ fallbackModels: models });
    try {
      await saveBotConfig(getConfig());
    } catch (err) {
      console.warn("[Config] Gagal simpan fallbackModels ke PostgreSQL:", err.message);
    }

    if (models.length === 0) {
      return replyText(msg, "ℹ️ *Fallback Model dinonaktifkan* (daftar model cadangan dikosongkan).");
    }

    const formatted = models.map((m, idx) => `${idx + 1}. \`${m}\``).join("\n");
    await replyText(
      msg,
      `✅ *Daftar Fallback Model berhasil diperbarui (${models.length} model)!*\n\n` +
        `Urutan prioritas model cadangan saat model utama gangguan:\n${formatted}`
    );
  });

  // --- PERINTAH OWNER: UBAH BASE URL ---
  bot.onText(/^\/setbaseurl(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    let newUrl = match[1]?.trim();
    if (!newUrl) {
      return replyText(
        msg,
        "Format salah. Silakan ketik:\n`/setbaseurl <url>`\n\nContoh:\n`/setbaseurl https://router.clouvia.id/v1`\n`/setbaseurl https://api.openai.com/v1`"
      );
    }

    newUrl = newUrl.replace(/\/+$/, "");
    updateConfig({ baseUrl: newUrl });
    try {
      await saveBotConfig(getConfig());
    } catch (err) {
      console.warn("[Config] Gagal simpan ke PostgreSQL:", err.message);
    }

    await replyText(msg, `✅ *Base URL berhasil diubah!*\n\nBase URL aktif sekarang:\n\`${newUrl}\``);
  });

  // --- PERINTAH OWNER: UBAH API WIRE MODE (DEEPSEEK HARNESS MULTI-WIRE) ---
  bot.onText(/^\/setapimode(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const rawMode = (match[1] || "").trim().toLowerCase();
    const aliasMap = {
      chat: "chat_completions",
      openai: "chat_completions",
      anthropic: "anthropic_messages",
      deepseek: "anthropic_messages",
      dsh: "anthropic_messages",
      messages: "anthropic_messages",
      codex: "codex_responses",
      responses: "codex_responses"
    };
    const resolvedInput = aliasMap[rawMode] || rawMode;
    if (!resolvedInput || !VALID_API_MODES.has(resolvedInput)) {
      return replyText(
        msg,
        "Format salah. Pilih salah satu mode kawat DeepSeek Harness:\n" +
          "• `/setapimode auto` _(deteksi otomatis dari URL/model)_\n" +
          "• `/setapimode chat_completions` _(`/chat/completions`)_\n" +
          "• `/setapimode anthropic_messages` _(`/v1/messages` — DeepSeek & Anthropic Messages)_\n" +
          "• `/setapimode codex_responses` _(`/responses`)_"
      );
    }

    const updated = updateConfig({ apiMode: resolvedInput });
    try {
      await saveBotConfig(updated);
    } catch (err) {
      console.warn("[Config] Gagal simpan apiMode ke PostgreSQL:", err.message);
    }

    const activeWire = resolveDshApiMode(updated);
    await replyText(
      msg,
      `✅ *API Wire Mode DeepSeek Harness diperbarui!*\n\n• Pengaturan: \`${updated.apiMode}\`\n• Protokol aktif saat ini: \`${activeWire}\``
    );
  });

  // --- PERINTAH OWNER: UBAH REASONING EFFORT ---
  bot.onText(/^\/setreasoning(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const rawEff = (match[1] || "").trim().toLowerCase();
    const mapped = rawEff === "off" ? "none" : rawEff;
    if (!mapped || !VALID_REASONING_EFFORTS.has(mapped)) {
      return replyText(
        msg,
        "Format salah. Pilih level reasoning:\n" +
          "`/setreasoning <auto|none|minimal|low|medium|high|xhigh|max>`"
      );
    }

    const updated = updateConfig({ reasoningEffort: mapped });
    try {
      await saveBotConfig(updated);
    } catch (err) {
      console.warn("[Config] Gagal simpan reasoningEffort ke PostgreSQL:", err.message);
    }

    await replyText(msg, `✅ *Reasoning Effort diperbarui!*\n\nLevel aktif: \`${updated.reasoningEffort}\``);
  });

  // --- PERINTAH OWNER: UBAH API KEY ---
  bot.onText(/^\/setapikey(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    // Jika dikirim di grup, coba hapus demi keamanan kredensial
    if (msg.chat.type !== "private") {
      try {
        await ctx.bot.deleteMessage(msg.chat.id, msg.message_id);
      } catch {}
    }

    const newKey = match[1]?.trim();
    if (!newKey) {
      return replyText(
        msg,
        "Format salah. Silakan ketik:\n`/setapikey <key>`\n\nContoh:\n`/setapikey clv_live_xxxxxx`\n\n_💡 Tips: Sangat disarankan kirim di chat pribadi (private) dengan bot._"
      );
    }

    updateConfig({ apiKey: newKey });
    try {
      await saveBotConfig(getConfig());
    } catch (err) {
      console.warn("[Config] Gagal simpan ke PostgreSQL:", err.message);
    }

    await replyText(msg, `✅ *API Key berhasil diperbarui!*\n\nAPI Key aktif sekarang:\n\`${maskKey(newKey)}\``);
  });

  // --- PERINTAH OWNER: BACKUP DATABASE ---
  bot.onText(/^\/backup(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }
    await handleBackup(msg);
  });

  // --- PERINTAH OWNER: FULL BACKUP (DATABASE + WORKSPACE) ---
  bot.onText(/^\/backupfull(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }
    await handleBackupFull(msg);
  });

  // --- PERINTAH OWNER: RESTORE DATABASE ---
  bot.onText(/^\/restore(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const doc = msg.reply_to_message && msg.reply_to_message.document;
    if (!doc) {
      return replyText(
        msg,
        "Cara restore database:\n\n" +
          "1. Kirim file `.sql` hasil /backup dengan caption `/restore`, atau\n" +
          "2. Reply pesan berisi file backup dengan perintah `/restore`.\n\n" +
          "⚠️ Data saat ini akan *ditimpa* oleh isi backup."
        );
    }
    await handleRestore(msg, doc);
  });

  // --- PERINTAH OWNER: APPROVE PENGGUNA MANUAL ---
  bot.onText(/^\/approve(?:@\w+)?(?:\s+(\d+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const targetId = match[1]?.trim();
    if (!targetId) {
      return replyText(msg, "Format salah. Contoh:\n`/approve 12345678`");
    }

    const userAccess = await getUserAccess(targetId);
    await setUserAccess(targetId, "approved", userAccess || {});
    await replyText(msg, `✅ User ID \`${targetId}\` berhasil disetujui.`);

    try {
      await ctx.bot.sendMessage(
        targetId,
        "🎉 *Kabar baik!*\n\nAkses Anda telah disetujui oleh Owner. Sekarang Anda dapat menggunakan seluruh fitur Nroz AI!\n\nKetik /start atau kirim pesan untuk memulai.",
        { parse_mode: "Markdown" }
      );
    } catch {}
  });

  // --- PERINTAH OWNER: REJECT PENGGUNA MANUAL ---
  bot.onText(/^\/reject(?:@\w+)?(?:\s+(\d+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const targetId = match[1]?.trim();
    if (!targetId) {
      return replyText(msg, "Format salah. Contoh:\n`/reject 12345678`");
    }

    const userAccess = await getUserAccess(targetId);
    await setUserAccess(targetId, "rejected", userAccess || {});
    await replyText(msg, `❌ User ID \`${targetId}\` telah ditolak/dicabut aksesnya.`);

    try {
      await ctx.bot.sendMessage(
        targetId,
        "⛔ *Pemberitahuan*\n\nAkses Anda ke bot ini telah dinonaktifkan oleh Owner.",
        { parse_mode: "Markdown" }
      );
    } catch {}
  });

  // --- PERINTAH OWNER: RESET KE DEFAULT .ENV ---
  bot.onText(/^\/resetconfig(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const currentConfig = resetConfig();
    try {
      await resetBotConfig();
    } catch (err) {
      console.warn("[Config] Gagal reset di PostgreSQL:", err.message);
    }

    await replyText(
      msg,
      `🔄 *Pengaturan telah direset ke default .env!*\n\n• Model: \`${currentConfig.model}\`\n• Base URL: \`${currentConfig.baseUrl}\`\n• API Key: \`${maskKey(currentConfig.apiKey)}\``
    );
  });

  // --- PERINTAH OWNER: BUAT WEBHOOK BARU ---
  bot.onText(/^\/addhook(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const argStr = (match[1] || "").trim();
    const parts = argStr.split(/\s+/).filter(Boolean);
    if (parts.length === 0) {
      return replyText(
        msg,
        "Format salah. Contoh:\n`/addhook github agent`\n`/addhook form_klien notify`\n\n" +
          "• mode `notify`: payload diteruskan ke chat sebagai pesan\n" +
          "• mode `agent`: payload membangunkan AI Agent untuk ditindaklanjuti"
      );
    }
    const [name, modeRaw] = parts;
    const mode = (modeRaw || "notify").toLowerCase();

    try {
      const hook = webhookManager.addHook({
        name,
        mode,
        sessionId: getSessionId(msg),
        chatId: msg.chat.id,
        threadId: msg.message_thread_id || null
      });
      const tunnelHint = tunnelUrlCache
        ? `\n\n🔗 URL webhook:\n\`${webhookManager.hookUrlByName(hook.name, tunnelUrlCache)}\``
        : `\n\nℹ️ URL publik belum dibuka. Jalankan /webhookurl untuk mendapatkan link-nya.`;
      await replyText(
        msg,
        `🔗 *Webhook \`${hook.name}\` dibuat* (mode: ${hook.mode})\n\n` +
          `Kirim event: \`POST /h/<token>\` (token acak 32-hex, body JSON/teks maks 64 KB).${tunnelHint}`
      );
    } catch (err) {
      await replyText(msg, `❌ Gagal membuat webhook: ${err.message}`);
    }
  });

  // --- PERINTAH OWNER: DAFTAR WEBHOOK ---
  bot.onText(/^\/hooks(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const hooks = webhookManager.listHooks();
    if (hooks.length === 0) {
      return replyText(msg, "ℹ️ Belum ada webhook. Buat dengan `/addhook <nama> [notify|agent]`.");
    }
    const lines = hooks.map((h, i) => {
      const last = h.lastFiredAt ? formatInZone(h.lastFiredAt) : "belum pernah";
      return `${i + 1}. \`${h.name}\` (mode ${h.mode}) → chat ${h.chatId}${h.threadId ? ` topic ${h.threadId}` : ""}\n` +
        `    ${h.fireCount} event · terakhir: ${last}`;
    });
    await replyText(msg, `🔗 *Webhook Aktif (${hooks.length}):*\n\n${lines.join("\n")}\n\n_Hapus dengan /delhook <nama>, buka URL publik dengan /webhookurl._`);
  });

  // --- PERINTAH OWNER: HAPUS WEBHOOK ---
  bot.onText(/^\/delhook(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }
    const name = (match[1] || "").trim();
    if (!name) {
      return replyText(msg, "Format: `/delhook <nama>`\nLihat daftar dengan /hooks");
    }
    const removed = webhookManager.removeHook(name);
    await replyText(msg, removed ? `✅ Webhook \`${name}\` dihapus.` : `❌ Webhook \`${name}\` tidak ditemukan.`);
  });

  // --- PERINTAH OWNER: BUKA URL PUBLIK WEBHOOK (CLOUDFLARE TUNNEL) ---
  bot.onText(/^\/webhookurl(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const hooks = webhookManager.listHooks();
    if (hooks.length === 0) {
      return replyText(msg, "ℹ️ Belum ada webhook. Buat dulu dengan `/addhook <nama> [notify|agent]`.");
    }

    await replyText(msg, "⏳ Membuka Cloudflare Tunnel untuk webhook (±30 detik)...");
    try {
      const url = await webhookManager.ensureTunnel();
      tunnelUrlCache = url;
      const lines = webhookManager
        .listHooks()
        .map((h) => `• \`${h.name}\` (${h.mode}):\n\`${webhookManager.hookUrlByName(h.name, url)}\``);
      await replyText(
        msg,
        `🌐 *URL Publik Webhook Aktif:*\n\n${lines.join("\n")}\n\n` +
          `_Catatan: quick tunnel mendapat hostname acak — jalankan ulang /webhookurl setiap kali bot direstart. ` +
          `Untuk URL permanen, arahkan reverse proxy/named tunnel milikmu ke 127.0.0.1:${webhookManager.WEBHOOK_PORT}._`
      );
    } catch (err) {
      await replyText(msg, `❌ Gagal membuka tunnel: ${err.message}`);
    }
  });

  // --- PERINTAH: BUKA LIVE VIRTUAL DESKTOP (noVNC DI DALAM SANDBOX SESI) ---
  bot.onText(/^\/desktop(?:@\w+)?(?:\s+(\d+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    const access = await checkUserAccess(msg);
    if (!access.allowed) return handleAccessDenied(msg, access.status);

    const sessionId = getSessionId(msg);
    const duration = Math.min(Math.max(Number(match[1]) || 120, 5), 1440);
    await replyText(msg, "🖥️ Menyiapkan Layar Komputer Virtual di dalam Sandbox kamu & membuka Link Live Desktop...");
    try {
      const tunnel = await startDesktopTunnel(duration, { sessionId });
      const status = await getDesktopStatus(sessionId);
      const shot = await captureDesktopScreenshot({ withGrid: false, sessionId });
      const tabText =
        status.tabs.length > 0
          ? status.tabs
              .slice(0, 6)
              .map((t) => `• ${t.index}. ${t.title} — ${t.url}`)
              .join("\n")
          : "• (Belum ada halaman web dibuka)";

      const caption =
        `🖥️ *Unified Komputer Virtual Aktif (${status.containerName})!*\n\n` +
        `• Resolusi: \`${status.resolution}\` (100% satu mesin dengan terminal CLI)\n` +
        `• Durasi Link: ${duration} menit\n` +
        `• 🔗 *Link Live Desktop (HP/Laptop):*\n${tunnel.url}\n\n` +
        `🌐 *Tab Browser Terbuka (${status.tabs.length}):*\n${tabText}\n\n` +
        `_Semua login web, callback localhost CLI, & file download (/workspace/Downloads) langsung sinkron dengan terminal sandbox. Ketik /stopdesktop untuk menutup link publik._`;

      const sendOpts = {
        caption: caption.slice(0, 1020),
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [[{ text: "🖥️ Buka Layar Komputer (Live)", url: tunnel.url }]]
        }
      };
      if (msg.message_thread_id) sendOpts.message_thread_id = msg.message_thread_id;

      try {
        await bot.sendPhoto(msg.chat.id, shot.rawBuffer, sendOpts, {
          filename: "desktop.png",
          contentType: "image/png"
        });
      } catch (_) {
        delete sendOpts.parse_mode;
        await bot.sendPhoto(msg.chat.id, shot.rawBuffer, sendOpts, {
          filename: "desktop.png",
          contentType: "image/png"
        });
      }
    } catch (err) {
      await replyText(msg, `❌ Gagal menyalakan Live Desktop: ${err.message}`);
    }
  });

  // --- PERINTAH: TUTUP LINK TUNNEL LIVE DESKTOP ---
  bot.onText(/^\/stopdesktop(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    const access = await checkUserAccess(msg);
    if (!access.allowed) return handleAccessDenied(msg, access.status);

    const sessionId = getSessionId(msg);
    const stopped = stopDesktopTunnel(sessionId);
    await replyText(
      msg,
      stopped
        ? "🛑 Link publik Live Desktop telah ditutup. (Komputer & tab browser tetap hidup di latar belakang)."
        : "ℹ️ Tidak ada link publik Live Desktop yang sedang terbuka."
    );
  });

  // --- PERINTAH: KONEKTOR WHATSAPP (QR / PAIRING / KELOLA CHAT WA) ---
  const { registerWhatsAppCommands } = require("../whatsapp");
  registerWhatsAppCommands(bot);
}

module.exports = { registerCommands, registerBotCommands, buildTasksMessage, PUBLIC_COMMANDS, OWNER_COMMANDS };
