/**
 * bot/text.js — Fungsi teks murni (tanpa Telegram) untuk format jawaban, Rich Markdown, dan potongan pesan.
 */

const path = require("path");

/** Batas teks per pesan legacy sendMessage (maks 4096). */
const MESSAGE_LIMIT = 4000;

/** Batas aman per pesan sendRichMessage (maks API 32.768 UTF-8 karakter; sisakan ruang <details> & <footer>). */
const RICH_MESSAGE_LIMIT = 26000;

function cleanAnswer(text) {
  return String(text || "")
    .replace(/\*\*/g, "*") // Ubah **bold** (OpenAI) menjadi *bold* (Telegram Markdown legacy)
    .replace(/### /g, ""); // Hapus simbol heading ### pada mode legacy
}

function cleanFileTags(text) {
  if (!text) return "";
  return text
    .replace(/<<<ZIP:\s*[^\n>]+\.zip\s*>>>/gi, "")
    .replace(/<<<SENDFILE:\s*[^\n>]+\s*>>>/gi, "")
    .replace(/<<<(?:SENDPHOTO|SENDIMAGE):\s*[^\n>]+\s*>>>/gi, "")
    .replace(/<<<SENDVIDEO:\s*[^\n>]+\s*>>>/gi, "")
    // Direktif pengiriman media native ala Hermes Telegram Gateway (`MEDIA:/path` & `[[audio_as_voice]]` / `[[as_document]]`)
    .replace(/^[ \t]*MEDIA:\s*(?:\/workspace\/|\.\/|[A-Za-z0-9_.-]+\/)[^\s\n`"'<>]+[ \t]*$/gim, "")
    .replace(/\[\[(?:audio_as_voice|as_document)\]\]/gi, "")
    .replace(/<<<FILE:\s*([^\n>]+)>>>\s*\n([\s\S]*?)<<<ENDFILE>>>/gi, (match, fname, code) => {
      const ext = path.extname(fname).replace(".", "") || "";
      return `\`\`\`${ext}\n// File: ${fname}\n${code}\n\`\`\``;
    });
}

/** Bersihkan tag internal AI pada teks yang masih mengalir (belum tentu tertutup >>>). */
function cleanStreamingFileTags(text) {
  if (!text) return "";
  return cleanFileTags(text)
    .replace(/<<<(?:ZIP|SENDFILE|SENDPHOTO|SENDIMAGE|SENDVIDEO):[^\n>]*>?/gi, "")
    .replace(/^[ \t]*MEDIA:[^\n]*$/gim, "")
    .replace(/\[\[(?:audio_as_voice|as_document)[^\]]*\]?\]?$/i, "")
    .replace(/<<<FILE:\s*([^\n>]+)>>>?/gi, "\n```text\n// File: $1\n")
    .replace(/<<<ENDFILE>>>?/gi, "\n```\n")
    .replace(/<<<[A-Z]*:?[^\n>]*$/i, ""); // potong tag parsial di ekor stream
}

function cleanDraftPreview(text) {
  if (!text) return "";
  return cleanAnswer(cleanFileTags(text))
    .replace(/<<<ZIP:[^\n>]*>?/gi, "")
    .replace(/<<<FILE:\s*([^\n>]+)>>>?/gi, "\n[File: $1]\n")
    .replace(/<<<ENDFILE>>>?/gi, "");
}

function escapeHtmlBasic(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Tutup code fence ``` yang masih ganjil saat streaming agar blok kode tampil rapi secara live. */
function closeUnbalancedFences(mdText) {
  const input = String(mdText || "");
  const fences = input.match(/^[ \t]*```/gm) || [];
  if (fences.length % 2 === 1) {
    return input + "\n```";
  }
  return input;
}

/**
 * Menyiapkan teks Markdown dari LLM agar 100% aman untuk InputRichMessage(markdown):
 * - Mempertahankan GFM utuh (**bold**, # Heading, | Tabel |, ```kode```, $LaTeX$, > kutipan, link).
 * - Menutup code fence terbuka bila `isDraft: true`.
 * - Meng-escape `<` dan `>` liar di luar code/math (misal `vector<int>` atau `a < b`) agar parser
 *   Rich Markdown Telegram tidak mengiranya sebagai tag HTML ilegal.
 */
function sanitizeRichMarkdown(mdText, { isDraft = false } = {}) {
  if (!mdText) return "";

  let working = isDraft ? cleanStreamingFileTags(mdText) : cleanFileTags(mdText);
  if (isDraft) {
    working = closeUnbalancedFences(working);
  }

  const placeholders = [];
  const stash = (frag) => {
    const idx = placeholders.length;
    placeholders.push(frag);
    return `\x00RMPH${idx}END\x00`;
  };

  // 1. Amankan fenced code block ```...```
  working = working.replace(/```[^\n`]*\n[\s\S]*?```/g, (m) => stash(m));

  // 2. Amankan blok rumus $$...$$
  working = working.replace(/\$\$[\s\S]*?\$\$/g, (m) => stash(m));

  // 3. Amankan inline code `...`
  working = working.replace(/`[^`\n]+`/g, (m) => stash(m));

  // 4. Amankan tautan Markdown [label](url) agar '&' di query URL tidak berubah
  working = working.replace(/\[[^\]]+\]\([^\)\n]+\)/g, (m) => stash(m));

  // 5. Amankan rumus inline $...$ (hindari nominal uang seperti $100)
  working = working.replace(/(?<!\w)\$(?!\s)[^\$\n]+?(?<!\s)\$(?!\d)/g, (m) => stash(m));

  // 6. Amankan tag HTML inline yang memang didukung resmi oleh Rich Markdown
  const allowedTags = [];
  working = working.replace(/<\/?(?:u|ins|s|del|strike|sub|sup|mark|br|tg-spoiler)\s*\/?>/gi, (m) => {
    const idx = allowedTags.length;
    allowedTags.push(m);
    return `\x00RMTAG${idx}END\x00`;
  });

  // 7. Escape '&' liar (selain entitas valid), '<', dan '>'
  working = working
    .replace(
      /&(?!lt;|gt;|amp;|quot;|apos;|nbsp;|hellip;|mdash;|ndash;|lsquo;|rsquo;|ldquo;|rdquo;|#\d+;|#x[0-9a-fA-F]+;)/g,
      "&amp;"
    )
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  // 8. Pulihkan tanda blockquote Markdown '>' atau '>>' di awal baris
  working = working.replace(/^([ \t]*(?:&gt;[ \t]*)+)/gm, (m) => m.replace(/&gt;/g, ">"));

  for (let i = 0; i < allowedTags.length; i++) {
    working = working.replace(`\x00RMTAG${i}END\x00`, allowedTags[i]);
  }
  for (let i = 0; i < placeholders.length; i++) {
    working = working.replace(`\x00RMPH${i}END\x00`, placeholders[i]);
  }

  return working.trim();
}

/** Susun ringkasan langkah tool agent ke dalam blok lipat <details> untuk Rich Message. */
function formatToolStepsDetails(steps = [], { open = false } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return "";
  const recent = steps.slice(-15);
  const lines = recent.map((s) => {
    const icon = s.ok === false ? "❌" : "✅";
    const desc = sanitizeRichMarkdown(String(s.desc || "").replace(/\s+/g, " ").trim());
    const res = s.result ? ` — _${sanitizeRichMarkdown(String(s.result).slice(0, 80))}_` : "";
    return `- ${icon} **#${s.n}** ${desc}${res}`;
  });
  if (steps.length > recent.length) {
    lines.unshift(`- _… ${steps.length - recent.length} langkah sebelumnya_`);
  }
  const openAttr = open ? " open" : "";
  return `<details${openAttr}><summary>🔧 **Langkah Agent (${steps.length} tool)**</summary>\n\n${lines.join("\n")}\n\n</details>`;
}

/** Susun ringkasan checklist todo_list ke dalam blok lipat <details> untuk Rich Message. */
function formatTodoSummaryDetails(todoSummary = null, { open = false } = {}) {
  if (!todoSummary || !Array.isArray(todoSummary.lines) || todoSummary.lines.length === 0) return "";
  const openAttr = open ? " open" : "";
  const safeLines = todoSummary.lines.map((l) => sanitizeRichMarkdown(l)).join("\n");
  return `<details${openAttr}><summary>📋 **Rencana Tugas (${todoSummary.doneCount}/${todoSummary.totalCount} selesai)**</summary>\n\n${safeLines}\n\n</details>`;
}

/**
 * Menyusun payload Markdown untuk `sendRichMessageDraft` (khusus chat pribadi):
 * memanfaatkan `<tg-thinking>`, `<details>` reasoning/langkah tool/todo_list, dan Rich Markdown live.
 */
function buildRichDraftMarkdown({
  content = "",
  reasoning = "",
  steps = [],
  todoSummary = null,
  statusText = "",
  showThinking = true,
  showSteps = true
} = {}) {
  const c = String(content || "").trim();
  const r = String(reasoning || "").trim();
  const parts = [];
  const todoBlock = todoSummary && todoSummary.activeCount > 0 ? formatTodoSummaryDetails(todoSummary, { open: false }) : "";

  if (!c && !r) {
    const label = escapeHtmlBasic(statusText || "🧠 Memproses permintaan...");
    parts.push(`<tg-thinking>${label}</tg-thinking>`);
    if (todoBlock) parts.push(todoBlock);
    if (showSteps && steps.length > 0) {
      parts.push(formatToolStepsDetails(steps, { open: false }));
    }
    return parts.join("\n\n");
  }

  if (r && !c) {
    const label = escapeHtmlBasic(statusText || "💭 Sedang bernalar...");
    parts.push(`<tg-thinking>${label}</tg-thinking>`);
    if (todoBlock) parts.push(todoBlock);
    if (showSteps && steps.length > 0) {
      parts.push(formatToolStepsDetails(steps, { open: false }));
    }
    if (showThinking) {
      const rTail = r.length > 2500 ? r.slice(-2500) : r;
      const safeR = sanitizeRichMarkdown(rTail, { isDraft: true });
      if (safeR) {
        parts.push(`<details open><summary>💭 **Proses Berpikir**</summary>\n\n${safeR}\n\n</details>`);
      }
    }
    return parts.join("\n\n");
  }

  // Konten utama sedang mengalir (streaming)
  if (statusText) {
    parts.push(`<tg-thinking>${escapeHtmlBasic(statusText)}</tg-thinking>`);
  }
  if (todoBlock) parts.push(todoBlock);
  if (showSteps && steps.length > 0) {
    parts.push(formatToolStepsDetails(steps, { open: false }));
  }
  if (showThinking && r) {
    const rTrim = r.length > 3500 ? r.slice(0, 3500) + "…" : r;
    const safeR = sanitizeRichMarkdown(rTrim, { isDraft: false });
    if (safeR) {
      parts.push(`<details><summary>💭 **Reasoning (${r.length} karakter)**</summary>\n\n${safeR}\n\n</details>`);
    }
  }

  const cWindow = c.length > 23000 ? c.slice(-23000) : c;
  const safeC = sanitizeRichMarkdown(cWindow, { isDraft: true });
  if (safeC) parts.push(safeC);

  return parts.join("\n\n") || `<tg-thinking>🧠 Menyusun jawaban...</tg-thinking>`;
}

/**
 * Menyusun payload Markdown final untuk `sendRichMessage` (berfungsi di Chat Pribadi & Grup!).
 */
function buildRichFinalMarkdown({
  content = "",
  reasoning = "",
  steps = [],
  footer = "",
  showThinking = true,
  showSteps = true
} = {}) {
  const c = String(content || "").trim();
  const r = String(reasoning || "").trim();
  const parts = [];

  if (showSteps && steps.length > 0) {
    parts.push(formatToolStepsDetails(steps, { open: false }));
  }

  if (showThinking && r) {
    const rTrim = r.length > 4500 ? r.slice(0, 4500) + "…" : r;
    const safeR = sanitizeRichMarkdown(rTrim, { isDraft: false });
    if (safeR) {
      parts.push(`<details><summary>💭 **Reasoning (${r.length} karakter)**</summary>\n\n${safeR}\n\n</details>`);
    }
  }

  const body = c || r;
  if (body) {
    const safeBody = sanitizeRichMarkdown(body.slice(0, RICH_MESSAGE_LIMIT), { isDraft: false });
    if (safeBody) parts.push(safeBody);
  }

  if (footer) {
    parts.push(`<footer>${escapeHtmlBasic(footer)}</footer>`);
  }

  return parts.join("\n\n") || "(AI mengembalikan jawaban kosong)";
}

/** Blok terstruktur anti-gagal (InputRichBlock[]) bila sintaks Markdown eksotis ditolak parser. */
function buildFallbackRichBlocks({
  content = "",
  reasoning = "",
  steps = [],
  footer = "",
  showThinking = true,
  showSteps = true
} = {}) {
  const blocks = [];
  const c = cleanFileTags(String(content || "")).trim();
  const r = String(reasoning || "").trim();

  if (showSteps && Array.isArray(steps) && steps.length > 0) {
    const summaryLines = steps
      .slice(-15)
      .map((s) => `${s.ok === false ? "❌" : "✅"} #${s.n} ${s.desc}${s.result ? ` (${s.result.slice(0, 60)})` : ""}`)
      .join("\n");
    blocks.push({
      type: "details",
      summary: `🔧 Langkah Agent (${steps.length} tool)`,
      blocks: [{ type: "paragraph", text: summaryLines.slice(0, 4000) }]
    });
  }

  if (showThinking && r) {
    blocks.push({
      type: "details",
      summary: `💭 Reasoning (${r.length} karakter)`,
      blocks: [{ type: "paragraph", text: r.slice(0, 4000) }]
    });
  }

  blocks.push({
    type: "paragraph",
    text: (c || r || "(AI mengembalikan jawaban kosong)").slice(0, RICH_MESSAGE_LIMIT)
  });

  if (footer) {
    blocks.push({ type: "footer", text: String(footer).slice(0, 500) });
  }
  return blocks;
}

/** Deteksi tabel Markdown (| Kolom | Kolom |\n|---|---|). */
function hasMarkdownTable(text) {
  if (!text) return false;
  return /\|[^\n\r]+\|\r?\n\|[\s\-:|]+\|\r?\n\|[^\n\r]+\|/.test(text);
}

/** Error Telegram karena Markdown / Rich Message tidak valid. */
function isParseError(err) {
  return /can't parse|can't find end of|unsupported start tag|entity beginning|invalid rich|unclosed|tag/i.test(
    String(err?.message || err)
  );
}

/** Error Telegram karena teks terlalu panjang. */
function isTooLongError(err) {
  return /message is too long|text is too long|MESSAGE_TOO_LONG/i.test(String(err?.message || err));
}

/**
 * Memecah teks panjang menjadi potongan <= limit karakter.
 * - Code block yang terpotong ditutup di potongan ini lalu dibuka lagi (dengan bahasa yang sama)
 *   di potongan berikutnya, supaya format Telegram tidak rusak.
 * - Baris yang sendirinya lebih panjang dari limit dipotong paksa.
 */
function splitMessage(text, limit = MESSAGE_LIMIT) {
  const input = String(text ?? "");
  if (input.length <= limit) return [input];

  const maxPiece = Math.max(100, limit - 200);
  const pieces = [];
  for (const line of input.split("\n")) {
    if (line.length <= maxPiece) {
      pieces.push(line);
    } else {
      for (let i = 0; i < line.length; i += maxPiece) pieces.push(line.slice(i, i + maxPiece));
    }
  }

  const chunks = [];
  let current = "";
  let inCode = false;
  let lang = "";

  const flush = () => {
    let out = current.replace(/\n$/, "");
    if (inCode) out += "\n```";
    if (out.trim()) chunks.push(out);
    current = inCode ? "```" + lang + "\n" : "";
  };

  for (const piece of pieces) {
    const reserve = inCode ? 4 : 0; // "\n```" penutup
    if (current.length + piece.length + 1 > limit - reserve) flush();
    current += piece + "\n";
    if (piece.trim().startsWith("```")) {
      inCode = !inCode;
      lang = inCode ? piece.trim().slice(3).replace(/`/g, "").trim() : "";
    }
  }
  const last = current.replace(/\n$/, "");
  if (last.trim() && last.trim() !== "```" + lang) chunks.push(last);

  return chunks;
}

function sanitizePath(filePath) {
  if (!filePath) return "";
  return filePath
    .trim()
    .replace(/^(\/|\\)+/, "") // Hapus slash di awal
    .replace(/\.\.+[\/\\]/g, "") // Cegah path traversal ../
    .replace(/[<>:"|?*]/g, ""); // Hapus karakter tidak valid pada file sistem
}

function renderProgressBar(percent) {
  const filled = Math.max(0, Math.min(10, Math.round((percent || 0) / 10)));
  return "▓".repeat(filled) + "░".repeat(10 - filled);
}

function humanizeSeconds(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return `${s} detik`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} menit`;
  return `${Math.floor(m / 60)} jam ${m % 60} menit`;
}

module.exports = {
  MESSAGE_LIMIT,
  RICH_MESSAGE_LIMIT,
  cleanAnswer,
  cleanFileTags,
  cleanStreamingFileTags,
  cleanDraftPreview,
  escapeHtmlBasic,
  closeUnbalancedFences,
  sanitizeRichMarkdown,
  formatToolStepsDetails,
  buildRichDraftMarkdown,
  buildRichFinalMarkdown,
  buildFallbackRichBlocks,
  hasMarkdownTable,
  isParseError,
  isTooLongError,
  splitMessage,
  sanitizePath,
  renderProgressBar,
  humanizeSeconds
};
