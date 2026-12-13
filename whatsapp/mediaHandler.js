/**
 * whatsapp/mediaHandler.js — Penanganan media & teks masuk dari WhatsApp:
 *   - Safe download dengan backport PR #2900 (`a.whatsapp.net` -> `mmg.whatsapp.net`)
 *   - Simpan aman ke `/workspace/<sessionId>/uploads/` (dilindungi pathGuard)
 *   - Foto / Gambar HD -> base64 Vision + path sandbox
 *   - Dokumen (PDF v1, DOCX, ZIP, TXT/kode) -> ekstraksi teks + indeks RAG background
 *   - Voice Note / Audio -> transkripsi lokal Faster-Whisper (`voiceManager.js`)
 *   - Video -> simpan ke uploads/ untuk diolah tool (`ffmpeg`, `analyze_video_reference`)
 *   - Konteks pesan yang di-reply (`quotedMessage`)
 */

const fs = require("fs");
const path = require("path");
const pdf = require("pdf-parse");
const mammoth = require("mammoth");
const { loadBaileys, silentLogger } = require("./baileysLoader");
const { ensureWorkspaceStructure } = require("../workspaceMemoryManager.js");
const { resolveInWorkspace } = require("../lib/pathGuard");
const { allocateUniqueUploadName } = require("../lib/mediaBatcher");
const { sanitizePath } = require("../bot/text");
const { ingestFileBuffer } = require("../bot/knowledge");
const { transcribeAudio } = require("../voiceManager.js");

const MAX_EXTRACTED_SNIPPET = 18_000;
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const TEXT_EXTS = new Set([
  ".txt", ".js", ".ts", ".jsx", ".tsx", ".json", ".html", ".css", ".py", ".java", ".c", ".cpp",
  ".cs", ".php", ".go", ".rs", ".sql", ".xml", ".yaml", ".yml", ".md", ".sh", ".bat", ".env",
  ".log", ".csv", ".ini", ".toml", ".cfg", ".svg", ".vue", ".rb", ".lua", ".swift", ".kt"
]);

function writeUploadSafely(sessionId, hostPath, data) {
  try {
    if (fs.lstatSync(hostPath).isSymbolicLink()) fs.unlinkSync(hostPath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const guard = resolveInWorkspace(hostPath, sessionId);
  if (!guard.ok) throw new Error(guard.error);
  fs.writeFileSync(guard.path, data, { flag: "w" });
}

function unwrapMessageContent(rawMessage, extractMessageContent) {
  if (!rawMessage) return null;
  if (typeof extractMessageContent === "function") {
    try {
      return extractMessageContent(rawMessage) || rawMessage;
    } catch (_) {}
  }
  return rawMessage;
}

/**
 * Ambil teks utama (atau caption media) dari pesan Baileys v7.
 */
function extractPlainText(msg, extractMessageContent = null) {
  const inner = unwrapMessageContent(msg?.message, extractMessageContent);
  if (!inner) return "";
  return String(
    inner.conversation ||
      inner.extendedTextMessage?.text ||
      inner.imageMessage?.caption ||
      inner.videoMessage?.caption ||
      inner.documentMessage?.caption ||
      ""
  ).trim();
}

/**
 * Ambil ringkasan pesan yang di-reply (quotedMessage) bila user WA membalas pesan tertentu.
 */
function extractQuotedText(msg, extractMessageContent = null) {
  const inner = unwrapMessageContent(msg?.message, extractMessageContent);
  if (!inner) return "";
  const ctxInfo =
    inner.extendedTextMessage?.contextInfo ||
    inner.imageMessage?.contextInfo ||
    inner.videoMessage?.contextInfo ||
    inner.documentMessage?.contextInfo ||
    inner.audioMessage?.contextInfo ||
    null;
  const quoted = unwrapMessageContent(ctxInfo?.quotedMessage, extractMessageContent);
  if (!quoted) return "";
  const qText =
    quoted.conversation ||
    quoted.extendedTextMessage?.text ||
    quoted.imageMessage?.caption ||
    quoted.videoMessage?.caption ||
    quoted.documentMessage?.caption ||
    "";
  if (qText && qText.trim()) return qText.trim().slice(0, 1500);
  if (quoted.imageMessage) return "[Foto sebelumnya]";
  if (quoted.documentMessage) return `[Dokumen: ${quoted.documentMessage.fileName || "file"}]`;
  if (quoted.audioMessage) return "[Voice Note/Audio sebelumnya]";
  if (quoted.videoMessage) return "[Video sebelumnya]";
  return "";
}

/**
 * Download media WA dengan backport PR #2900 WhiskeySockets/Baileys (fix host a.whatsapp.net).
 */
async function safeDownloadMedia(sock, msg) {
  const { downloadMediaMessage, extractMessageContent, getContentType } = await loadBaileys();
  const opts = {};
  try {
    const inner = extractMessageContent(msg?.message);
    const cType = getContentType(inner);
    const media = cType ? inner?.[cType] : null;
    if (media?.url && String(media.url).includes("://a.whatsapp.net")) {
      opts.host = "mmg.whatsapp.net";
    }
  } catch (_) {}

  return await downloadMediaMessage(
    msg,
    "buffer",
    opts,
    sock ? { logger: silentLogger, reuploadRequest: sock.updateMediaMessage } : undefined
  );
}

function extFromMime(mime = "", fallback = ".bin") {
  const m = String(mime).toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("png")) return ".png";
  if (m.includes("webp")) return ".webp";
  if (m.includes("gif")) return ".gif";
  if (m.includes("ogg") || m.includes("opus")) return ".ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  if (m.includes("mp4")) return ".mp4";
  if (m.includes("pdf")) return ".pdf";
  return fallback;
}

/**
 * Ekstrak 1 pesan WA (teks, foto, dokumen, voice/audio, atau video) menjadi part standar
 * dan simpan media ke `/workspace/<sessionId>/uploads/`.
 */
async function extractIncomingPart(sock, msg, sessionId) {
  const baileys = await loadBaileys();
  const inner = unwrapMessageContent(msg?.message, baileys.extractMessageContent);
  if (!inner) return null;

  const quotedText = extractQuotedText(msg, baileys.extractMessageContent);
  const attachQuoted = (txt) =>
    quotedText
      ? `Pesan yang direply:\n\n${quotedText}\n\nPesan baru:\n\n${txt || "(tanpa teks)"}`
      : txt;

  // 1. Foto
  if (inner.imageMessage) {
    const buf = await safeDownloadMedia(sock, msg);
    const ws = ensureWorkspaceStructure(sessionId);
    const mime = inner.imageMessage.mimetype || "image/jpeg";
    const ext = extFromMime(mime, ".jpg");
    const fileName = allocateUniqueUploadName(ws.uploadsDir, `wa_photo_${Date.now()}${ext}`);
    const savedFilePath = path.join(ws.uploadsDir, fileName);
    writeUploadSafely(sessionId, savedFilePath, buf);

    const caption = (inner.imageMessage.caption || "").trim();
    const fileSizeKb = (buf.length / 1024).toFixed(1);
    const sandboxPath = `/workspace/uploads/${fileName}`;

    return {
      kind: "photo",
      fileName,
      savedFilePath,
      sandboxPath,
      fileSizeKb,
      caption,
      text: attachQuoted(
        `🖼️ [Foto WhatsApp Diterima]\n` +
          `• Disimpan di server: \`uploads/${fileName}\` (path host: \`${savedFilePath}\`, ${fileSizeKb} KB)\n` +
          `• Path sandbox container: \`${sandboxPath}\`\n` +
          (caption ? `• Pesan user: ${caption}\n` : "") +
          `\nKamu bisa melihat gambar secara visual (Vision). Jika user meminta manipulasi gambar, olah dan simpan hasilnya di \`/workspace/work/\` atau \`/workspace/artifacts/\`.`
      ),
      image: { mime, base64: buf.toString("base64") },
      summary: `[Kirim Foto WA]: ${caption || "(tanpa caption)"} (uploads/${fileName})`,
      rawPrompt: caption
    };
  }

  // 2. Dokumen (termasuk gambar HD yg dikirim sebagai dokumen)
  if (inner.documentMessage) {
    const buf = await safeDownloadMedia(sock, msg);
    const ws = ensureWorkspaceStructure(sessionId);
    const rawName = inner.documentMessage.fileName || `document_${Date.now()}${extFromMime(inner.documentMessage.mimetype, ".bin")}`;
    const safeBase = sanitizePath(path.basename(rawName)) || `document_${Date.now()}.bin`;
    const fileName = allocateUniqueUploadName(ws.uploadsDir, safeBase);
    const savedFilePath = path.join(ws.uploadsDir, fileName);
    writeUploadSafely(sessionId, savedFilePath, buf);

    const ext = path.extname(fileName).toLowerCase();
    const caption = (inner.documentMessage.caption || "").trim();
    const fileSizeKb = (buf.length / 1024).toFixed(1);
    const sandboxPath = `/workspace/uploads/${fileName}`;

    // Indeks RAG latar belakang untuk dokumen non-gambar
    if (!IMAGE_EXTS.has(ext)) {
      ingestFileBuffer(sessionId, fileName, buf).catch((e) =>
        console.warn(`[WhatsApp Knowledge] Gagal mengindeks '${fileName}':`, e.message)
      );
    }

    if (IMAGE_EXTS.has(ext)) {
      const mime = inner.documentMessage.mimetype || "image/jpeg";
      return {
        kind: "photo",
        fileName,
        savedFilePath,
        sandboxPath,
        fileSizeKb,
        caption,
        text: attachQuoted(
          `🖼️ [Gambar HD WhatsApp Diterima]\n` +
            `• Disimpan di: \`uploads/${fileName}\` (path host: \`${savedFilePath}\`, ${fileSizeKb} KB)\n` +
            `• Path sandbox container: \`${sandboxPath}\`\n` +
            (caption ? `• Instruksi user: ${caption}\n` : "") +
            `\nKamu bisa melihat gambar secara visual (Vision).`
        ),
        image: { mime, base64: buf.toString("base64") },
        summary: `[Kirim Gambar HD WA]: ${fileName} (uploads/${fileName})`,
        rawPrompt: caption
      };
    }

    let extractedSnippet = "";
    if (ext === ".pdf") {
      try {
        const parsed = await pdf(buf);
        if (parsed?.text) extractedSnippet = parsed.text.trim().slice(0, MAX_EXTRACTED_SNIPPET);
      } catch (e) {
        console.warn(`[WhatsApp Media] PDF parse fallback (${fileName}):`, e.message);
      }
    } else if (ext === ".docx") {
      try {
        const parsed = await mammoth.extractRawText({ buffer: buf });
        if (parsed?.value) extractedSnippet = parsed.value.trim().slice(0, MAX_EXTRACTED_SNIPPET);
      } catch (e) {
        console.warn(`[WhatsApp Media] DOCX parse fallback (${fileName}):`, e.message);
      }
    } else if (TEXT_EXTS.has(ext)) {
      try {
        extractedSnippet = buf.toString("utf8").slice(0, MAX_EXTRACTED_SNIPPET);
      } catch (_) {}
    }

    let promptBody =
      `📄 [Dokumen WhatsApp Diterima]\n` +
      `• Nama file: \`${fileName}\` (${fileSizeKb} KB)\n` +
      `• Disimpan di: \`uploads/${fileName}\` (path host: \`${savedFilePath}\`)\n` +
      `• Path sandbox container: \`${sandboxPath}\`\n` +
      `• Instruksi user: ${caption || "Periksa dan bantu olah dokumen ini."}\n`;

    if (ext === ".zip") {
      promptBody += `\nFile ZIP mentah tersimpan di \`${sandboxPath}\`. Ekstrak ke \`/workspace/work/\` bila perlu memeriksa isinya.`;
    } else if (extractedSnippet) {
      promptBody += `\nCuplikan isi dokumen:\n\`\`\`\n${extractedSnippet}\n\`\`\``;
    } else {
      promptBody += `\nGunakan tool \`extract_document\`, \`file_read\`, atau script sandbox untuk membaca isi lengkap file di \`${sandboxPath}\`.`;
    }

    return {
      kind: "document",
      fileName,
      savedFilePath,
      sandboxPath,
      fileSizeKb,
      caption,
      text: attachQuoted(promptBody),
      summary: `[Kirim Dokumen WA]: ${fileName}${caption ? " — " + caption : ""} (uploads/${fileName})`,
      rawPrompt: caption || `file ${fileName}`
    };
  }

  // 3. Voice Note / Audio -> Transkripsi lokal Faster-Whisper
  if (inner.audioMessage) {
    const buf = await safeDownloadMedia(sock, msg);
    const ws = ensureWorkspaceStructure(sessionId);
    const ext = extFromMime(inner.audioMessage.mimetype, inner.audioMessage.ptt ? ".ogg" : ".mp3");
    const fileName = allocateUniqueUploadName(ws.uploadsDir, `wa_audio_${Date.now()}${ext}`);
    const savedFilePath = path.join(ws.uploadsDir, fileName);
    writeUploadSafely(sessionId, savedFilePath, buf);
    const sandboxPath = `/workspace/uploads/${fileName}`;

    let transcript = "";
    try {
      transcript = (await transcribeAudio(savedFilePath)).trim();
    } catch (e) {
      console.warn(`[WhatsApp Voice] Transkripsi gagal (${fileName}):`, e.message);
    }

    const body = transcript
      ? `🎙️ [Voice Note WhatsApp — Hasil Transkripsi]\n"${transcript}"\n(File audio tersimpan di \`${sandboxPath}\`)`
      : `🎙️ [Audio WhatsApp Diterima]\nFile audio tersimpan di \`${sandboxPath}\`, namun transkripsi otomatis tidak menghasilkan teks.`;

    return {
      kind: "voice",
      fileName,
      savedFilePath,
      sandboxPath,
      transcript,
      text: attachQuoted(body),
      summary: transcript ? `[Voice Note WA]: ${transcript}` : `[Audio WA]: uploads/${fileName}`,
      rawPrompt: transcript
    };
  }

  // 4. Video
  if (inner.videoMessage) {
    const buf = await safeDownloadMedia(sock, msg);
    const ws = ensureWorkspaceStructure(sessionId);
    const ext = extFromMime(inner.videoMessage.mimetype, ".mp4");
    const fileName = allocateUniqueUploadName(ws.uploadsDir, `wa_video_${Date.now()}${ext}`);
    const savedFilePath = path.join(ws.uploadsDir, fileName);
    writeUploadSafely(sessionId, savedFilePath, buf);

    const caption = (inner.videoMessage.caption || "").trim();
    const fileSizeKb = (buf.length / 1024).toFixed(1);
    const sandboxPath = `/workspace/uploads/${fileName}`;

    return {
      kind: "video",
      fileName,
      savedFilePath,
      sandboxPath,
      fileSizeKb,
      caption,
      text: attachQuoted(
        `🎬 [Video WhatsApp Diterima]\n` +
          `• Disimpan di: \`uploads/${fileName}\` (path host: \`${savedFilePath}\`, ${fileSizeKb} KB)\n` +
          `• Path sandbox container: \`${sandboxPath}\`\n` +
          `• Instruksi user: ${caption || "Periksa video ini."}`
      ),
      summary: `[Kirim Video WA]: ${fileName}${caption ? " — " + caption : ""} (uploads/${fileName})`,
      rawPrompt: caption
    };
  }

  // 5. Teks biasa
  const plainText = extractPlainText(msg, baileys.extractMessageContent);
  if (plainText) {
    return {
      kind: "text",
      text: attachQuoted(plainText),
      summary: plainText,
      rawPrompt: plainText
    };
  }

  return null;
}

module.exports = {
  writeUploadSafely,
  extractPlainText,
  extractQuotedText,
  safeDownloadMedia,
  extractIncomingPart
};
