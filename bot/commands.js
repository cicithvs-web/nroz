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
  listProviders,
  upsertProvider,
  setProviderFallbackModels,
  removeProvider,
  getClientForProvider,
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
  collectSessionProgressSnapshot,
  formatInstantStatusReport,
  generateReadOnlyProgressSummary
} = require("./progressMonitor");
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
const { clearTerminalStreamsForSession } = require("./terminalStream");
const { clearBackgroundJobsForSession } = require("../tools/shell");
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
  { command: "status", description: "📡 Cek progres live AI (/status ai untuk ringkasan AI)" },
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
  { command: "config", description: "👑 Lihat pengaturan Default & Provider Cadangan" },
  { command: "provider", description: "👑 Kelola provider cadangan (add/fallback/del/test)" },
  { command: "setmodel", description: "👑 Ganti model utama Default" },
  { command: "setfallback", description: "👑 Set fallback model Default (sebelum pindah provider)" },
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
      "Halo! Saya *Nroz AI Agent* 🤖\n\nSiap membantumu berdiskusi, mengeksekusi kode, memeriksa server VPS, browsing internet, mengelola proyek coding di *Persistent Docker Sandbox* terisolasi, serta berbagai fitur canggih:\n• 🎙️ *Voice Note Transcriber* (bicara langsung via pesan suara)\n• 📊 *Data Analyst & Code Intelligence* (`code_intel` Stateful LSP TS/Python, AST, `ripgrep`, & grafik otomatis)\n• 📱 *WhatsApp AI Agent* (hubung multi-sesi WhatsApp via QR / Pairing Code)\n• 🎥 *Remotion React Video Creator* (bikin video MP4 animasi dari React)\n• 🌐 *Instant Web Preview & Live Desktop* (link publik HTTPS & `noVNC` via Cloudflare Tunnel)\n• ⏰ *Pengingat & Self-Healing Watchdog* (Reminder, Cron Agent, & Pemantau Server)\n• 🎬 *Media Downloader & Converter* (yt-dlp & ffmpeg)\n\n*Perintah Tersedia:*\n• /newtopic : Mulai obrolan / topik baru\n• /status : Cek status & progres live AI (`/status ai` untuk kabar singkat dari AI)\n• /stop : Hentikan pekerjaan AI yang sedang berjalan\n• /approval : Cek / atur mode gerbang keamanan tool (`smart`/`strict`/`off`)\n• /workspace : Cek daftar file di folder server kamu\n• /desktop & /stopdesktop : Buka / tutup layar komputer virtual live (`noVNC`)\n• /sandbox & /resetsandbox : Cek status atau reset container sandbox Docker\n• /tasks & /canceltask : Cek atau batalkan jadwal pengingat & pemantau web\n• /skills & /learn : Lihat katalog skill AI atau simpan skill baru\n• /summary : Lihat ringkasan memori percakapan\n• /clean : Hapus & bersihkan file di workspace kamu\n• /whatsapp (alias /wa) : Hubungkan & kelola WhatsApp AI Agent (QR / Pairing Code)\n• /pause & /resume : Jeda / aktifkan respon bot";
    if (isOwner(msg)) {
      text +=
        "\n\n👑 *Menu Khusus Owner:*\n• /config : Cek pengaturan Default & Provider Cadangan (Model, Fallback, Base URL, API Mode, Reasoning, API Key)\n• /provider : Kelola provider cadangan lintas-URL/API Key (`add`, `fallback`, `del`, `test`)\n• /setmodel, /setfallback, /setbaseurl, /setapimode, /setreasoning, /setapikey, /resetconfig\n• /hooks, /addhook, /delhook, /webhookurl : Kelola endpoint webhook masuk\n• /cleanall : Bersihkan semua workspace > 3 hari\n• /approve <id> & /reject <id> : Izinkan / cabut akses user\n• /backup, /backupfull, & /restore : Backup & restore database/workspace";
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

      clearTerminalStreamsForSession(sessionId, { chatId: msg.chat.id });
      clearBackgroundJobsForSession(sessionId);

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
    clearTerminalStreamsForSession(sessionId, { chatId: msg.chat.id });
    clearBackgroundJobsForSession(sessionId);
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

  // --- PERINTAH PANTAU PROGRES LIVE: /status & /status ai ---
  bot.onText(/^\/status(?:@\w+)?(?:\s+(\S+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    const mode = String(match?.[1] || "").trim().toLowerCase();
    const turnState = activeTurnSessions.get(sessionId) || null;
    const snap = collectSessionProgressSnapshot(sessionId, turnState);

    if (mode === "ai" || mode === "narrate" || mode === "summary") {
      if (!snap.active && snap.activeJobs.length === 0) {
        return replyText(msg, formatInstantStatusReport(snap));
      }
      const aiRes = await generateReadOnlyProgressSummary(snap);
      if (aiRes.ok) {
        if (turnState) {
          turnState.lastNarratorSummary = aiRes.summary;
          turnState.lastNarratorAt = Date.now();
        }
        return replyText(msg, formatInstantStatusReport(snap, { aiSummary: aiRes.summary, aiModel: aiRes.usedModel }));
      }
      return replyText(
        msg,
        `${formatInstantStatusReport(snap)}\n\n⚠️ _Ringkasan AI sementara gagal (${aiRes.error}); status lokal tetap akurat._`
      );
    }

    return replyText(msg, formatInstantStatusReport(snap));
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
    const provs = listProviders();
    const provDisplay =
      provs.length > 0
        ? provs
            .map((p) => {
              const mods = p.models.length ? p.models.map((m) => `\`${m}\``).join(", ") : "_(belum ada model)_";
              const st = p.healthy ? "" : ` _(cooldown ${p.cooldownSec}s)_`;
              return `  ${p.order}. *${p.name}*${st}: ${mods}`;
            })
            .join("\n")
        : "  _(0 provider cadangan)_";
    const text = `⚙️ *Pengaturan Nroz AI Bot (DeepSeek Harness Wire v${DSH_VERSION})*

*1. Default (Utama):*
• *Client Identity:* \`${dshUserAgent()}\` _(tanpa SDK fingerprint)_
• *Model Utama:* \`${currentConfig.model || "(belum diatur)"}\`
• *Fallback Default:* ${fbDisplay}
• *Base URL:* \`${currentConfig.baseUrl || "(belum diatur)"}\`
• *API Key:* \`${maskKey(currentConfig.apiKey)}\`
• *API Wire Mode:* ${modeLabel}
• *Reasoning Effort:* \`${currentConfig.reasoningEffort || "auto"}\`

*2. Provider Cadangan (${provs.length}):*
${provDisplay}
_(Urutan error: Model Utama → Fallback Default → Provider #1 → Provider #2 → ...)_

• *PreToolUse Approval:* \`${getApprovalMode(getSessionId(msg))}\`
• *Owner ID:* \`${OWNER_ID}\`

*Perintah Default:*
• \`/setmodel <model>\` | \`/setfallback <model1> [model2] ...\`
• \`/setbaseurl <url>\` | \`/setapikey <key>\`
• \`/setapimode <auto|chat_completions|anthropic_messages|codex_responses>\`
• \`/setreasoning <auto|none|low|medium|high|xhigh|max>\`

*Perintah Provider Cadangan:*
• \`/provider\` — lihat daftar provider cadangan
• \`/provider add <nama> <baseUrl> <apiKey> [apiMode] [reasoning]\`
• \`/provider fallback <nama> <model1> [model2] ...\`
• \`/provider del <nama>\` | \`/provider test <nama> [model]\`

• \`/approval <smart|strict|off|reset>\` | \`/approve <id>\` | \`/reject <id>\` | \`/resetconfig\``;

    await replyText(msg, text);
  });

  // --- PERINTAH OWNER: KELOLA PROVIDER CADANGAN (TERPISAH DARI DEFAULT) ---
  const API_MODE_ALIASES = {
    chat: "chat_completions",
    openai: "chat_completions",
    anthropic: "anthropic_messages",
    deepseek: "anthropic_messages",
    dsh: "anthropic_messages",
    messages: "anthropic_messages",
    codex: "codex_responses",
    responses: "codex_responses"
  };

  bot.onText(/^\/provider(?:@\w+)?(?:\s+([\s\S]+))?$/, async (msg, match) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
    }

    const raw = (match[1] || "").trim();
    const tokens = raw ? raw.split(/\s+/) : [];
    const sub = (tokens[0] || "list").toLowerCase();

    // Hapus pesan di grup bila mengandung kredensial API key
    if (msg.chat.type !== "private" && (sub === "add" || sub === "key" || sub === "setkey")) {
      try {
        await ctx.bot.deleteMessage(msg.chat.id, msg.message_id);
      } catch {}
    }

    if (sub === "list" || sub === "ls" || !raw) {
      const provs = listProviders();
      const body =
        provs.length === 0
          ? "_Belum ada provider cadangan (0 provider). Saat error, bot hanya memakai Fallback Default (`/setfallback`)._"
          : provs
              .map((p) => {
                const health = p.healthy ? "🟢 sehat" : `🟠 cooldown ${p.cooldownSec}s`;
                const modeTxt = p.apiMode === "auto" ? `auto → ${p.resolvedApiMode}` : p.apiMode;
                const modelList =
                  p.models.length > 0
                    ? p.models.map((m, i) => `${i + 1}. \`${m}\``).join(" → ")
                    : "⚠️ _(belum diatur — pakai `/provider fallback " + p.name + " <model>`)_";
                return (
                  `*#${p.order} ${p.name}* — ${health}\n` +
                  `   • URL: \`${p.baseUrl || "(kosong)"}\`\n` +
                  `   • Key: \`${p.apiKeyMasked}\`\n` +
                  `   • Mode: \`${modeTxt}\` | Reasoning: \`${p.reasoningEffort}\`\n` +
                  `   • Fallback Models: ${modelList}`
                );
              })
              .join("\n\n");
      return replyText(
        msg,
        `🌐 *Provider Cadangan (${provs.length}):*\n` +
          `_(Dipakai berurutan setelah Model Utama & Fallback Default habis)_\n\n` +
          `${body}\n\n` +
          `*Perintah:*\n` +
          `• \`/provider add <nama> <baseUrl> <apiKey> [apiMode] [reasoning]\`\n` +
          `• \`/provider fallback <nama> <model1> [model2] ...\` _(atau \`off\`)_\n` +
          `• \`/provider key <nama> <apiKey>\` | \`/provider url <nama> <baseUrl>\`\n` +
          `• \`/provider mode <nama> <auto|chat|anthropic|codex>\`\n` +
          `• \`/provider reasoning <nama> <auto|none|low|medium|high|xhigh|max>\`\n` +
          `• \`/provider del <nama>\` | \`/provider test <nama> [model]\``
      );
    }

    try {
      if (sub === "add" || sub === "set" || sub === "upsert") {
        const [, name, baseUrl, apiKey, rawMode, rawEff] = tokens;
        if (!name || !baseUrl || !apiKey) {
          return replyText(
            msg,
            "Format salah. Gunakan:\n" +
              "`/provider add <nama> <baseUrl> <apiKey> [apiMode] [reasoning]`\n\n" +
              "Contoh:\n" +
              "`/provider add deepseek https://api.deepseek.com/anthropic sk-xxx`\n" +
              "`/provider add openrouter https://openrouter.ai/api/v1 sk-or-xxx chat`\n\n" +
              "_💡 `[apiMode]` & `[reasoning]` opsional (default `auto`). Pengaturan Default (`/setapikey`) tidak berubah._"
          );
        }
        const resolvedMode = rawMode ? API_MODE_ALIASES[rawMode.toLowerCase()] || rawMode.toLowerCase() : undefined;
        if (rawMode && !VALID_API_MODES.has(resolvedMode)) {
          return replyText(
            msg,
            `❌ API mode '${rawMode}' tidak valid. Pilih: \`auto\`, \`chat\`, \`anthropic\`, atau \`codex\`.`
          );
        }
        const mappedEff = rawEff ? (rawEff.toLowerCase() === "off" ? "none" : rawEff.toLowerCase()) : undefined;
        if (rawEff && !VALID_REASONING_EFFORTS.has(mappedEff)) {
          return replyText(
            msg,
            `❌ Reasoning effort '${rawEff}' tidak valid. Pilih: \`auto\`, \`none\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\`.`
          );
        }
        const res = upsertProvider(name, {
          baseUrl,
          apiKey,
          ...(resolvedMode ? { apiMode: resolvedMode } : {}),
          ...(mappedEff ? { reasoningEffort: mappedEff } : {})
        });
        try {
          await saveBotConfig(getConfig());
        } catch (err) {
          console.warn("[Config] Gagal simpan provider ke PostgreSQL:", err.message);
        }
        const orderNum = listProviders().find((p) => p.name === res.name)?.order || "";
        return replyText(
          msg,
          `✅ *Provider cadangan #${orderNum} \`${res.name}\` berhasil disimpan!*\n\n` +
            `• Base URL: \`${res.provider.baseUrl}\`\n` +
            `• API Key: \`${maskKey(res.provider.apiKey)}\`\n` +
            `• Wire Mode: \`${res.provider.apiMode}\`\n` +
            `• Reasoning: \`${res.provider.reasoningEffort}\`\n\n` +
            `➡️ *Langkah selanjutnya:* atur model fallback untuk provider ini:\n` +
            `\`/provider fallback ${res.name} <model1> [model2] ...\``
        );
      }

      if (sub === "fallback" || sub === "fb" || sub === "models") {
        const name = tokens[1];
        if (!name) {
          return replyText(
            msg,
            "Format:\n`/provider fallback <nama> <model1> [model2] ...`\n\n" +
              "Contoh:\n`/provider fallback deepseek deepseek-chat deepseek-reasoner`\n" +
              "Atau `/provider fallback deepseek off` untuk mengosongkan."
          );
        }
        const cleanName = name.toLowerCase();
        const existing = getConfig().providers?.[cleanName];
        if (!existing) {
          return replyText(
            msg,
            `❌ Provider \`${name}\` tidak ditemukan. Tambahkan dulu lewat \`/provider add ${cleanName} <baseUrl> <apiKey>\`.`
          );
        }
        const rawModels = tokens.slice(2).join(" ").trim();
        if (!rawModels) {
          const cur = existing.models || [];
          const curTxt = cur.length
            ? cur.map((m, i) => `${i + 1}. \`${m}\``).join("\n")
            : "_(Belum ada model fallback di provider ini)_";
          return replyText(
            msg,
            `🛡️ *Fallback Models untuk Provider \`${cleanName}\`:*\n${curTxt}\n\n` +
              `Ubah dengan:\n\`/provider fallback ${cleanName} <model1> [model2] ...\``
          );
        }
        const res = setProviderFallbackModels(cleanName, rawModels);
        try {
          await saveBotConfig(getConfig());
        } catch (err) {
          console.warn("[Config] Gagal simpan provider fallback ke PostgreSQL:", err.message);
        }
        if (res.models.length === 0) {
          return replyText(msg, `ℹ️ Daftar model fallback untuk provider \`${res.name}\` dikosongkan.`);
        }
        const listTxt = res.models.map((m, i) => `${i + 1}. \`${m}\``).join("\n");
        return replyText(
          msg,
          `✅ *Fallback Models provider \`${res.name}\` diperbarui (${res.models.length} model)!*\n\n` +
            `Dipakai otomatis bila Default + Fallback Default error semua:\n${listTxt}`
        );
      }

      if (sub === "key" || sub === "setkey") {
        const [, name, apiKey] = tokens;
        if (!name || !apiKey) return replyText(msg, "Format: `/provider key <nama> <apiKey>`");
        const existing = getConfig().providers?.[name.toLowerCase()];
        if (!existing) return replyText(msg, `❌ Provider \`${name}\` tidak ditemukan.`);
        const res = upsertProvider(name, { apiKey });
        try {
          await saveBotConfig(getConfig());
        } catch (err) {
          console.warn("[Config] Gagal simpan provider key ke PostgreSQL:", err.message);
        }
        return replyText(msg, `✅ API key provider \`${res.name}\` diperbarui: \`${maskKey(res.provider.apiKey)}\``);
      }

      if (sub === "url" || sub === "baseurl") {
        const [, name, baseUrl] = tokens;
        if (!name || !baseUrl) return replyText(msg, "Format: `/provider url <nama> <baseUrl>`");
        const existing = getConfig().providers?.[name.toLowerCase()];
        if (!existing) return replyText(msg, `❌ Provider \`${name}\` tidak ditemukan.`);
        const res = upsertProvider(name, { baseUrl });
        try {
          await saveBotConfig(getConfig());
        } catch (err) {
          console.warn("[Config] Gagal simpan provider url ke PostgreSQL:", err.message);
        }
        return replyText(msg, `✅ Base URL provider \`${res.name}\` diperbarui: \`${res.provider.baseUrl}\``);
      }

      if (sub === "mode" || sub === "apimode") {
        const [, name, rawMode] = tokens;
        if (!name || !rawMode) return replyText(msg, "Format: `/provider mode <nama> <auto|chat|anthropic|codex>`");
        const existing = getConfig().providers?.[name.toLowerCase()];
        if (!existing) return replyText(msg, `❌ Provider \`${name}\` tidak ditemukan.`);
        const resolved = API_MODE_ALIASES[rawMode.toLowerCase()] || rawMode.toLowerCase();
        if (!VALID_API_MODES.has(resolved)) {
          return replyText(msg, `❌ Mode '${rawMode}' tidak valid. Pilih: \`auto\`, \`chat\`, \`anthropic\`, \`codex\`.`);
        }
        const res = upsertProvider(name, { apiMode: resolved });
        try {
          await saveBotConfig(getConfig());
        } catch (err) {
          console.warn("[Config] Gagal simpan provider mode ke PostgreSQL:", err.message);
        }
        return replyText(msg, `✅ Wire mode provider \`${res.name}\` diperbarui: \`${res.provider.apiMode}\``);
      }

      if (sub === "reasoning" || sub === "effort") {
        const [, name, rawEff] = tokens;
        if (!name || !rawEff) return replyText(msg, "Format: `/provider reasoning <nama> <auto|none|low|medium|high|xhigh|max>`");
        const existing = getConfig().providers?.[name.toLowerCase()];
        if (!existing) return replyText(msg, `❌ Provider \`${name}\` tidak ditemukan.`);
        const mapped = rawEff.toLowerCase() === "off" ? "none" : rawEff.toLowerCase();
        if (!VALID_REASONING_EFFORTS.has(mapped)) {
          return replyText(msg, `❌ Reasoning effort '${rawEff}' tidak valid.`);
        }
        const res = upsertProvider(name, { reasoningEffort: mapped });
        try {
          await saveBotConfig(getConfig());
        } catch (err) {
          console.warn("[Config] Gagal simpan provider reasoning ke PostgreSQL:", err.message);
        }
        return replyText(msg, `✅ Reasoning effort provider \`${res.name}\` diperbarui: \`${res.provider.reasoningEffort}\``);
      }

      if (sub === "del" || sub === "delete" || sub === "rm" || sub === "remove") {
        const name = tokens[1];
        if (!name) return replyText(msg, "Format: `/provider del <nama>`");
        const res = removeProvider(name);
        try {
          await saveBotConfig(getConfig());
        } catch (err) {
          console.warn("[Config] Gagal hapus provider di PostgreSQL:", err.message);
        }
        return replyText(msg, `🗑️ Provider cadangan \`${res.removed}\` telah dihapus.`);
      }

      if (sub === "test" || sub === "ping") {
        const name = (tokens[1] || "").toLowerCase();
        if (!name) return replyText(msg, "Format: `/provider test <nama> [model]`");
        const prov = getConfig().providers?.[name];
        if (!prov) return replyText(msg, `❌ Provider \`${name}\` tidak ditemukan.`);
        const testModel = tokens[2] || prov.models?.[0];
        if (!testModel) {
          return replyText(
            msg,
            `Model belum diatur di provider \`${name}\`. Kirim \`/provider test ${name} <nama_model>\` atau atur dulu lewat \`/provider fallback ${name} <model>\`.`
          );
        }
        const t0 = Date.now();
        try {
          const provClient = getClientForProvider(name);
          const pingRes = await provClient.chat.completions.create({
            model: testModel,
            messages: [{ role: "user", content: "Reply with OK only." }],
            max_tokens: 16,
            stream: false
          });
          const ms = Date.now() - t0;
          const replyPreview = String(pingRes?.choices?.[0]?.message?.content || "(kosong)").trim().slice(0, 80);
          return replyText(
            msg,
            `✅ *Tes provider \`${name}\` berhasil (${ms}ms)!*\n` +
              `• URL: \`${prov.baseUrl}\`\n` +
              `• Model: \`${testModel}\`\n` +
              `• Balasan: \`${replyPreview}\``
          );
        } catch (err) {
          const ms = Date.now() - t0;
          return replyText(
            msg,
            `❌ *Tes provider \`${name}\` gagal (${ms}ms):*\n` +
              `• URL: \`${prov.baseUrl}\`\n` +
              `• Model: \`${testModel}\`\n` +
              `• Error: \`${String(err.message || err).slice(0, 300)}\``
          );
        }
      }

      return replyText(
        msg,
        `❌ Sub-perintah \`${sub}\` tidak dikenal. Ketik \`/provider\` untuk melihat daftar & panduan.`
      );
    } catch (err) {
      return replyText(msg, `❌ ${err.message}`);
    }
  });

  // --- PERINTAH OWNER: UBAH MODEL UTAMA DEFAULT ---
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

    await replyText(msg, `✅ *Model Utama Default berhasil diubah!*\n\nModel aktif sekarang:\n\`${newModel}\``);
  });

  // --- PERINTAH OWNER: UBAH FALLBACK DEFAULT (DIPAKAI SEBELUM PINDAH KE PROVIDER CADANGAN) ---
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
        : "_(Belum ada model fallback Default)_";
      return replyText(
        msg,
        `🛡️ *Daftar Fallback Model Default Saat Ini:*\n${curText}\n\n` +
          `*Cara mengatur (pakai Base URL & API Key Default):*\n` +
          `\`/setfallback glm/glm-5.3-flash deepseek/deepseek-v4.1-flash-1017\`\n\n` +
          `Ketik \`/setfallback off\` untuk mengosongkan.\n` +
          `_(Untuk fallback ke provider/API key lain, gunakan \`/provider add\` & \`/provider fallback <nama> <model...>\`.)_`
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
      return replyText(msg, "ℹ️ *Fallback Default dinonaktifkan* (bila model utama error, akan langsung lanjut ke Provider Cadangan bila ada).");
    }

    const formatted = models.map((m, idx) => `${idx + 1}. \`${m}\``).join("\n");
    await replyText(
      msg,
      `✅ *Daftar Fallback Default berhasil diperbarui (${models.length} model)!*\n\n` +
        `Urutan prioritas di Default sebelum berpindah ke Provider Cadangan:\n${formatted}`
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
