/**
 * bot/commands.js — Semua perintah slash (/start, /tasks, /config, ...) dan daftar menu perintah.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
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
const { replyText, replyRich, startTyping, stopTyping } = require("./send");
const { sanitizeRichMarkdown } = require("./text");
const { openFallbackManager, handleFallbackMutationCommand, handleProviderOrderCommand } = require("./fallbackUi");
const {
  getInstallProfile,
  checkFeatureReady,
  canRunUpgradeFromBot,
  getActiveUpgradeState,
  startFullUpgradeJob,
  scheduleDetachedPm2Reload
} = require("../lib/profileGuard");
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
const { listTasks, removeTask, formatInZone, REPEAT_LABEL, formatScheduleRepeat } = require("../schedulerManager.js");
const skillsManager = require("../skillsManager.js");
const webhookManager = require("../webhookManager.js");
const { cancelPendingAsks } = require("../tools/ask");
const { clearSessionTodos } = require("../tools/todo");
const { clearSwarmBoard } = require("../lib/swarmBoard");
const { interruptSessionSubagents } = require("../subagentManager.js");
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

/** Permintaan konfirmasi /burn yang menunggu tombol Ya/Tidak (kedaluwarsa 5 menit). */
const pendingBurns = new Map();
const BURN_CONFIRM_TTL_MS = 5 * 60 * 1000;

/** Permintaan konfirmasi /upgradefull yang menunggu tombol Ya/Batal (kedaluwarsa 5 menit). */
const pendingUpgrades = new Map();

function pruneExpiredBurns() {
  const now = Date.now();
  for (const [token, entry] of pendingBurns.entries()) {
    if (now - entry.createdAt > BURN_CONFIRM_TTL_MS) {
      pendingBurns.delete(token);
    }
  }
  for (const [token, entry] of pendingUpgrades.entries()) {
    if (now - entry.createdAt > BURN_CONFIRM_TTL_MS) {
      pendingUpgrades.delete(token);
    }
  }
}

/** Escape teks agar aman di dalam sel tabel Rich Markdown. */
function escRichCell(val, maxLen = 180) {
  const s = String(val ?? "").replace(/\s+/g, " ").trim();
  const clipped = s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
  return clipped.replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escape teks inline agar `<` / `>` liar tidak diparsing sebagai tag HTML Rich Markdown. */
function escRichInline(val) {
  return String(val ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Menu perintah yang tampil saat user mengetik "/" di Telegram (setMyCommands).
 * Deskripsi maksimal 256 karakter; perintah hanya huruf kecil, angka, dan garis bawah.
 */
const PUBLIC_COMMANDS = [
  { command: "start", description: "Panduan utama dan daftar perintah" },
  { command: "newtopic", description: "Mulai topik baru dan kosongkan konteks obrolan" },
  { command: "status", description: "Cek progres live AI (/status ai untuk ringkasan natural)" },
  { command: "stop", description: "Hentikan proses AI atau antrean yang sedang berjalan" },
  { command: "approval", description: "Atur gerbang konfirmasi aksi berisiko (smart/strict/off)" },
  { command: "tasks", description: "Lihat dan batalkan pengingat, jadwal, atau pemantau web" },
  { command: "canceltask", description: "Batalkan pengingat atau jadwal berdasarkan ID" },
  { command: "workspace", description: "Daftar file dan ukuran di workspace sesi ini" },
  { command: "desktop", description: "Buka layar komputer virtual live (noVNC)" },
  { command: "stopdesktop", description: "Tutup tautan publik Live Desktop" },
  { command: "sandbox", description: "Cek status container Docker sandbox sesi ini" },
  { command: "resetsandbox", description: "Buat ulang container sandbox dari kondisi bersih" },
  { command: "burn", description: "Reset total sesi sekaligus (sandbox, workspace, dan topik baru)" },
  { command: "summary", description: "Baca ringkasan memori percakapan topik aktif" },
  { command: "skills", description: "Lihat katalog keahlian AI bawaan dan kustom" },
  { command: "learn", description: "Simpan solusi terakhir sebagai keahlian baru" },
  { command: "clean", description: "Hapus semua file di workspace sesi ini" },
  { command: "whatsapp", description: "Hubungkan dan kelola WhatsApp AI Agent (QR/Pairing)" },
  { command: "pause", description: "Jeda respons bot di chat atau topik ini" },
  { command: "resume", description: "Aktifkan kembali respons bot yang dijeda" }
];

const OWNER_COMMANDS = [
  ...PUBLIC_COMMANDS,
  { command: "config", description: "[Owner] Lihat pengaturan Default dan Provider Cadangan" },
  { command: "provider", description: "[Owner] Kelola provider cadangan (add/fallback/del/test)" },
  { command: "setmodel", description: "[Owner] Ganti model AI utama Default" },
  { command: "setfallback", description: "[Owner] Atur fallback model Default sebelum pindah provider" },
  { command: "setbaseurl", description: "[Owner] Ganti Base URL API Default" },
  { command: "setapimode", description: "[Owner] Ganti mode protokol wire (auto/chat/anthropic/codex)" },
  { command: "setreasoning", description: "[Owner] Atur tingkat penalaran (auto/none/low/medium/high/max)" },
  { command: "setapikey", description: "[Owner] Ganti API key Default" },
  { command: "resetconfig", description: "[Owner] Kembalikan seluruh pengaturan Default ke .env" },
  { command: "approve", description: "[Owner] Setujui akses pengguna baru berdasarkan ID" },
  { command: "reject", description: "[Owner] Tolak atau cabut akses pengguna berdasarkan ID" },
  { command: "cleanall", description: "[Owner] Bersihkan file workspace lama (> 3 hari) semua user" },
  { command: "backup", description: "[Owner] Backup database PostgreSQL (.sql)" },
  { command: "backupfull", description: "[Owner] Backup penuh database dan workspace (.tar.gz)" },
  { command: "restore", description: "[Owner] Restore database dari file .sql" },
  { command: "hooks", description: "[Owner] Lihat daftar endpoint webhook masuk" },
  { command: "addhook", description: "[Owner] Buat webhook baru: /addhook nama [notify|agent]" },
  { command: "delhook", description: "[Owner] Hapus webhook berdasarkan nama" },
  { command: "webhookurl", description: "[Owner] Buka tautan publik HTTPS untuk webhook aktif" },
  { command: "upgradefull", description: "[Owner] Upgrade server dari profil Lite ke Full langsung via bot" }
];

/** Susun tampilan Rich Message bersih untuk perintah /start (dan alias /help). */
function buildStartMessage({ owner = false, profile = getInstallProfile() } = {}) {
  const parts = [
    "> **Self-Hosted Coding & Automation Agent** di Persistent Docker Sandbox terisolasi — siap membantu diskusi, eksekusi kode, manajemen server, riset web, dan otomasi harian.",
    "### Perintah Utama\n\n" +
      "| Perintah | Fungsi |\n" +
      "| :--- | :--- |\n" +
      "| /newtopic | Mulai topik baru dan kosongkan konteks obrolan |\n" +
      "| /status | Pantau progres live AI (`/status ai` untuk ringkasan bahasa natural) |\n" +
      "| /stop | Hentikan proses AI atau antrean pesan yang sedang berjalan |\n" +
      "| /desktop | Buka layar komputer virtual live (`noVNC`, adaptif HP/laptop) |\n" +
      "| /stopdesktop | Tutup tautan publik Live Desktop (sesi browser tetap hidup) |\n" +
      "| /sandbox | Cek status container Docker sandbox dan folder terhubung |\n" +
      "| /resetsandbox | Buat ulang container sandbox dari kondisi bersih |\n" +
      "| /workspace | Lihat daftar file dan ukuran di folder kerja sesi ini |\n" +
      "| /clean | Hapus seluruh file di workspace sesi ini |\n" +
      "| /burn | Reset total sesi sekaligus: sandbox, workspace, dan topik baru (dengan konfirmasi) |\n" +
      "| /whatsapp | Hubungkan dan kelola WhatsApp AI Agent via QR/Pairing (alias /wa) |",
    "<details><summary>**Perintah Tambahan** — keamanan, jadwal, keahlian, memori, & jeda</summary>\n\n" +
      "| Perintah | Fungsi |\n" +
      "| :--- | :--- |\n" +
      "| /approval | Atur gerbang konfirmasi aksi berisiko (`smart`, `strict`, `off`) |\n" +
      "| /tasks | Lihat daftar pengingat, tugas agent terjadwal, dan pemantau web |\n" +
      "| /canceltask | Batalkan jadwal atau pemantau tertentu berdasarkan ID |\n" +
      "| /skills | Lihat katalog keahlian AI bawaan dan hasil belajarmu |\n" +
      "| /learn | Simpan alur kerja atau solusi terakhir sebagai keahlian baru |\n" +
      "| /summary | Baca ringkasan memori percakapan topik aktif |\n" +
      "| /pause | Jeda respons bot di chat atau topik ini |\n" +
      "| /resume | Aktifkan kembali respons bot yang dijeda |\n\n" +
      "</details>",
    "<details><summary>**Kemampuan Utama** — coding, desktop, WhatsApp, media, & pemantau</summary>\n\n" +
      "- **Docker Sandbox & Stateful LSP** — eksekusi kode terisolasi dengan `code_intel` (TypeScript & Python), AST, dan pencarian cepat `ripgrep`.\n" +
      "- **Live Desktop & Web Preview** — browser Chromium persisten satu jaringan dengan terminal CLI (`noVNC` + Cloudflare Tunnel HTTPS).\n" +
      "- **WhatsApp AI Agent** — hubungkan beberapa sesi WhatsApp sekaligus via QR atau Pairing Code.\n" +
      "- **Data, Video, & Media** — analisis data/grafik otomatis, render video React (Remotion), transkripsi pesan suara, `yt-dlp`, dan `ffmpeg`.\n" +
      "- **Jadwal & Pemantau Server** — pengingat berulang, tugas agent terjadwal, serta *self-healing watchdog*.\n\n" +
      "</details>"
  ];

  if (owner) {
    parts.push(
      "<details><summary>**Menu Khusus Owner** — model, provider, webhook, akses, & backup</summary>\n\n" +
        "| Perintah | Fungsi |\n" +
        "| :--- | :--- |\n" +
        "| /config | Lihat seluruh pengaturan Default, urutan Fallback, dan Provider Cadangan |\n" +
        "| /provider | Kelola provider cadangan lintas-URL/API Key (`add`, `fallback`, `del`, `test`) |\n" +
        "| /setmodel | Ganti model AI utama pada konfigurasi Default |\n" +
        "| /setfallback | Atur daftar model cadangan Default (dipakai sebelum pindah provider) |\n" +
        "| /setbaseurl | Ganti endpoint Base URL API Default |\n" +
        "| /setapikey | Ganti API Key Default |\n" +
        "| /setapimode | Ganti protokol wire (`auto`, `chat_completions`, `anthropic_messages`, `codex_responses`) |\n" +
        "| /setreasoning | Atur tingkat penalaran (`auto`, `none`, `low`, `medium`, `high`, `xhigh`, `max`) |\n" +
        "| /resetconfig | Kembalikan seluruh pengaturan Default ke nilai `.env` |\n" +
        "| /hooks | Lihat daftar endpoint webhook masuk yang aktif |\n" +
        "| /addhook | Buat webhook baru (`/addhook <nama> [notify/agent]`) |\n" +
        "| /delhook | Hapus endpoint webhook berdasarkan nama |\n" +
        "| /webhookurl | Buka tautan publik HTTPS untuk seluruh webhook aktif |\n" +
        "| /approve | Setujui akses pengguna baru (`/approve <user_id>`) |\n" +
        "| /reject | Tolak atau cabut akses pengguna (`/reject <user_id>`) |\n" +
        "| /cleanall | Bersihkan seluruh file workspace lama (lebih dari 3 hari) semua pengguna |\n" +
        "| /backup | Kirim cadangan database PostgreSQL (`.sql`) |\n" +
        "| /backupfull | Kirim cadangan penuh database dan workspace (`.tar.gz`) |\n" +
        "| /restore | Pulihkan database dari file `.sql` yang dibalas atau dikirim |\n" +
        "| /upgradefull | Upgrade server dari profil Lite ke Full langsung lewat bot |\n\n" +
        "</details>"
    );
  }

  if (String(profile || "").toLowerCase() === "lite") {
    parts.push(
      "> **Profil Server: Lite** — fitur berat (Live Desktop, Remotion, Voice, Media) belum aktif. " +
        "Owner dapat upgrade kapan saja lewat /upgradefull atau jalankan `nroz upgrade-full` di server."
    );
  }

  parts.push("<footer>Ketuk langsung perintah /... untuk menjalankan · /help membuka panduan ini kapan saja</footer>");
  return parts.join("\n\n");
}

/** Susun kartu konfirmasi Rich Message + tombol Ya/Batal untuk /upgradefull (khusus Owner). */
function buildUpgradeFullConfirmMessage(token) {
  const richText =
    `### Konfirmasi Upgrade ke Profil Full\n\n` +
    `> Server akan mengunduh & memasang seluruh paket profil **Full** secara otomatis tanpa menghapus data, memori, atau \`.env\`.\n\n` +
    `| Komponen yang Dipasang | Kegunaan |\n` +
    `| :--- | :--- |\n` +
    `| Live Desktop (\`TigerVNC\` + \`noVNC\` + Chromium) | Layar komputer virtual adaptif HP/laptop via /desktop |\n` +
    `| Remotion Video Engine + Chrome Headless | Render video animasi React MP4 + narasi |\n` +
    `| Voice TTS & Faster-Whisper (\`/opt/voice-env\`) | Transkripsi voice note & balasan suara neural |\n` +
    `| Media & 3D (\`ffmpeg\`, \`yt-dlp\`, \`Blender\`, Sandbox Full) | Unduh/olah media & image sandbox lengkap |\n\n` +
    `**Estimasi:** ±5–10 menit · ruang disk tambahan ±5–6 GB. Bot akan otomatis reload setelah selesai.\n\n` +
    `<footer>Konfirmasi berlaku 5 menit · alternatif manual di server: nroz upgrade-full</footer>`;

  const keyboard = [
    [
      { text: "Ya, Upgrade ke Full", callback_data: `upg:yes:${token}` },
      { text: "Batal", callback_data: `upg:no:${token}` }
    ]
  ];
  return { richText, keyboard };
}

/** Handler tombol konfirmasi /upgradefull (`upg:yes:<token>` / `upg:no:<token>`). */
async function handleUpgradeFullCallback(query) {
  const bot = ctx.bot;
  if (!isOwner(query)) {
    return bot.answerCallbackQuery(query.id, {
      text: "Hanya Owner yang dapat menjalankan upgrade server.",
      show_alert: true
    });
  }

  pruneExpiredBurns();
  const parts = String(query.data || "").split(":");
  const action = parts[1];
  const token = parts[2];
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  const entry = token ? pendingUpgrades.get(token) : null;

  if (!entry) {
    if (chatId && messageId) {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
    return bot.answerCallbackQuery(query.id, {
      text: "Konfirmasi /upgradefull sudah kedaluwarsa atau sudah diproses.",
      show_alert: true
    });
  }

  pendingUpgrades.delete(token);
  if (chatId && messageId) {
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
  }
  const replyTarget = query.message || { chat: { id: entry.chatId }, message_thread_id: entry.threadId };

  if (action === "no") {
    await bot.answerCallbackQuery(query.id, { text: "Upgrade dibatalkan." });
    return replyRich(
      replyTarget,
      `### Upgrade Dibatalkan\n\n> Server tetap berjalan pada profil **Lite**. Jalankan /upgradefull atau \`nroz upgrade-full\` di server kapan saja.`
    );
  }

  if (action === "yes") {
    await bot.answerCallbackQuery(query.id, { text: "Memulai upgrade ke profil Full..." });
    let lastStageSentAt = 0;
    const job = startFullUpgradeJob({
      onStage: (stage) => {
        const now = Date.now();
        if (now - lastStageSentAt < 12_000) return;
        lastStageSentAt = now;
        replyText(replyTarget, `Progres upgrade Full: ${stage}`).catch(() => {});
      },
      onDone: async (res) => {
        if (res.ok) {
          await replyRich(
            replyTarget,
            `### Upgrade ke Profil Full Selesai\n\n` +
              `> Selesai dalam **${res.elapsedSec} detik**. Bot akan memuat ulang otomatis dalam beberapa detik.\n\n` +
              `- Seluruh fitur **Live Desktop (/desktop)**, **Remotion**, **Voice TTS/Whisper**, dan **Media** kini aktif.\n` +
              `- Bila sesi ini sudah punya container sandbox Lite yang menyala, jalankan /resetsandbox sekali agar container beralih ke image Full.\n\n` +
              `<footer>Log lengkap tersimpan di ${escRichInline(res.logPath)}</footer>`
          ).catch(() => {});
          scheduleDetachedPm2Reload();
        } else {
          const tailTxt = (res.tail || []).slice(-6).join("\n") || res.error || "Unknown error";
          await replyRich(
            replyTarget,
            `### Upgrade ke Profil Full Gagal\n\n` +
              `> Proses berhenti dengan kode \`${res.code}\` setelah ${res.elapsedSec} detik.\n\n` +
              `\`\`\`text\n${tailTxt.slice(-1200)}\n\`\`\`\n\n` +
              `<footer>Cek log di ${escRichInline(res.logPath)} atau jalankan nroz upgrade-full langsung di server</footer>`
          ).catch(() => {});
        }
      }
    });

    if (!job.started) {
      return replyRich(replyTarget, `### Tidak Dapat Memulai Upgrade\n\n> ${escRichInline(job.reason)}`);
    }

    return replyRich(
      replyTarget,
      `### Upgrade ke Profil Full Dimulai\n\n` +
        `> Proses berjalan di latar belakang (PID \`${job.pid}\`). Bot tetap dapat digunakan selama upgrade berlangsung dan akan mengabari saat selesai.\n\n` +
        `<footer>Pantau detail log di server: tail -f ${escRichInline(job.logPath)}</footer>`
    );
  }

  return bot.answerCallbackQuery(query.id);
}

/** Susun kartu konfirmasi Rich Message + tombol Ya/Tidak untuk perintah /burn. */
function buildBurnConfirmMessage({ token, sandboxInfo, workspaceCount, activeTurn }) {
  const sandboxDesc =
    sandboxInfo && sandboxInfo.exists
      ? `Hapus & reset container \`${escRichCell(sandboxInfo.containerName, 60)}\`, lalu tutup Live Desktop`
      : "Container belum menyala (tetap dibersihkan bila ada sisa state)";
  const wsDesc =
    workspaceCount > 0
      ? `Hapus permanen **${workspaceCount} item** di folder \`/workspace\``
      : "Workspace sudah kosong (0 item)";

  const rows = [
    `| Sandbox Docker | ${sandboxDesc} |`,
    `| Workspace | ${wsDesc} |`,
    `| Konteks Obrolan | Mulai topik baru, kosongkan riwayat, todo, & memori sesi |`
  ];
  if (activeTurn) {
    rows.push(`| Proses AI Aktif | Hentikan proses AI dan antrean pesan yang sedang berjalan |`);
  }

  const richText =
    `### Konfirmasi Burn Sesi\n\n` +
    `> Tindakan ini akan mereset seluruh lingkungan kerja sesi ini secara permanen dan tidak dapat dibatalkan.\n\n` +
    `| Komponen | Aksi yang Akan Dijalankan |\n` +
    `| :--- | :--- |\n` +
    rows.join("\n") +
    `\n\n<footer>Konfirmasi berlaku 5 menit · pilih tombol di bawah untuk melanjutkan atau membatalkan</footer>`;

  const keyboard = [
    [
      { text: "Ya, Reset Semua", callback_data: `burn:yes:${token}` },
      { text: "Tidak, Batalkan", callback_data: `burn:no:${token}` }
    ]
  ];

  return { richText, keyboard };
}

/**
 * Eksekusi reset total satu sesi: hentikan proses/desktop aktif, reset sandbox Docker,
 * hapus seluruh isi workspace, dan mulai topik baru beserta pembersihan memori/todo.
 */
async function executeBurnSession(sessionId, { chatId = null } = {}) {
  let stoppedTurn = false;
  const droppedQueue = turnQueue.cancelPending(sessionId);
  cancelPendingAsks(sessionId, "dibatalkan oleh /burn");
  interruptSessionSubagents(sessionId, "dihentikan oleh /burn");
  if (activeTurnSessions.has(sessionId)) {
    const ts = activeTurnSessions.get(sessionId);
    ts.cancelled = true;
    if (typeof ts.abort === "function") ts.abort();
    stoppedTurn = true;
  }

  let desktopStopped = false;
  try {
    desktopStopped = Boolean(stopDesktopTunnel(sessionId));
  } catch (_) {}

  const sandboxReset = Boolean(resetSandbox(sessionId));
  clearTerminalStreamsForSession(sessionId, chatId ? { chatId } : {});
  clearBackgroundJobsForSession(sessionId);

  let deletedFiles = 0;
  const dir = getChatWorkspace(sessionId);
  try {
    const items = fs.readdirSync(dir);
    for (const item of items) {
      fs.rmSync(path.join(dir, item), { recursive: true, force: true });
      deletedFiles++;
    }
  } catch (err) {
    console.warn("[Burn] Gagal membersihkan sebagian workspace:", err.message);
  }

  await newTopic(sessionId);
  clearSessionTodos(sessionId);
  clearSwarmBoard(sessionId);
  clearTurnTraces(sessionId);
  clearSessionApprovals(sessionId);
  invalidateMemorySnapshot(sessionId);

  return {
    sandboxReset,
    deletedFiles,
    stoppedTurn,
    droppedQueue,
    desktopStopped
  };
}

/** Handler tombol inline konfirmasi /burn (`burn:yes:<token>` / `burn:no:<token>`). */
async function handleBurnCallback(query) {
  const bot = ctx.bot;
  const parts = String(query.data || "").split(":");
  const action = parts[1];
  const token = parts[2];
  pruneExpiredBurns();

  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  const entry = token ? pendingBurns.get(token) : null;

  if (!entry) {
    if (chatId && messageId) {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
    return bot.answerCallbackQuery(query.id, {
      text: "Konfirmasi /burn sudah kedaluwarsa atau telah diproses. Jalankan /burn lagi.",
      show_alert: true
    });
  }

  const clickerId = String(query.from?.id || "");
  const msgSessionId = query.message ? getSessionId(query.message) : null;
  const isAllowedClicker = clickerId === entry.requesterId || (OWNER_ID && clickerId === String(OWNER_ID));
  if (!isAllowedClicker || (msgSessionId && msgSessionId !== entry.sessionId)) {
    return bot.answerCallbackQuery(query.id, {
      text: "Hanya pengirim perintah /burn atau Owner yang dapat mengonfirmasi.",
      show_alert: true
    });
  }

  pendingBurns.delete(token);
  if (chatId && messageId) {
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
  }

  const replyTarget = query.message || { chat: { id: entry.chatId }, message_thread_id: entry.threadId };

  if (action === "no") {
    await bot.answerCallbackQuery(query.id, { text: "Burn dibatalkan." });
    await replyRich(
      replyTarget,
      `### Burn Dibatalkan\n\n` +
        `> Tidak ada perubahan yang dilakukan. Sandbox, workspace, dan konteks obrolan tetap utuh.`
    );
    return;
  }

  if (action === "yes") {
    await bot.answerCallbackQuery(query.id, { text: "Menjalankan reset total sesi..." });
    try {
      const res = await executeBurnSession(entry.sessionId, { chatId: entry.chatId });
      const rows = [
        `| Sandbox Docker | ${res.sandboxReset ? "Container dihapus & direset" : "Sudah dalam kondisi bersih"} |`,
        `| Workspace | ${res.deletedFiles > 0 ? `**${res.deletedFiles} item** dihapus` : "Sudah kosong (0 item)"} |`,
        `| Konteks Obrolan | Topik baru dimulai; riwayat, todo, & memori dikosongkan |`
      ];
      if (res.stoppedTurn || res.droppedQueue > 0 || res.desktopStopped) {
        const extras = [];
        if (res.stoppedTurn) extras.push("proses AI dihentikan");
        if (res.droppedQueue > 0) extras.push(`${res.droppedQueue} antrean dibatalkan`);
        if (res.desktopStopped) extras.push("tautan Live Desktop ditutup");
        rows.push(`| Layanan Aktif | ${extras.join(", ")} |`);
      }

      await replyRich(
        replyTarget,
        `### Sesi Berhasil Di-Burn\n\n` +
          `> Seluruh lingkungan kerja sesi ini telah kembali bersih dari awal.\n\n` +
          `| Tahap | Hasil |\n` +
          `| :--- | :--- |\n` +
          rows.join("\n") +
          `\n\n<footer>Kirim pesan baru untuk mulai bekerja dengan container dan konteks yang segar</footer>`
      );
    } catch (err) {
      await replyText(replyTarget, `Gagal menjalankan /burn: ${err.message}`);
    }
    return;
  }

  await bot.answerCallbackQuery(query.id);
}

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

/** Isi pesan /tasks (legacy Markdown + Rich Markdown) plus tombol batal per tugas. */
function buildTasksMessage(sessionId) {
  const { reminders: rList, watchdogs: wList, agentTasks: aList } = listTasks(sessionId);
  if (rList.length === 0 && wList.length === 0 && aList.length === 0) {
    const legacy =
      "*Tidak ada pengingat, pemantau, atau tugas terjadwal aktif.*\n\n" +
      "Kamu bisa meminta AI membuat pengingat (misal: _ingatkan saya 15 menit lagi untuk meeting_), " +
      "pemantau web (misal: _pantau https://example.com tiap 10 menit_), atau tugas otonom terjadwal " +
      "(misal: _tiap pagi jam 7 cek harga emas dan laporkan perubahannya_).";
    const richText =
      "### Daftar Tugas & Pengingat\n\n" +
      "> Belum ada pengingat, tugas terjadwal, atau pemantau web yang aktif pada sesi ini.\n\n" +
      "**Contoh permintaan langsung ke AI:**\n" +
      "- _Ingatkan saya 15 menit lagi untuk meeting_\n" +
      "- _Pantau https://example.com tiap 10 menit_\n" +
      "- _Tiap pagi jam 7 cek harga emas dan laporkan perubahannya_\n\n" +
      "<footer>Gunakan /canceltask &lt;id&gt; untuk membatalkan tugas berdasarkan ID</footer>";
    return { text: legacy, richText, keyboard: [] };
  }

  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const noMd = (s) => String(s).replace(/[*_`\[\]]/g, "");
  let text = "*Daftar Tugas & Pengingat Aktif*\n\n";
  const richParts = ["### Daftar Tugas & Pengingat Aktif"];
  const keyboard = [];

  if (rList.length > 0) {
    text += "*Pengingat:*\n";
    const rows = [];
    rList.forEach((r, i) => {
      const repeat = r.repeat && r.repeat !== "none" ? ` · ${REPEAT_LABEL[r.repeat]}` : "";
      const when = `${formatInZone(r.targetTime, r.timezone)}${repeat}`;
      text += `${i + 1}. "${noMd(clip(r.message, 80))}"\n    ${when}\n`;
      rows.push(`| ${i + 1} | ${escRichCell(r.message, 80)} | ${escRichCell(when, 60)} |`);
      keyboard.push([
        { text: `Batalkan pengingat #${i + 1}: ${clip(r.message, 24)}`, callback_data: `task_cancel:${r.id}` }
      ]);
    });
    text += "\n";
    richParts.push(
      `**Pengingat (${rList.length})**\n\n` +
        `| # | Pesan | Jadwal |\n| :--- | :--- | :--- |\n` +
        rows.join("\n")
    );
  }

  if (aList.length > 0) {
    text += "*Tugas Agent Terjadwal:*\n";
    const rows = [];
    aList.forEach((t, i) => {
      const repLabel = formatScheduleRepeat(t);
      const repeat = repLabel !== "sekali" ? ` · ${repLabel}` : "";
      const when = `${formatInZone(t.targetTime, t.timezone)}${repeat}`;
      text += `${i + 1}. "${noMd(clip(t.task, 80))}"\n    eksekusi: ${when}\n`;
      rows.push(`| ${i + 1} | ${escRichCell(t.task, 80)} | ${escRichCell(when, 60)} |`);
      keyboard.push([
        { text: `Batalkan tugas #${i + 1}: ${clip(t.task, 24)}`, callback_data: `task_cancel:${t.id}` }
      ]);
    });
    text += "\n";
    richParts.push(
      `**Tugas Agent Terjadwal (${aList.length})**\n\n` +
        `| # | Instruksi | Eksekusi |\n| :--- | :--- | :--- |\n` +
        rows.join("\n")
    );
  }

  if (wList.length > 0) {
    text += "*Pemantau Web (Watchdog):*\n";
    const rows = [];
    wList.forEach((w, i) => {
      const status = w.isCurrentlyDown ? "Down" : w.lastChecked ? "Normal" : "Belum dicek";
      const lastCheck = w.lastChecked ? formatInZone(w.lastChecked) : "belum";
      const healBadge = w.autoHealTask ? " · Self-Healing" : "";
      const meta = `Tiap ${w.intervalMinutes} menit · ${status}${healBadge} · terakhir ${lastCheck}`;
      text += `${i + 1}. ${noMd(w.url)}\n    ${meta}\n`;
      rows.push(`| ${i + 1} | \`${escRichCell(w.url, 70)}\` | ${escRichCell(meta, 75)} |`);
      keyboard.push([
        {
          text: `Hentikan pemantau #${i + 1}: ${clip(w.url.replace(/^https?:\/\//, ""), 24)}`,
          callback_data: `task_cancel:${w.id}`
        }
      ]);
    });
    richParts.push(
      `**Pemantau Web (${wList.length})**\n\n` +
        `| # | Target URL | Interval & Status |\n| :--- | :--- | :--- |\n` +
        rows.join("\n")
    );
  }

  text += `\n_Ketuk tombol di bawah untuk membatalkan, atau ketik /canceltask <id>._`;
  richParts.push("<footer>Ketuk tombol di bawah untuk membatalkan · atau ketik /canceltask &lt;id&gt;</footer>");
  return { text, richText: richParts.join("\n\n"), keyboard };
}

function registerCommands(bot) {
  bot.onText(/^\/(?:start|help)(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return; // Cegah bot merespons bot

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    await replyRich(msg, buildStartMessage({ owner: isOwner(msg) }));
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
      const items = fs.readdirSync(dir).sort();
      if (items.length === 0) {
        return replyRich(
          msg,
          `### Isi Workspace\n\n` +
            `> Workspace kamu masih kosong.\n\n` +
            `Kirimkan file dokumen, arsip ZIP, script, atau gambar untuk mulai bekerja dengan AI.\n\n` +
            `<footer>Lokasi: ${escRichInline(dir)}</footer>`
        );
      }

      const rows = [];
      let totalBytes = 0;
      const MAX_ROWS = 40;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const itemPath = path.join(dir, item);
        let typeLabel = "File";
        let sizeStr = "-";
        try {
          const stats = fs.statSync(itemPath);
          if (stats.isDirectory()) {
            typeLabel = "Folder";
          } else {
            totalBytes += stats.size;
            sizeStr = stats.size >= 1024 * 1024
              ? `${(stats.size / (1024 * 1024)).toFixed(2)} MB`
              : `${(stats.size / 1024).toFixed(1)} KB`;
          }
        } catch (_) {
          typeLabel = "?";
        }
        if (i < MAX_ROWS) {
          rows.push(`| ${typeLabel} | \`${escRichCell(item, 60)}\` | ${sizeStr} |`);
        }
      }

      const totalStr =
        totalBytes >= 1024 * 1024
          ? `${(totalBytes / (1024 * 1024)).toFixed(2)} MB`
          : `${(totalBytes / 1024).toFixed(1)} KB`;
      const overflowNote =
        items.length > MAX_ROWS ? `\n\n_… dan ${items.length - MAX_ROWS} item lainnya._` : "";

      await replyRich(
        msg,
        `### Isi Workspace\n\n` +
          `> **${items.length} item** · Total ukuran file **${totalStr}** · \`${escRichInline(dir)}\`\n\n` +
          `| Tipe | Nama | Ukuran |\n` +
          `| :--- | :--- | :--- |\n` +
          rows.join("\n") +
          overflowNote +
          `\n\n<footer>Gunakan /clean kapan saja untuk menghapus seluruh file di workspace sesi ini</footer>`
      );
    } catch (err) {
      await replyText(msg, `Gagal membaca workspace: ${err.message}`);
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
      await replyRich(
        msg,
        `### Status Sandbox Docker\n\n` +
          `> Unified Sandbox v3 (Golden Image + Browser noVNC satu container dengan CLI).\n\n` +
          `| Komponen | Detail |\n` +
          `| :--- | :--- |\n` +
          `| Container | \`${escRichCell(info.containerName, 80)}\` |\n` +
          `| Status | \`${escRichCell(info.info, 120)}\` |\n` +
          `| Workspace | \`/workspace\` & \`/workspace/Downloads\` |\n` +
          `| Browser & CLI | Menyatu (\`DISPLAY=:99\`, \`CDP 127.0.0.1:9222\`, \`browser-cli\`, \`xdg-open\`) |\n` +
          `| Shared Cache | \`/opt/shared\` (paket & cache lintas sesi) |\n` +
          `| Starter Templates | \`/opt/templates\` (\`fastapi-starter\`, \`node-ts-api\`, \`web-tailwind-starter\`, \`python-data-report\`) |\n\n` +
          `<footer>Gunakan /desktop untuk membuka Live Desktop atau /resetsandbox untuk membuat ulang container</footer>`
      );
    } else {
      await replyRich(
        msg,
        `### Status Sandbox Docker\n\n` +
          `> **Belum menyala** — container akan otomatis dibuat dalam kurang dari 1 detik begitu dibutuhkan.\n\n` +
          `Lingkungan siap pakai meliputi Python 3.12, Node.js 22, Stateful LSP (TypeScript & Python), FFmpeg, browser Chromium GUI, dan cache bersama \`/opt/shared\`.\n\n` +
          `<footer>Gunakan /desktop untuk langsung menyalakan sandbox beserta browser live</footer>`
      );
    }
  });

  // --- PERINTAH RESET TOTAL SESI (/burn: resetsandbox + clean + newtopic dengan konfirmasi) ---
  bot.onText(/^\/burn(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    pruneExpiredBurns();
    const sessionId = getSessionId(msg);
    const sandboxInfo = getSandboxInfo(sessionId);
    let workspaceCount = 0;
    try {
      workspaceCount = fs.readdirSync(getChatWorkspace(sessionId)).length;
    } catch (_) {}

    const token = crypto.randomBytes(4).toString("hex");
    pendingBurns.set(token, {
      sessionId,
      chatId: msg.chat.id,
      threadId: msg.message_thread_id || null,
      requesterId: String(msg.from?.id || ""),
      createdAt: Date.now()
    });

    const { richText, keyboard } = buildBurnConfirmMessage({
      token,
      sandboxInfo,
      workspaceCount,
      activeTurn: activeTurnSessions.has(sessionId)
    });
    await replyRich(msg, richText, { reply_markup: { inline_keyboard: keyboard } });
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

    const { richText, keyboard } = buildTasksMessage(getSessionId(msg));
    await replyRich(msg, richText, keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {});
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
        return replyRich(msg, formatInstantStatusReport(snap));
      }
      const aiRes = await generateReadOnlyProgressSummary(snap);
      if (aiRes.ok) {
        if (turnState) {
          turnState.lastNarratorSummary = aiRes.summary;
          turnState.lastNarratorAt = Date.now();
        }
        return replyRich(msg, formatInstantStatusReport(snap, { aiSummary: aiRes.summary, aiModel: aiRes.usedModel }));
      }
      return replyRich(
        msg,
        `${formatInstantStatusReport(snap)}\n\n> _Ringkasan AI sementara gagal (${escRichInline(aiRes.error)}); status lokal di atas tetap akurat._`
      );
    }

    return replyRich(msg, formatInstantStatusReport(snap));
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
    const subagentsStopped = interruptSessionSubagents(sessionId, "dihentikan lewat /stop");
    if (activeTurnSessions.has(sessionId)) {
      const ts = activeTurnSessions.get(sessionId);
      ts.cancelled = true;
      if (typeof ts.abort === "function") ts.abort();
      await replyText(
        msg,
        "🛑 Menghentikan proses AI yang sedang berjalan..." +
          (subagentsStopped ? `\n${subagentsStopped} subagent background juga dihentikan.` : "") +
          (dropped ? `\n${dropped} pesan yang menunggu di antrean juga dibatalkan.` : "")
      );
    } else if (subagentsStopped || dropped) {
      const parts = [];
      if (subagentsStopped) parts.push(`${subagentsStopped} subagent background dihentikan`);
      if (dropped) parts.push(`${dropped} pesan antrean dibatalkan`);
      await replyText(msg, `🛑 ${parts.join(" & ")}.`);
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
      await replyRich(
        msg,
        `### Gerbang Keamanan PreToolUse\n\n` +
          `> Mode aktif sesi ini: **\`${escRichInline(current)}\`**\n\n` +
          `| Mode | Perilaku |\n` +
          `| :--- | :--- |\n` +
          `| \`smart\` | **(Default)** Coding normal berjalan bebas; hanya meminta konfirmasi untuk \`git push --force\`, \`rm -rf\` root workspace, \`npm/cargo publish\`, dan deploy produksi |\n` +
          `| \`strict\` | Konfirmasi tambahan untuk semua \`git push\`, koneksi SSH eksternal, dan permintaan HTTP mutasi |\n` +
          `| \`off\` | Otomatis penuh tanpa konfirmasi (tetap memblokir fork bomb dan SSRF metadata; khusus Owner) |\n` +
          `| \`reset\` | Kembalikan ke nilai bawaan \`.env\` dan hapus daftar izin sementara sesi ini |\n\n` +
          `<footer>Ubah mode dengan /approval &lt;mode&gt;</footer>`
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
    interruptSessionSubagents(sessionId, "dihentikan oleh /newtopic");
    await newTopic(sessionId);
    clearSessionTodos(sessionId);
    clearSwarmBoard(sessionId);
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
      return replyRich(
        msg,
        `### Ringkasan Memori Topik\n\n` +
          `> Belum ada ringkasan memori untuk topik ini (percakapan masih singkat atau baru dimulai).\n\n` +
          `<footer>Ringkasan dibuat otomatis saat konteks obrolan mulai panjang</footer>`
      );
    }
    await replyRich(
      msg,
      `### Ringkasan Memori Topik\n\n` +
        `${sanitizeRichMarkdown(state.summary)}\n\n` +
        `<footer>Gunakan /newtopic untuk memulai topik dan konteks memori baru</footer>`
    );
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

    const globalRows = globals.map((s) => `| \`${escRichCell(s.name, 40)}\` | ${escRichCell(s.description, 110)} |`);
    const parts = [
      `### Katalog Keahlian AI`,
      `**Keahlian Bawaan Sistem (${globals.length})**\n\n` +
        `| Nama | Deskripsi |\n| :--- | :--- |\n` +
        globalRows.join("\n")
    ];

    if (userLearned.length === 0) {
      parts.push(
        `**Keahlian Khusus Sesi Ini (0)**\n\n` +
          `> Belum ada keahlian khusus yang disimpan. Jalankan \`/learn [topik]\` setelah menyelesaikan tugas untuk menyimpannya sebagai resep permanen.`
      );
    } else {
      const userRows = userLearned.map((s) => `| \`${escRichCell(s.name, 40)}\` | ${escRichCell(s.description, 110)} |`);
      parts.push(
        `**Keahlian Khusus Sesi Ini (${userLearned.length})**\n\n` +
          `| Nama | Deskripsi |\n| :--- | :--- |\n` +
          userRows.join("\n")
      );
    }

    parts.push("<footer>AI membaca panduan keahlian secara otomatis lewat tool read_skill</footer>");
    await replyRich(msg, parts.join("\n\n"));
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
        ? currentConfig.fallbackModels.map((m, idx) => `${idx + 1}. \`${escRichCell(m, 60)}\``).join(" → ")
        : "_(belum diatur)_";
    const provs = listProviders();
    const provSection =
      provs.length > 0
        ? `**Provider Cadangan (${provs.length})**\n\n` +
          `| # | Provider | Status | Model Fallback |\n` +
          `| :--- | :--- | :--- | :--- |\n` +
          provs
            .map((p) => {
              const st = p.healthy ? "Sehat" : `Cooldown ${p.cooldownSec}s`;
              const mods = p.models.length
                ? p.models.map((m) => `\`${escRichCell(m, 50)}\``).join(", ")
                : "_(belum diatur)_";
              return `| ${p.order} | **${escRichCell(p.name, 30)}** | ${st} | ${mods} |`;
            })
            .join("\n")
        : `**Provider Cadangan (0)**\n\n> Belum ada provider cadangan. Tambahkan lewat \`/provider add\`.`;

    const richText = [
      `### Konfigurasi Sistem`,
      `> **DeepSeek Harness Wire v${DSH_VERSION}** · Identity: \`${escRichInline(dshUserAgent())}\` _(tanpa SDK fingerprint)_`,
      `**Konfigurasi Default (Utama)**\n\n` +
        `| Parameter | Nilai |\n` +
        `| :--- | :--- |\n` +
        `| Model Utama | \`${escRichCell(currentConfig.model || "(belum diatur)", 90)}\` |\n` +
        `| Fallback Default | ${fbDisplay} |\n` +
        `| Base URL | \`${escRichCell(currentConfig.baseUrl || "(belum diatur)", 90)}\` |\n` +
        `| API Key | \`${escRichCell(maskKey(currentConfig.apiKey), 60)}\` |\n` +
        `| Wire Mode | ${modeLabel} |\n` +
        `| Reasoning Effort | \`${escRichCell(currentConfig.reasoningEffort || "auto", 30)}\` |\n` +
        `| PreToolUse Approval | \`${escRichCell(getApprovalMode(getSessionId(msg)), 20)}\` |\n` +
        `| Owner ID | \`${escRichCell(OWNER_ID || "-", 30)}\` |`,
      provSection,
      `> **Urutan saat error:** Model Utama → Fallback Default → Provider #1 → Provider #2 → …`,
      `<details><summary>**Perintah Pengaturan** — ubah Default, Provider, & Akses</summary>\n\n` +
        `| Perintah | Kegunaan |\n` +
        `| :--- | :--- |\n` +
        `| \`/setmodel <model>\` | Ganti model utama Default |\n` +
        `| \`/setfallback [model...]\` | Kelola via tombol (tanpa arg) atau tambah +1 model fallback Default |\n` +
        `| \`/setbaseurl <url>\` | Ganti Base URL Default |\n` +
        `| \`/setapikey <key>\` | Ganti API Key Default |\n` +
        `| \`/setapimode <mode>\` | \`auto\`, \`chat_completions\`, \`anthropic_messages\`, \`codex_responses\` |\n` +
        `| \`/setreasoning <level>\` | \`auto\`, \`none\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\` |\n` +
        `| /provider | Lihat & kelola seluruh provider cadangan |\n` +
        `| \`/approval <mode>\` | \`smart\`, \`strict\`, \`off\`, atau \`reset\` |\n` +
        `| \`/approve <id>\` · \`/reject <id>\` | Setujui atau cabut akses pengguna |\n` +
        `| /resetconfig | Kembalikan pengaturan Default ke \`.env\` |\n\n` +
        `</details>`,
      `<footer>Pengaturan tersimpan otomatis di PostgreSQL · ketik /setfallback (tanpa argumen) untuk cek/hapus fallback via tombol · /provider untuk detail provider</footer>`
    ].join("\n\n");

    await replyRich(msg, richText);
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
      const parts = [
        `### Provider Cadangan (${provs.length})`,
        `> Dipakai berurutan setelah Model Utama dan Fallback Default (\`/setfallback\`) habis.`
      ];

      if (provs.length === 0) {
        parts.push(`_Belum ada provider cadangan terdaftar (0 provider)._`);
      } else {
        const mainRows = provs.map((p) => {
          const health = p.healthy ? "Sehat" : `Cooldown ${p.cooldownSec}s`;
          const modeTxt = p.apiMode === "auto" ? `auto → ${p.resolvedApiMode}` : p.apiMode;
          const modelList =
            p.models.length > 0
              ? p.models.map((m, i) => `${i + 1}. \`${escRichCell(m, 50)}\``).join(" → ")
              : `_Belum diatur (\`/provider fallback ${escRichCell(p.name, 25)} <model>\`)_`;
          return `| ${p.order} | **${escRichCell(p.name, 30)}** | ${health} | \`${escRichCell(modeTxt, 35)}\` · \`${escRichCell(p.reasoningEffort, 15)}\` | ${modelList} |`;
        });
        parts.push(
          `| # | Nama | Status | Wire & Reasoning | Model Fallback |\n` +
            `| :--- | :--- | :--- | :--- | :--- |\n` +
            mainRows.join("\n")
        );

        const endpointRows = provs.map(
          (p) =>
            `| **${escRichCell(p.name, 30)}** | \`${escRichCell(p.baseUrl || "(kosong)", 80)}\` | \`${escRichCell(p.apiKeyMasked, 40)}\` |`
        );
        parts.push(
          `<details><summary>**Detail Endpoint & API Key**</summary>\n\n` +
            `| Provider | Base URL | API Key |\n| :--- | :--- | :--- |\n` +
            endpointRows.join("\n") +
            `\n\n</details>`
        );
      }

      parts.push(
        `<details><summary>**Perintah Pengelolaan Provider**</summary>\n\n` +
          `| Sintaks | Fungsi |\n` +
          `| :--- | :--- |\n` +
          `| \`/provider add <nama> <baseUrl> <apiKey> [mode] [reasoning]\` | Tambah atau perbarui provider cadangan |\n` +
          `| \`/provider fallback [nama] [model...]\` | Kelola via tombol (pilih provider/hapus) atau tambah +1 model fallback |\n` +
          `| \`/provider order\` · \`/provider move <nama> <pos>\` | Ubah urutan prioritas provider via tombol ▲/▼ atau langsung pindah posisi |\n` +
          `| \`/provider key <nama> <apiKey>\` | Ganti API Key provider |\n` +
          `| \`/provider url <nama> <baseUrl>\` | Ganti Base URL provider |\n` +
          `| \`/provider mode <nama> <mode>\` | Ubah wire protokol (\`auto\`, \`chat\`, \`anthropic\`, \`codex\`) |\n` +
          `| \`/provider reasoning <nama> <level>\` | Ubah level penalaran (\`auto\`, \`none\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\`) |\n` +
          `| \`/provider test <nama> [model]\` | Uji koneksi dan respons model provider |\n` +
          `| \`/provider del <nama>\` | Hapus provider dari daftar cadangan |\n\n` +
          `</details>`
      );
      parts.push(
        `<footer>Ketik /provider fallback (tanpa argumen) untuk hapus model via tombol · /provider order untuk ubah urutan provider · Default (/setapikey) tetap terpisah</footer>`
      );
      return replyRich(msg, parts.join("\n\n"));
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
          return await openFallbackManager(msg, "provider", null);
        }
        const rawModels = tokens.slice(2).join(" ").trim();
        return await handleFallbackMutationCommand(msg, "provider", name, rawModels);
      }

      if (sub === "order" || sub === "reorder" || sub === "move" || sub === "mv" || sub === "pos") {
        return await handleProviderOrderCommand(msg, tokens.slice(1));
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
    return await handleFallbackMutationCommand(msg, "default", null, rawArg);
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
      return replyRich(
        msg,
        `### Endpoint Webhook Aktif (0)\n\n` +
          `> Belum ada endpoint webhook masuk yang terdaftar.\n\n` +
          `Buat baru dengan \`/addhook <nama> [notify|agent]\`:\n` +
          `- \`notify\` — teruskan payload ke chat sebagai notifikasi\n` +
          `- \`agent\` — bangunkan AI Agent untuk menindaklanjuti payload secara otomatis\n\n` +
          `<footer>Setelah dibuat, buka tautan HTTPS publik lewat /webhookurl</footer>`
      );
    }
    const rows = hooks.map((h, i) => {
      const last = h.lastFiredAt ? formatInZone(h.lastFiredAt) : "belum pernah";
      const target = `chat \`${h.chatId}\`${h.threadId ? ` · topic \`${h.threadId}\`` : ""}`;
      return `| ${i + 1} | \`${escRichCell(h.name, 40)}\` | \`${escRichCell(h.mode, 15)}\` | ${target} | ${h.fireCount} event · terakhir ${escRichCell(last, 40)} |`;
    });
    await replyRich(
      msg,
      `### Endpoint Webhook Aktif (${hooks.length})\n\n` +
        `| # | Nama | Mode | Target | Aktivitas |\n` +
        `| :--- | :--- | :--- | :--- | :--- |\n` +
        rows.join("\n") +
        `\n\n<footer>Gunakan /delhook &lt;nama&gt; untuk menghapus · /webhookurl untuk membuka tautan publik</footer>`
    );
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

    const desktopReady = checkFeatureReady("desktop");
    if (!desktopReady.ready) {
      return replyRich(
        msg,
        `### Live Desktop Belum Aktif\n\n` +
          `> ${desktopReady.reason}\n\n` +
          `<footer>Upgrade tidak menghapus data, memori, maupun pengaturan .env</footer>`
      );
    }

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

  // --- PERINTAH OWNER: UPGRADE PROFIL LITE -> FULL LANGSUNG VIA BOT ---
  bot.onText(/^\/upgradefull(?:@\w+)?$/, async (msg) => {
    if (msg.from && msg.from.is_bot) return;
    if (!isOwner(msg)) {
      return replyText(msg, "Perintah ini khusus untuk Owner bot.");
    }

    const running = getActiveUpgradeState();
    if (running) {
      const elapsedSec = Math.round((Date.now() - running.startedAt) / 1000);
      return replyRich(
        msg,
        `### Upgrade Sedang Berjalan\n\n` +
          `> Tahap aktif: **${escRichInline(running.stage)}** (${elapsedSec} detik · PID \`${running.pid}\`).\n\n` +
          `<footer>Tunggu hingga proses selesai; bot akan mengirim laporan otomatis</footer>`
      );
    }

    if (getInstallProfile() === "full") {
      return replyRich(
        msg,
        `### Profil Server Sudah Full\n\n` +
          `> Server ini sudah menggunakan profil **Full** (Live Desktop, Remotion, Voice, dan Sandbox Full tersedia).\n\n` +
          `<footer>Jalankan nroz doctor di server bila ingin memeriksa kesehatan tiap komponen</footer>`
      );
    }

    const perm = canRunUpgradeFromBot();
    if (!perm.allowed) {
      return replyRich(
        msg,
        `### Upgrade Memerlukan Akses Server\n\n` +
          `> ${escRichInline(perm.reason)}`
      );
    }

    pruneExpiredBurns();
    const token = crypto.randomBytes(4).toString("hex");
    pendingUpgrades.set(token, {
      chatId: msg.chat.id,
      threadId: msg.message_thread_id || null,
      createdAt: Date.now()
    });
    const { richText, keyboard } = buildUpgradeFullConfirmMessage(token);
    return replyRich(msg, richText, { reply_markup: { inline_keyboard: keyboard } });
  });

  // --- PERINTAH: KONEKTOR WHATSAPP (QR / PAIRING / KELOLA CHAT WA) ---
  const { registerWhatsAppCommands } = require("../whatsapp");
  registerWhatsAppCommands(bot);
}

module.exports = {
  registerCommands,
  registerBotCommands,
  buildStartMessage,
  buildBurnConfirmMessage,
  buildUpgradeFullConfirmMessage,
  buildTasksMessage,
  executeBurnSession,
  handleBurnCallback,
  handleUpgradeFullCallback,
  pendingBurns,
  pendingUpgrades,
  PUBLIC_COMMANDS,
  OWNER_COMMANDS
};
