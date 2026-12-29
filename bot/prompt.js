/**
 * bot/prompt.js — System prompt inti bergaya DeepSeek Harness (`dsh`) + penyusunan pesan cache-safe.
 *
 * Invarian arsitektur:
 * - Pesan `[0]` selalu tepat SATU `{ role: "system", content: systemContent }` statis agar
 *   prefix-cache upstream tetap hangat dan kompatibel penuh dengan semua router wire.
 * - Konteks dinamis per giliran (waktu WIB, ringkasan memori obrolan, & memori proyek `<memory-context>`)
 *   disisipkan ke salinan API pesan `user` terakhir (tanpa mengubah riwayat yang tersimpan di DB).
 * - Pesan `user` terakhir dipindai otomatis oleh `autoActivateDeferredToolsForText` agar tool spesialis
 *   maupun MCP `browser` yang relevan langsung aktif di ronde pertama tanpa membuang langkah `tool_search`.
 */

const skillsManager = require("../skillsManager.js");
const mcpManager = require("../mcpManager.js");
const { getInjectedMemoryContext } = require("../workspaceMemoryManager.js");
const { getTranscriptTurnId, tagTranscriptMessage } = require("./turnTranscript");
const { autoActivateDeferredToolsForText } = require("../tools/definitions");
const ctx = require("./context");
const { getConfig } = require("./config");

function extractUserMessagePlainText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

// === SISTEM PROMPT INTI (FAKTA LINGKUNGAN MURNI, 100% INISIATIF AI, & CACHE-SAFE) ===
function getBaseSystemPrompt(sessionId = null) {
  const skillsIndex = skillsManager.getSkillsPromptIndex(sessionId);
  const metaLines = [];
  if (ctx.botUsername) metaLines.push(`Handle Telegram: @${ctx.botUsername}`);
  metaLines.push("Platform: telegram");
  if (getConfig()?.model) metaLines.push(`Model: ${getConfig().model}`);

  const sections = [
    `Lingkungan kerja: bot Telegram yang terhubung ke Docker Sandbox Linux (VPS).

## Lingkungan
- Folder kerja \`/workspace\`: \`uploads/\` (file dari user), \`work/\` (area kerja), \`artifacts/\` (output untuk dikirim via \`send_photo\`/\`send_file\`), \`.memory/\` (memori sesi).
- Tersedia di sandbox (\`/opt/shared\`): Python 3.12, Node.js 22, \`git\`, \`rg\`, \`ffmpeg\`, Blender, pustaka data/PDF/Office, serta Chromium GUI (\`DISPLAY=:99\`, \`/usr/local/bin/chromium\`, \`/usr/lib/node_modules/playwright-core\`, CDP \`127.0.0.1:9222\`, \`browser-cli\`).
- Tool spesialis tambahan (video, dokumen/OCR, vision, browser/desktop, jadwal, RAG, dll.) tersedia on-demand lewat \`tool_search\`.
- Format tampilan: Telegram Rich Messages mendukung Markdown (heading, tabel, daftar, kutipan, blok kode, \`<details><summary>...</summary>...</details>\`, LaTeX).`,
    skillsIndex,
    metaLines.join("\n")
  ].filter(Boolean);

  return sections.join("\n\n");
}

/**
 * Menyusun blok `<memory-context>` agar pesan `system` di indeks 0 tetap tunggal dan 100% statis lintas giliran.
 */
function buildEphemeralTurnContextBlock(sessionId = null, extraSystemNotes = [], { skipTraceTurnIds = [] } = {}) {
  const now = new Date().toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });

  const sections = [];
  if (extraSystemNotes.length > 0) {
    sections.push(...extraSystemNotes);
  }
  if (sessionId) {
    // Frozen Snapshot menjaga blok memori sesi stabil agar prefix/turn cache upstream tidak pecah di tengah sesi
    const memoryInject = getInjectedMemoryContext(sessionId, { useFrozenSnapshot: true, skipTraceTurnIds });
    if (memoryInject) {
      sections.push(`=== MEMORI PROYEK & KEPUTUSAN SESI (FROZEN SNAPSHOT) ===\n${memoryInject}`);
    }
  }
  sections.push(`Waktu sekarang: ${now} WIB (Asia/Jakarta).`);

  return `<memory-context>\n${sections.join("\n\n")}\n</memory-context>`;
}

function activateSessionToolsFromUserText(sessionId, userText) {
  if (!sessionId || !userText) return;
  const activated = autoActivateDeferredToolsForText(sessionId, userText);
  if (
    activated.mcpServers.length > 0 &&
    typeof mcpManager.activateMcpServerForSession === "function"
  ) {
    for (const serverName of activated.mcpServers) {
      mcpManager.activateMcpServerForSession(sessionId, serverName);
    }
  }
}

function buildMessagesWithSystem(historyMessages, sessionId = null) {
  const systemContent = getBaseSystemPrompt(sessionId);
  const extraSystemNotes = [];
  const cleanHistory = [];
  const transcriptTurnIds = new Set();

  for (const m of historyMessages || []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "system") {
      if (typeof m.content === "string" && m.content.trim()) {
        extraSystemNotes.push(m.content.trim());
      }
      continue;
    }
    const copy = { ...m };
    const turnId = getTranscriptTurnId(m);
    if (turnId) {
      transcriptTurnIds.add(turnId);
      tagTranscriptMessage(copy, turnId); // penanda ikut ke salinan (dipakai midTurnCompressor)
    }
    cleanHistory.push(copy);
  }

  const contextBlock = buildEphemeralTurnContextBlock(sessionId, extraSystemNotes, {
    skipTraceTurnIds: [...transcriptTurnIds]
  });

  // Sisipkan ke pesan `user` terakhir + auto-aktifkan tool spesialis yang relevan dengan permintaan user tersebut
  let injected = false;
  for (let i = cleanHistory.length - 1; i >= 0; i--) {
    const item = cleanHistory[i];
    if (item.role === "user") {
      if (sessionId) {
        activateSessionToolsFromUserText(sessionId, extractUserMessagePlainText(item.content));
      }
      if (typeof item.content === "string") {
        cleanHistory[i] = { ...item, content: `${item.content}\n\n${contextBlock}` };
        injected = true;
      } else if (Array.isArray(item.content)) {
        cleanHistory[i] = { ...item, content: [...item.content, { type: "text", text: contextBlock }] };
        injected = true;
      }
      break;
    }
  }

  // Jika history belum memiliki pesan user (mis. `agentTrigger.js` yang push user setelah ini),
  // sisipkan sebagai konteks pembuka sebelum giliran baru dimulai.
  if (!injected) {
    cleanHistory.unshift({ role: "user", content: contextBlock });
  }

  return [
    { role: "system", content: systemContent }, // Tepat SATU system message statis (prefix-cache invariant)
    ...cleanHistory
  ];
}

module.exports = {
  getBaseSystemPrompt,
  buildEphemeralTurnContextBlock,
  buildMessagesWithSystem,
  activateSessionToolsFromUserText
};
