/**
 * mcpManager.js — Sistem Integrasi Model Context Protocol (MCP) untuk Nroz AI
 * 
 * Mengelola koneksi ke MCP Servers (seperti Playwright Browser Automation, GitHub, Database, dsb),
 * menerjemahkan definisi tool MCP ke format OpenAI function calling, dan menangani
 * eksekusi tool dua arah termasuk pengiriman screenshot gambar otomatis ke Telegram.
 */

const fs = require("fs");
const path = require("path");
const { Client } = require("./node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js");
const { StdioClientTransport } = require("./node_modules/@modelcontextprotocol/sdk/dist/cjs/client/stdio.js");
const { resolveInWorkspace } = require("./lib/pathGuard");
const { fixMcpArgs, describeArgsShape } = require("./lib/mcpArgs");
const { toSandboxPath } = require("./tools/common");
const { ensureHostCdpProxy, switchActiveCdpSession } = require("./desktopManager.js");

const CONFIG_PATH = path.join(__dirname, "mcp_servers.json");

// Peta client aktif: serverName -> { client, transport, tools: [], alive: boolean }
const activeServers = new Map();
const MCP_TOOL_TIMEOUT_MS = Number(process.env.MCP_TOOL_TIMEOUT_MS) || 90_000;

/**
 * Menjalankan client.callTool dengan batas waktu dan dukungan pembatalan (/stop)
 * agar server MCP yang macet (mis. browser hang) tidak membekukan giliran selamanya.
 */
async function callToolWithTimeout(client, payload, { timeoutMs = MCP_TOOL_TIMEOUT_MS, shouldAbort = null } = {}) {
  let timer = null;
  let abortPoller = null;
  const guards = [];

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    guards.push(
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Panggilan MCP '${payload.name}' melebihi batas waktu ${Math.round(timeoutMs / 1000)} detik`);
          err.code = "MCP_TIMEOUT";
          reject(err);
        }, timeoutMs);
      })
    );
  }

  if (typeof shouldAbort === "function") {
    guards.push(
      new Promise((_, reject) => {
        const check = () => {
          if (shouldAbort()) {
            const err = new Error(`Panggilan MCP '${payload.name}' dibatalkan oleh pengguna (/stop)`);
            err.code = "MCP_ABORTED";
            reject(err);
            return true;
          }
          return false;
        };
        if (!check()) {
          abortPoller = setInterval(check, 250);
        }
      })
    );
  }

  try {
    return guards.length > 0
      ? await Promise.race([client.callTool(payload), ...guards])
      : await client.callTool(payload);
  } finally {
    if (timer) clearTimeout(timer);
    if (abortPoller) clearInterval(abortPoller);
  }
}

// Konfigurasi tiap server, disimpan untuk reconnect: serverName -> serverCfg
const serverConfigs = new Map();

// Reconnect yang sedang berjalan (agar panggilan paralel tidak membuka banyak proses): serverName -> Promise
const reconnecting = new Map();

// Peta nama tool ke handler eksekusi: toolName -> { serverName, originalName }
// Client tidak disimpan di sini karena bisa diganti saat reconnect.
const mcpToolsRegistry = new Map();

// Definisi tool format OpenAI untuk digabungkan ke TOOL_DEFINITIONS
let mcpToolDefinitions = [];
// Katalog lengkap untuk tool_search & lazy loading: [{ name, serverName, deferred, def }]
let mcpCatalogEntries = [];
// Sesi -> Set nama tool deferred yang sudah diaktifkan lewat tool_search
const activatedDeferredBySession = new Map();

/**
 * Membaca konfigurasi server MCP dari mcp_servers.json
 */
function loadMcpConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return { mcpServers: {} };
  }
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    console.error("[MCP] Gagal membaca mcp_servers.json:", err.message);
    return { mcpServers: {} };
  }
}

/**
 * Membuka satu koneksi ke MCP server dan menandainya mati saat transport tertutup
 * (misalnya proses Playwright crash), supaya panggilan berikutnya menyambung ulang.
 */
async function connectServer(serverName, serverCfg) {
  if (serverName === "browser") {
    try {
      await ensureHostCdpProxy();
    } catch (err) {
      console.warn("[MCP] Gagal menyiapkan jembatan CDP Host sebelum browser MCP:", err.message);
    }
  }
  const env = { ...process.env, ...(serverCfg.env || {}) };
  const transport = new StdioClientTransport({
    command: serverCfg.command || "npx",
    args: serverCfg.args || [],
    env
  });

  const client = new Client(
    { name: `nroz-${serverName}-client`, version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  await client.connect(transport);
  const listRes = await client.listTools();
  const entry = { client, transport, tools: listRes.tools || [], alive: true };
  client.onclose = () => {
    if (entry.alive) console.warn(`[MCP] ⚠️ Koneksi server '${serverName}' tertutup; akan disambung ulang saat dipakai.`);
    entry.alive = false;
  };
  activeServers.set(serverName, entry);
  return entry;
}

/** Client yang hidup untuk server ini; menyambung ulang kalau koneksinya sudah mati. */
async function getLiveClient(serverName, { forceReconnect = false } = {}) {
  const entry = activeServers.get(serverName);
  if (entry && entry.alive && !forceReconnect) return entry.client;

  if (!reconnecting.has(serverName)) {
    const cfg = serverConfigs.get(serverName);
    if (!cfg) throw new Error(`Konfigurasi MCP server '${serverName}' tidak ditemukan.`);
    const p = (async () => {
      if (entry) {
        entry.alive = false;
        try {
          await entry.client.close();
        } catch (_) {}
      }
      console.log(`[MCP] Menyambung ulang server '${serverName}'...`);
      const fresh = await connectServer(serverName, cfg);
      console.log(`[MCP] ✅ Server '${serverName}' tersambung kembali (${fresh.tools.length} tool).`);
      return fresh.client;
    })().finally(() => reconnecting.delete(serverName));
    reconnecting.set(serverName, p);
  }
  return reconnecting.get(serverName);
}

/** Error yang berarti koneksi ke proses MCP putus (bukan error dari tool itu sendiri). */
function isConnectionError(err) {
  return /connection closed|not connected|EPIPE|ECONNRESET|transport|write after end|process exited/i.test(
    String(err?.message || err)
  );
}

/**
 * Vision-in-the-Loop: menganalisis screenshot browser secara visual menggunakan model aktif
 * agar AI dapat melihat sendiri hasil UI web (layout, kontras, elemen rusak/error) dan memperbaikinya.
 */
async function analyzeScreenshotWithVision(base64Data, mimeType = "image/png", context = {}, args = {}) {
  if (!base64Data || args?.analyze_visual === false) return null;
  let activeClient = context.client || null;
  let activeModel = context.model || null;

  if (!activeClient || !activeModel) {
    try {
      const { getClient, getConfig } = require("./bot/config");
      activeClient = activeClient || getClient();
      activeModel = activeModel || getConfig()?.model;
    } catch (_) {}
  }
  if (!activeClient || !activeModel) return null;

  const cleanMime = mimeType && mimeType.startsWith("image/") ? mimeType : "image/png";
  const focusHint =
    args?.visual_focus || args?.prompt
      ? `\nFokus pemeriksaan khusus: ${String(args.visual_focus || args.prompt).trim()}`
      : "";
  const promptText =
    "Analisis screenshot tampilan layar web ini secara ringkas dan objektif (maks 5 poin):\n" +
    "1. Status halaman (apakah tampil utuh, kosong/blank, atau ada pesan error).\n" +
    "2. Kondisi layout, keselarasan elemen, proporsi, dan keterbacaan teks/kontras warna.\n" +
    "3. Deteksi bug visual (elemen bertumpuk, terpotong, overflow, atau gambar rusak).\n" +
    "4. Rekomendasi spesifik perbaikan CSS/HTML jika ditemukan kekurangan tampilan." +
    focusHint;

  try {
    const res = await activeClient.chat.completions.create(
      {
        model: activeModel,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptText },
              {
                type: "image_url",
                image_url: { url: `data:${cleanMime};base64,${base64Data}` }
              }
            ]
          }
        ],
        stream: false
      },
      { timeout: 20_000, maxRetries: 0, sessionId: context?.sessionId || "" }
    );
    const analysis = res?.choices?.[0]?.message?.content?.trim();
    return analysis || null;
  } catch (err) {
    console.warn(`[MCP Vision] Analisis visual screenshot dilewati (${err.message})`);
    return null;
  }
}

function registerServerTools(serverName, serverCfg, tools) {
  for (const t of tools) {
    // Standarisasi nama tool
    let toolName = t.name;
    if (serverCfg.toolPrefix !== undefined) {
      if (serverCfg.toolPrefix === false || serverCfg.toolPrefix === "") {
        toolName = t.name;
      } else {
        toolName = `${serverCfg.toolPrefix}${t.name}`;
      }
    } else if (!toolName.startsWith(`${serverName}_`) && !toolName.startsWith(serverName)) {
      toolName = `${serverName}_${t.name}`;
    }

    const reg = { serverName, originalName: t.name };
    mcpToolsRegistry.set(toolName, reg);
    // Daftarkan juga alias originalName jika berbeda, agar fleksibel
    if (toolName !== t.name) mcpToolsRegistry.set(t.name, reg);
    // Daftarkan alias sequential_thinking jika nama aslinya sequentialthinking
    if (toolName === "sequentialthinking" || t.name === "sequentialthinking") {
      mcpToolsRegistry.set("sequential_thinking", reg);
    }

    const defObj = {
      type: "function",
      function: {
        name: toolName,
        description: `[MCP: ${serverName}] ${t.description || "Tool dari MCP server"}`,
        parameters: t.inputSchema || { type: "object", properties: {} }
      }
    };
    const isDeferred =
      Boolean(serverCfg.deferred) ||
      ((process.env.MCP_LAZY_LOADING || "off").toLowerCase() === "on" && serverCfg.deferred !== false);

    mcpCatalogEntries.push({
      name: toolName,
      serverName,
      deferred: isDeferred,
      def: defObj
    });

    if (!isDeferred) {
      mcpToolDefinitions.push(defObj);
    }
  }
}

/**
 * Menginisialisasi dan menghubungkan seluruh MCP Server yang aktif
 */
async function initMCP() {
  const config = loadMcpConfig();
  const servers = config.mcpServers || {};

  mcpToolsRegistry.clear();
  mcpToolDefinitions = [];
  mcpCatalogEntries = [];

  for (const [serverName, serverCfg] of Object.entries(servers)) {
    if (serverCfg.enabled === false) {
      console.log(`[MCP] Server '${serverName}' dinonaktifkan (enabled: false).`);
      continue;
    }

    serverConfigs.set(serverName, serverCfg);
    try {
      console.log(`[MCP] Memulai koneksi ke server '${serverName}'...`);
      const entry = await connectServer(serverName, serverCfg);
      registerServerTools(serverName, serverCfg, entry.tools);
      console.log(`[MCP] ✅ Server '${serverName}' berhasil terhubung (${entry.tools.length} tool aktif).`);
    } catch (err) {
      console.error(`[MCP] ❌ Gagal menghubungkan server '${serverName}':`, err.message);
    }
  }

  return {
    connectedServers: Array.from(activeServers.keys()),
    totalTools: mcpToolsRegistry.size
  };
}

/**
 * Mengembalikan definisi tool MCP untuk digabungkan dengan tool agen
 * (termasuk tool MCP deferred yang telah diaktifkan di sesi tersebut lewat `tool_search`).
 */
function getMcpToolDefinitions(sessionId = null) {
  if (!sessionId) return mcpToolDefinitions;
  const activeSet = activatedDeferredBySession.get(String(sessionId));
  if (!activeSet || activeSet.size === 0) return mcpToolDefinitions;
  const extra = mcpCatalogEntries
    .filter((e) => e.deferred && activeSet.has(e.name))
    .map((e) => e.def);
  return extra.length > 0 ? [...mcpToolDefinitions, ...extra] : mcpToolDefinitions;
}

function getAllRegisteredMcpTools() {
  return mcpCatalogEntries;
}

function activateMcpToolsForSession(sessionId, toolNames = []) {
  const sid = String(sessionId || "default");
  if (!activatedDeferredBySession.has(sid)) {
    activatedDeferredBySession.set(sid, new Set());
  }
  const set = activatedDeferredBySession.get(sid);
  for (const n of toolNames) {
    if (n) set.add(String(n));
  }
  return Array.from(set);
}

function activateMcpServerForSession(sessionId, serverName) {
  const target = String(serverName || "").trim();
  if (!target) return [];
  const names = mcpCatalogEntries
    .filter((e) => e.serverName === target && e.deferred)
    .map((e) => e.name);
  if (names.length === 0) return [];
  return activateMcpToolsForSession(sessionId, names);
}

/**
 * Mengecek apakah tool tertentu disediakan oleh MCP
 * @param {string} name
 */
function hasMcpTool(name) {
  return mcpToolsRegistry.has(name);
}

/**
 * Menjalankan tool MCP
 * @param {string} name - Nama tool
 * @param {object} args - Argumen tool
 * @param {object} context - Konteks (sessionId, chatId, bot, dsb)
 */
async function callMcpTool(name, args = {}, context = {}) {
  const reg = mcpToolsRegistry.get(name);
  if (!reg) {
    return `❌ Tool MCP '${name}' tidak terdaftar.`;
  }

  const { originalName, serverName } = reg;

  try {
    // Sanitasi args: pastikan hanya field primitif/serializable yang diteruskan ke MCP transport
    // (Abaikan referensi circular seperti bot, client, function callback jika tidak sengaja disertakan)
    const cleanArgs = {};
    if (typeof args === "object" && args !== null) {
      for (const [k, v] of Object.entries(args)) {
        if (k === "bot" || k === "client" || typeof v === "function") continue;
        cleanArgs[k] = v;
      }
    }

    // Betulkan kesalahan argumen yang sudah dikenal (mis. revisesThought: 0, path browser) sebelum dikirim,
    // supaya model tidak membuang satu langkah untuk mengulang panggilan.
    const { args: callArgs, fixes } = fixMcpArgs(originalName, cleanArgs, context);
    if (fixes.length) console.log(`[MCP] Argumen '${name}' dibetulkan: ${fixes.join("; ")}`);

    // Arahkan jembatan CDP Host ke container sandbox milik sesi aktif sebelum memanggil browser MCP
    let forceSessionReconnect = false;
    if (serverName === "browser") {
      const { switched } = await switchActiveCdpSession(context.sessionId || "default");
      forceSessionReconnect = Boolean(switched);
    }

    // Kalau proses MCP mati (crash/OOM), hang (timeout), atau sesi sandbox berpindah, sambung ulang bersih.
    let result;
    const callOpts = { timeoutMs: MCP_TOOL_TIMEOUT_MS, shouldAbort: context?.shouldAbort || null };
    try {
      const client = await getLiveClient(serverName, { forceReconnect: forceSessionReconnect });
      result = await callToolWithTimeout(client, { name: originalName, arguments: callArgs }, callOpts);
    } catch (err) {
      if (err?.code === "MCP_ABORTED") {
        return `🛑 Panggilan tool MCP '${name}' dibatalkan karena tugas dihentikan pengguna (/stop).`;
      }
      if (err?.code === "MCP_TIMEOUT") {
        // Paksa restart server MCP yang macet di latar belakang supaya panggilan berikutnya sehat
        console.warn(`[MCP] '${name}' timeout — merestart server '${serverName}'...`);
        getLiveClient(serverName, { forceReconnect: true }).catch(() => {});
        return `⏱️ ${err.message}. Server MCP '${serverName}' sedang di-restart otomatis — coba ulangi sekali lagi jika perlu.`;
      }
      if (!isConnectionError(err) && serverName !== "browser") throw err;
      console.warn(`[MCP] Panggilan '${name}' gagal (${err.message}); mencoba sambung ulang.`);
      const client = await getLiveClient(serverName, { forceReconnect: true });
      result = await callToolWithTimeout(client, { name: originalName, arguments: callArgs }, callOpts);
    }

    const parts = result.content || [];
    let textOutput = "";
    const savedImages = [];

    for (const part of parts) {
      if (part.type === "text") {
        textOutput += (textOutput ? "\n" : "") + part.text;
      } else if (part.type === "image" && part.data) {
        try {
          const sessionId = context.sessionId || "default";
          const guard = resolveInWorkspace("/workspace/artifacts", sessionId);
          if (!guard.ok) throw new Error(guard.error);
          const artifactsDir = guard.path;
          if (!fs.existsSync(artifactsDir)) {
            fs.mkdirSync(artifactsDir, { recursive: true });
          }

          const ext = part.mimeType?.includes("jpeg") ? "jpg" : "png";
          const fileName = `screenshot_${Date.now()}.${ext}`;
          const filePath = path.join(artifactsDir, fileName);

          const imgBuffer = Buffer.from(part.data, "base64");
          fs.writeFileSync(filePath, imgBuffer);
          const visionNote = await analyzeScreenshotWithVision(part.data, part.mimeType, context, cleanArgs);
          savedImages.push({ filePath, fileName, visionNote });

          // Otomatis kirim ke Telegram jika context bot & chatId tersedia!
          if (context.bot && context.chatId) {
            try {
              const sendOpts = {
                caption: `📸 *Tampilan Layar Web:* \`${fileName}\``,
                parse_mode: "Markdown"
              };
              if (context.threadId) sendOpts.message_thread_id = context.threadId;
              await context.bot.sendPhoto(context.chatId, filePath, sendOpts);
              if (typeof context.onMediaSent === "function") context.onMediaSent("photo");
            } catch (sendErr) {
              console.error("[MCP] Gagal mengirim screenshot ke Telegram:", sendErr.message);
            }
          }
        } catch (imgErr) {
          console.error("[MCP] Gagal menyimpan screenshot gambar:", imgErr.message);
        }
      }
    }

    if (savedImages.length > 0) {
      const imgNote = savedImages
        .map((img) => {
          const base = `📸 [Screenshot berhasil disimpan di /workspace/artifacts/${img.fileName} dan dikirim ke Telegram]`;
          return img.visionNote ? `${base}\n\n👁️ [Analisis Visual UI Otomatis]:\n${img.visionNote}` : base;
        })
        .join("\n\n");
      textOutput = (textOutput ? textOutput + "\n\n" : "") + imgNote;
    }

    // Log penuh kalau server menolak panggilan (log ringkas di bot memotong pesan di 200 karakter).
    if (result.isError) {
      console.warn(
        `[MCP] '${name}' ditolak server '${serverName}': ${textOutput.slice(0, 1500)}\n` +
          `[MCP]   bentuk argumen: ${describeArgsShape(callArgs)}`
      );
    }

    if (!textOutput) {
      textOutput = result.isError ? "❌ Operasi MCP selesai dengan error tanpa pesan teks." : "✅ Operasi MCP berhasil diselesaikan.";
    }

    if (textOutput && context.sessionId) {
      textOutput = toSandboxPath(textOutput, context.sessionId);
    }

    return textOutput;
  } catch (err) {
    return `❌ Gagal menjalankan tool MCP '${name}' (${serverName}): ${err.message}`;
  }
}

/**
 * Menutup semua koneksi MCP server (saat bot shutdown / restart)
 */
async function closeAllMcp() {
  for (const [serverName, s] of activeServers.entries()) {
    s.alive = false;
    try {
      await s.client.close();
      console.log(`[MCP] Server '${serverName}' ditutup.`);
    } catch (_) {}
  }
  activeServers.clear();
  mcpToolsRegistry.clear();
}

/**
 * Mendapatkan status ringkasan MCP
 */
function getMcpStatus() {
  const status = [];
  for (const [name, s] of activeServers.entries()) {
    status.push({
      server: name,
      toolsCount: s.tools.length,
      tools: s.tools.map((t) => t.name)
    });
  }
  return status;
}

module.exports = {
  initMCP,
  getMcpToolDefinitions,
  getAllRegisteredMcpTools,
  activateMcpToolsForSession,
  activateMcpServerForSession,
  hasMcpTool,
  callMcpTool,
  analyzeScreenshotWithVision,
  closeAllMcp,
  callToolWithTimeout,
  getMcpStatus
};
