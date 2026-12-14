/**
 * bot/handlers.js — Handler pesan teks, foto, dokumen, dan pesan suara.
 */

const fs = require("fs");
const path = require("path");
const axios = require("axios");
const pdf = require("pdf-parse");
const mammoth = require("mammoth");
const ctx = require("./context");
const { replyText, startTyping, stopTyping } = require("./send");
const { sanitizePath } = require("./text");
const {
  getSessionId,
  hasIgnorePrefix,
  shouldIgnoreGroupMessage,
  checkUserAccess,
  handleAccessDenied
} = require("./access");
const { buildMessagesWithSystem } = require("./prompt");
const { executeAICompletionAndReply, canSteerActiveTurn, steerActiveTurn } = require("./agentLoop");
const { runQueued } = require("./queuedTurn");
const { saveMemory, getHistoryForAI, getReplyContext, isChatPaused } = require("../dbHelper.js");
const { ensureWorkspaceStructure, appendRawLog } = require("../workspaceMemoryManager.js");
const { transcribeAudio } = require("../voiceManager.js");
const { resolveInWorkspace } = require("../lib/pathGuard");
const { isOwner } = require("./config");
const { getTurnHistoryBudget } = require("./contextBudget");
const { handleRestore } = require("./dbBackup");
const { takePendingAskAnswer, takePendingAskMedia, pendingAskCount } = require("../tools/ask");
const { ingestFileBuffer, ingestChatMessage } = require("./knowledge");
const { defaultMediaBatcher, allocateUniqueUploadName } = require("../lib/mediaBatcher");
const { toolReactMessage } = require("../tools/telegramActions");
const { handlePendingWhatsAppInput } = require("../whatsapp");

/**
 * Menyimpan file kiriman user ke workspace dari HOST. Sandbox bisa menaruh symlink
 * (misal uploads/authorized_keys -> /root/.ssh/authorized_keys), jadi path final diperiksa
 * dan symlink lama dihapus sebelum menulis.
 */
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

function registerHandlers(bot) {
  async function formatIncomingUserText(msg, sessionId) {
    let userText = msg.text || "";
    const BOT_USERNAME = ctx.botUsername;
    if (BOT_USERNAME) {
      userText = userText.replace(new RegExp(`@${BOT_USERNAME}\\b`, "gi"), "").trim() || userText;
    }

    if (msg.reply_to_message) {
      const isTopicRoot = msg.message_thread_id && msg.reply_to_message.message_id === msg.message_thread_id;
      if (!isTopicRoot) {
        const replied = await getReplyContext(sessionId, msg.reply_to_message.message_id);
        if (replied) {
          userText = `Pesan yang direply:\n\n${replied.content}\n\nPesan baru:\n\n${userText}`;
        }
      }
    }
    return userText;
  }

  // === HANDLER TEKS ===
  bot.on("message", async (msg) => {
    if (msg.from && msg.from.is_bot) return; // [FIX] Mencegah infinite loop bot spam
    if (hasIgnorePrefix(msg.text)) return; // Abaikan jika berawalan slash, //, atau !

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);

    // Jawaban teks untuk ask_user yang sedang menunggu — dipakai langsung, tanpa giliran AI.
    // Syarat msg.text penting: event "message" juga menyala untuk foto/video/dokumen yang
    // tidak punya .text, dan tanpa penjagaan ini kiriman media akan "menjawab" pertanyaan
    // yang sedang menunggu dengan string kosong.
    if (msg.text && takePendingAskAnswer(sessionId, msg.text)) {
      return;
    }

    // Input nomor telepon untuk alur Pairing Code `/whatsapp`
    if (msg.text && (await handlePendingWhatsAppInput(msg))) {
      return;
    }

    // Jika topik / chat sedang di-pause, bot diam
    if (await isChatPaused(sessionId)) {
      return;
    }

    if (shouldIgnoreGroupMessage(msg, msg.text)) {
      return;
    }

    if (!msg.text) return;
    const chatId = msg.chat.id;

    // Mid-Turn Live Steering (gaya Claude Code / Codex): jika loop AI sedang berjalan di sesi ini,
    // suntikkan arahan baru langsung ke ronde berikutnya tanpa harus mengantre sampai selesai!
    if (canSteerActiveTurn(sessionId)) {
      try {
        const steeredText = await formatIncomingUserText(msg, sessionId);
        const accepted = steerActiveTurn(sessionId, {
          text: steeredText,
          messageId: msg.message_id,
          persistFn: () => {
            appendRawLog(sessionId, "user", steeredText, { messageId: msg.message_id, steered: true });
            ingestChatMessage(sessionId, "user", steeredText).catch((e) =>
              console.warn("[Knowledge] ingest steered chat gagal:", e.message)
            );
            return saveMemory(sessionId, "user", steeredText, msg.message_id);
          }
        });
        if (accepted) {
          toolReactMessage({
            emoji: "🫡",
            chatId,
            messageId: msg.message_id,
            bot
          }).catch(() => {});
          return;
        }
      } catch (steerErr) {
        console.warn("[Live Steering] Gagal menyisipkan arahan, lanjut ke antrean reguler:", steerErr.message);
      }
    }

    await runQueued(msg, sessionId, async () => {
      let typing;
      try {
        typing = startTyping(chatId, msg.message_thread_id);
        const userText = await formatIncomingUserText(msg, sessionId);

        await saveMemory(sessionId, "user", userText, msg.message_id);
        appendRawLog(sessionId, "user", userText, { messageId: msg.message_id });
        // Memori semantik (RAG): pesan cukup panjang masuk indeks pencarian. Fire-and-forget.
        ingestChatMessage(sessionId, "user", userText).catch((e) =>
          console.warn("[Knowledge] ingest chat gagal:", e.message)
        );

        await executeAICompletionAndReply({
          msg,
          sessionId,
          messages: buildMessagesWithSystem(await getHistoryForAI(sessionId, getTurnHistoryBudget()), sessionId),
          userPromptForFiles: userText,
          typing
        });
      } catch (err) {
        console.error("TEXT ERROR:", err);
        await replyText(msg, "Terjadi kesalahan.");
      } finally {
        stopTyping(typing);
      }
    });
  });

  /**
   * Mengunduh dan menyimpan satu item media (foto atau dokumen) ke folder uploads sesi
   * dengan nama file unik (aman dari bentrok walau dikirim di milidetik yang sama).
   */
  async function downloadAndSaveMediaItem(sessionId, item, ws, usedNames) {
    if (item.type === "photo") {
      const photo = item.msg.photo[item.msg.photo.length - 1];
      const file = await bot.getFile(photo.file_id);
      const telegramUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
      const response = await axios.get(telegramUrl, { responseType: "arraybuffer" });
      const bufferData = Buffer.from(response.data);
      const photoName = allocateUniqueUploadName(ws.uploadsDir, `photo_${Date.now()}.jpg`, usedNames);
      const savedFilePath = path.join(ws.uploadsDir, photoName);
      writeUploadSafely(sessionId, savedFilePath, bufferData);
      return {
        type: "photo",
        msg: item.msg,
        fileName: photoName,
        savedFilePath,
        sandboxPath: `/workspace/uploads/${photoName}`,
        bufferData,
        fileSizeKb: (bufferData.length / 1024).toFixed(1),
        ext: ".jpg",
        mime: "image/jpeg",
        base64: bufferData.toString("base64"),
        caption: (item.msg.caption || "").trim()
      };
    }

    // type === "document"
    const file = await bot.getFile(item.msg.document.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
    const response = await axios.get(fileUrl, { responseType: "arraybuffer" });
    const bufferData = Buffer.from(response.data);
    const rawFileName = item.msg.document.file_name || `file_${Date.now()}`;
    const baseSafe = sanitizePath(rawFileName).replace(/[\/\\]/g, "_") || `file_${Date.now()}`;
    const safeName = allocateUniqueUploadName(ws.uploadsDir, baseSafe, usedNames);
    const savedFilePath = path.join(ws.uploadsDir, safeName);
    writeUploadSafely(sessionId, savedFilePath, bufferData);

    const ext = path.extname(safeName).toLowerCase();
    const isImageDoc = [".jpg", ".jpeg", ".png", ".webp"].includes(ext);
    const mime = isImageDoc
      ? ext === ".png"
        ? "image/png"
        : ext === ".webp"
          ? "image/webp"
          : "image/jpeg"
      : null;

    return {
      type: "document",
      msg: item.msg,
      fileName: safeName,
      savedFilePath,
      sandboxPath: `/workspace/uploads/${safeName}`,
      bufferData,
      fileSizeKb: (bufferData.length / 1024).toFixed(1),
      ext,
      mime,
      base64: isImageDoc ? bufferData.toString("base64") : null,
      caption: (item.msg.caption || "").trim()
    };
  }

  /**
   * Memproses rombongan (batch 1..N) foto dan/atau dokumen yang dikirim serentak (Album / multi-upload)
   * dalam 1 giliran AI tunggal tanpa memicu pesan antrean palsu.
   */
  async function processMediaBatch(sessionId, items) {
    if (!items || items.length === 0) return;
    const firstMsg = items[0].msg;
    let combinedCaption = items
      .map((it) => (it.msg.caption || "").trim())
      .filter(Boolean)
      .join("\n")
      .trim();

    if (hasIgnorePrefix(combinedCaption)) return;

    // 1. Jika sedang ada ask_user yang menunggu di sesi ini, tangkap seluruh foto/dokumen
    //    di batch ini sekaligus tanpa masuk runQueued (agar tidak deadlock).
    if (pendingAskCount(sessionId) > 0) {
      try {
        const ws = ensureWorkspaceStructure(sessionId);
        const usedNames = new Set();
        const savedMediaList = [];
        for (const it of items) {
          const saved = await downloadAndSaveMediaItem(sessionId, it, ws, usedNames);
          savedMediaList.push({
            type: saved.type,
            fileName: saved.fileName,
            savedFilePath: saved.savedFilePath,
            sandboxPath: saved.sandboxPath,
            caption: saved.caption
          });
        }
        if (takePendingAskMedia(sessionId, savedMediaList)) {
          return;
        }
      } catch (err) {
        console.warn("[AskUser Media Batch Intercept] Gagal memproses media jawaban:", err.message);
      }
    }

    // 2. Cek pause & filter grup menggunakan gabungan caption dari rombongan album
    if (await isChatPaused(sessionId)) {
      return;
    }

    if (shouldIgnoreGroupMessage(firstMsg, combinedCaption)) {
      return;
    }

    // Bersihkan mention @botUsername dari caption jika di grup
    const BOT_USERNAME = ctx.botUsername;
    if (BOT_USERNAME && combinedCaption) {
      combinedCaption =
        combinedCaption.replace(new RegExp(`@${BOT_USERNAME}\\b`, "gi"), "").trim() || combinedCaption;
    }

    const chatId = firstMsg.chat.id;
    await runQueued(firstMsg, sessionId, async () => {
      let typing;
      try {
        typing = startTyping(chatId, firstMsg.message_thread_id);
        const ws = ensureWorkspaceStructure(sessionId);
        const usedNames = new Set();
        const savedItems = [];

        for (const it of items) {
          const saved = await downloadAndSaveMediaItem(sessionId, it, ws, usedNames);
          // Untuk dokumen, jalankan indeks RAG latar belakang
          if (saved.type === "document") {
            ingestFileBuffer(sessionId, saved.fileName, saved.bufferData)
              .then((res) => {
                if (res.stored > 0) console.log(`[Knowledge] '${saved.fileName}' terindeks (${res.stored} chunk).`);
                else if (res.skipped) console.log(`[Knowledge] '${saved.fileName}' dilewati: ${res.skipped}`);
              })
              .catch((e) => console.warn(`[Knowledge] Gagal mengindeks '${saved.fileName}':`, e.message));
          }
          savedItems.push(saved);
        }

        const prompt = combinedCaption;

        // === KASUS A: Hanya 1 Foto ===
        if (savedItems.length === 1 && savedItems[0].type === "photo") {
          const s = savedItems[0];
          const userTextPrompt =
            `🖼️ [Foto Diterima]\n` +
            `• Disimpan di server: \`uploads/${s.fileName}\` (path host: \`${s.savedFilePath}\`, ${s.fileSizeKb} KB)\n` +
            `• Path sandbox container: \`${s.sandboxPath}\`\n` +
            (prompt ? `• Pesan user: ${prompt}\n` : "") +
            `\nKamu bisa melihat gambar secara visual (Vision). Jika user meminta manipulasi gambar (resize, crop, OCR, convert, edit), olah gambar ini dan letakkan hasilnya di \`/workspace/work/\` atau \`/workspace/artifacts/\`.`;

          const currentMessage = [
            {
              role: "user",
              content: [
                { type: "text", text: userTextPrompt },
                { type: "image_url", image_url: { url: `data:image/jpeg;base64,${s.base64}` } }
              ]
            }
          ];

          await saveMemory(
            sessionId,
            "user",
            `[Kirim Foto]: ${prompt || "(tanpa caption)"} (disimpan di uploads/${s.fileName})`
          );
          appendRawLog(sessionId, "user", `[Kirim Foto]: ${prompt || "(tanpa caption)"} (uploads/${s.fileName})`, {
            messageId: firstMsg.message_id
          });

          const currentHistory = await getHistoryForAI(sessionId, getTurnHistoryBudget());
          await executeAICompletionAndReply({
            msg: firstMsg,
            sessionId,
            messages: buildMessagesWithSystem([...currentHistory, ...currentMessage], sessionId),
            userPromptForFiles: prompt,
            typing
          });
          return;
        }

        // === KASUS B: Hanya 1 Dokumen ===
        if (savedItems.length === 1 && savedItems[0].type === "document") {
          const s = savedItems[0];
          const { fileName: safeName, savedFilePath, fileSizeKb, ext, bufferData, mime, base64 } = s;

          if (mime && base64) {
            const userTextPrompt =
              `🖼️ [Gambar HD Diterima]\n` +
              `• Disimpan di: \`uploads/${safeName}\` (path host: \`${savedFilePath}\`, ${fileSizeKb} KB)\n` +
              `• Path sandbox container: \`/workspace/uploads/${safeName}\`\n` +
              (prompt ? `• Instruksi user: ${prompt}\n` : "") +
              `\nKamu bisa melihat gambar secara visual (Vision). Hasil olahan simpan di \`/workspace/work/\` atau \`/workspace/artifacts/\`.`;

            await saveMemory(
              sessionId,
              "user",
              `[Kirim Gambar HD]: ${safeName} (${fileSizeKb} KB, path: uploads/${safeName})`
            );
            appendRawLog(
              sessionId,
              "user",
              `[Kirim Gambar HD]: ${safeName} (${fileSizeKb} KB, path: uploads/${safeName})`,
              { messageId: firstMsg.message_id }
            );

            const currentMessage = [
              {
                role: "user",
                content: [
                  { type: "text", text: userTextPrompt },
                  { type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } }
                ]
              }
            ];

            const currentHistory = await getHistoryForAI(sessionId, getTurnHistoryBudget());
            await executeAICompletionAndReply({
              msg: firstMsg,
              sessionId,
              messages: buildMessagesWithSystem([...currentHistory, ...currentMessage], sessionId),
              userPromptForFiles: prompt,
              typing
            });
            return;
          }

          let userPrompt = "";
          if (ext === ".zip") {
            userPrompt =
              `📦 [File ZIP Diterima]\n` +
              `• Nama file: \`${safeName}\` (${fileSizeKb} KB)\n` +
              `• Disimpan di: \`uploads/${safeName}\` (path host: \`${savedFilePath}\`)\n` +
              `• Path sandbox container: \`/workspace/uploads/${safeName}\`\n` +
              `• Folder kerja sandbox: \`/workspace/work/\`\n` +
              `• Instruksi user: ${prompt || "Periksa dan kelola isi ZIP ini."}\n\n` +
              `Instruksi AI Agent: File ZIP mentah tersimpan di \`/workspace/uploads/${safeName}\`. ` +
              `Ekstrak ke folder kerja dengan \`bash\` (contoh: \`unzip -o "/workspace/uploads/${safeName}" -d "/workspace/work"\`), ` +
              `lalu periksa daftar filenya dengan \`glob\`, baca isinya dengan \`read\`, jalankan pengujian kode di \`/workspace/work\`, ` +
              `dan jika ada file output jadi letakkan di \`/workspace/artifacts/\`.`;
          } else if (
            [
              ".js",
              ".ts",
              ".jsx",
              ".tsx",
              ".py",
              ".sh",
              ".json",
              ".html",
              ".css",
              ".txt",
              ".md",
              ".sql",
              ".yaml",
              ".yml"
            ].includes(ext)
          ) {
            userPrompt =
              `📄 [File Kode/Teks Diterima]\n` +
              `• Nama file: \`${safeName}\` (${fileSizeKb} KB)\n` +
              `• Disimpan di: \`uploads/${safeName}\` (path host: \`${savedFilePath}\`)\n` +
              `• Path sandbox container: \`/workspace/uploads/${safeName}\`\n` +
              `• Instruksi user: ${prompt || "Periksa file ini."}\n\n` +
              `Instruksi AI Agent: File mentah tersimpan di \`/workspace/uploads/${safeName}\`. ` +
              `Jika ingin mengedit, menyalin, atau mengujinya, gunakan folder \`/workspace/work/\` atau baca dengan \`read\`.`;
          } else if (ext === ".pdf" || ext === ".docx") {
            let extractedSnippet = "";
            try {
              if (ext === ".pdf") {
                const pdfData = await pdf(bufferData);
                extractedSnippet = pdfData.text ? pdfData.text.slice(0, 3000) : "";
              } else if (ext === ".docx") {
                const docxData = await mammoth.extractRawText({ buffer: bufferData });
                extractedSnippet = docxData.value ? docxData.value.slice(0, 3000) : "";
              }
            } catch (err) {
              console.warn(`[Doc Preview Error] Gagal baca cuplikan ${safeName}:`, err.message);
            }

            userPrompt =
              `📑 [Dokumen Diterima]\n` +
              `• Nama file: \`${safeName}\` (${fileSizeKb} KB)\n` +
              `• Disimpan di: \`uploads/${safeName}\` (path host: \`${savedFilePath}\`)\n` +
              `• Path sandbox container: \`/workspace/uploads/${safeName}\`\n` +
              `• Instruksi user: ${prompt || "Baca dan ringkas dokumen ini."}\n` +
              (extractedSnippet ? `\n[Cuplikan Isi Teks Dokumen]:\n${extractedSnippet}\n` : "") +
              `\nInstruksi AI Agent: File dokumen utuh tersimpan di \`/workspace/uploads/${safeName}\`.`;
          } else if (
            [".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mpg", ".mpeg", ".ts", ".m2ts", ".3gp", ".gif"].includes(ext)
          ) {
            userPrompt =
              `🎬 [Video Referensi Diterima — dikirim sebagai file]\n` +
              `• Nama file: \`${safeName}\` (${fileSizeKb} KB)\n` +
              `• Disimpan di: \`uploads/${safeName}\` (path host: \`${savedFilePath}\`)\n` +
              `• Path sandbox container: \`/workspace/uploads/${safeName}\`\n` +
              `• Instruksi user: ${prompt || "(tanpa caption)"}\n\n` +
              `Instruksi AI Agent: File video mentah tersimpan di \`/workspace/uploads/${safeName}\`.\n` +
              `Jika user ingin video yang MIRIP gaya video ini (kata "kayak gini", "niru", "referensi", dsb), ` +
              `PANGGIL tool \`analyze_video_reference\` dengan video_path di atas — hasilnya metadata, ritme cut, ` +
              `contact sheet, dan spec gaya visual. Setelah itu simpulkan rencana videomu dalam 2-3 kalimat, ` +
              `konfirmasi singkat lewat \`ask_user\` bila durasi/konten masih ambigu, lalu eksekusi dengan ` +
              `\`render_remotion_video\`. Jika user hanya bertanya soal isi video, jawab dari hasil analisis.`;
          } else {
            userPrompt =
              `📁 [File Diterima]\n` +
              `• Nama file: \`${safeName}\` (${fileSizeKb} KB)\n` +
              `• Disimpan di: \`uploads/${safeName}\` (path host: \`${savedFilePath}\`)\n` +
              `• Path sandbox container: \`/workspace/uploads/${safeName}\`\n` +
              `• Instruksi user: ${prompt || "Periksa file ini."}\n\n` +
              `Instruksi AI Agent: File telah disimpan di \`/workspace/uploads/${safeName}\`.`;
          }

          await saveMemory(
            sessionId,
            "user",
            `[Kirim Dokumen]: ${safeName} (${fileSizeKb} KB, path: uploads/${safeName}). Instruksi: ${prompt || "-"}`
          );
          appendRawLog(
            sessionId,
            "user",
            `[Kirim Dokumen]: ${safeName} (${fileSizeKb} KB, path: uploads/${safeName}). Instruksi: ${prompt || "-"}`,
            { messageId: firstMsg.message_id }
          );

          const currentHistory = await getHistoryForAI(sessionId, getTurnHistoryBudget());
          await executeAICompletionAndReply({
            msg: firstMsg,
            sessionId,
            messages: buildMessagesWithSystem([...currentHistory, { role: "user", content: userPrompt }], sessionId),
            userPromptForFiles: prompt || userPrompt,
            typing
          });
          return;
        }

        // === KASUS C: Multi-Foto / Multi-Dokumen (2+ item sekaligus dalam 1 giliran AI) ===
        const fileListLines = [];
        const docSnippets = [];
        const visionParts = [];

        for (let i = 0; i < savedItems.length; i++) {
          const s = savedItems[i];
          const label = s.type === "photo" ? "Foto" : s.mime ? "Gambar HD" : "Dokumen";
          fileListLines.push(
            `${i + 1}. [${label}] \`uploads/${s.fileName}\` -> Sandbox: \`${s.sandboxPath}\` (Host: \`${s.savedFilePath}\`, ${s.fileSizeKb} KB)`
          );

          if (s.base64 && s.mime) {
            visionParts.push({
              type: "image_url",
              image_url: { url: `data:${s.mime};base64,${s.base64}` }
            });
          } else if (s.ext === ".pdf" || s.ext === ".docx") {
            try {
              let snippet = "";
              if (s.ext === ".pdf") {
                const pdfData = await pdf(s.bufferData);
                snippet = pdfData.text ? pdfData.text.slice(0, 1500) : "";
              } else {
                const docxData = await mammoth.extractRawText({ buffer: s.bufferData });
                snippet = docxData.value ? docxData.value.slice(0, 1500) : "";
              }
              if (snippet) {
                docSnippets.push(`[Cuplikan ${s.fileName}]:\n${snippet}`);
              }
            } catch (_) {}
          }
        }

        const multiPrompt =
          `🖼️📦 [Paket Multi-Media Diterima: ${savedItems.length} File Sekaligus]\n` +
          `Daftar file yang telah disimpan di workspace:\n` +
          fileListLines.join("\n") +
          `\n\n• Instruksi / Pesan user: ${prompt || "(tanpa caption — periksa dan proses seluruh file di atas sebagai satu kesatuan)"}\n` +
          (docSnippets.length ? `\n${docSnippets.join("\n\n")}\n` : "") +
          (visionParts.length
            ? `\nKamu menerima ${visionParts.length} gambar secara visual (Vision) sesuai urutan nomor di atas. `
            : "\n") +
          `Jika user meminta penggabungan, kolase, PDF, ekstraksi, analisis, atau pengolahan kode/gambar, olah semua file tersebut sekaligus dan simpan hasil jadinya di \`/workspace/work/\` atau \`/workspace/artifacts/\`.`;

        const namesShort = savedItems.map((s) => `uploads/${s.fileName}`).join(", ");
        const memSummary = `[Kirim ${savedItems.length} Media Sekaligus]: ${prompt || "(tanpa caption)"} (${namesShort})`;

        await saveMemory(sessionId, "user", memSummary);
        appendRawLog(sessionId, "user", memSummary, { messageId: firstMsg.message_id });

        const currentHistory = await getHistoryForAI(sessionId, getTurnHistoryBudget());
        const userMessageObj =
          visionParts.length > 0
            ? { role: "user", content: [{ type: "text", text: multiPrompt }, ...visionParts] }
            : { role: "user", content: multiPrompt };

        await executeAICompletionAndReply({
          msg: firstMsg,
          sessionId,
          messages: buildMessagesWithSystem([...currentHistory, userMessageObj], sessionId),
          userPromptForFiles: prompt || multiPrompt,
          typing
        });
      } catch (err) {
        console.error("MEDIA BATCH ERROR:", err);
        await replyText(firstMsg, "Gagal memproses kiriman media.");
      } finally {
        stopTyping(typing);
      }
    });
  }

  // === HANDLER FOTO (Otomatis masuk Media Batcher ~1.2 detik) ===
  bot.on("photo", async (msg) => {
    if (msg.from && msg.from.is_bot) return; // [FIX] Mencegah infinite loop bot spam

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    defaultMediaBatcher.enqueue(sessionId, { type: "photo", msg }, (items) =>
      processMediaBatch(sessionId, items)
    );
  });

  // === HANDLER DOKUMEN (Otomatis masuk Media Batcher ~1.2 detik) ===
  bot.on("document", async (msg) => {
    if (msg.from && msg.from.is_bot) return; // [FIX] Mencegah infinite loop bot spam

    // Intersep perintah /restore lewat caption dokumen (khusus owner, menimpa database)
    if (/^\/restore(?:@\w+)?\s*$/i.test((msg.caption || "").trim())) {
      if (!isOwner(msg)) return replyText(msg, "⛔ Perintah ini khusus untuk Owner bot.");
      return handleRestore(msg, msg.document);
    }

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);
    defaultMediaBatcher.enqueue(sessionId, { type: "document", msg }, (items) =>
      processMediaBatch(sessionId, items)
    );
  });

  // === HANDLER PESAN SUARA & AUDIO (VOICE TRANSCRIBER VIA FASTER-WHISPER) ===
  async function handleVoiceOrAudio(bot, msg, isVoice = true) {
    if (msg.from && msg.from.is_bot) return; // Mencegah loop bot
    if (hasIgnorePrefix(msg.caption)) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);

    // Jika topik / chat sedang di-pause, bot diam
    if (await isChatPaused(sessionId)) {
      return;
    }

    if (shouldIgnoreGroupMessage(msg, msg.caption || "")) {
      return;
    }

    const mediaObj = isVoice ? msg.voice : msg.audio;
    if (!mediaObj || !mediaObj.file_id) return;

    // Jika sedang ada ask_user yang menunggu di sesi ini, transkripsi langsung dan jadikan jawaban ask_user
    if (pendingAskCount(sessionId) > 0) {
      try {
        const file = await bot.getFile(mediaObj.file_id);
        const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
        const response = await axios.get(fileUrl, { responseType: "arraybuffer" });
        const bufferData = Buffer.from(response.data);
        const ws = ensureWorkspaceStructure(sessionId);
        const ext = path.extname(file.file_path) || (isVoice ? ".oga" : ".mp3");
        const audioFileName = `audio_${Date.now()}${ext}`;
        const savedAudioPath = path.join(ws.uploadsDir, audioFileName);
        writeUploadSafely(sessionId, savedAudioPath, bufferData);
        const transcribedText = await transcribeAudio(savedAudioPath);
        if (transcribedText && transcribedText.trim() && takePendingAskAnswer(sessionId, transcribedText.trim())) {
          return;
        }
      } catch (err) {
        console.warn("[AskUser Voice Intercept] Gagal memproses voice jawaban:", err.message);
      }
    }

    const chatId = msg.chat.id;
    await runQueued(msg, sessionId, async () => {
      let typing;
      try {
        typing = startTyping(chatId, msg.message_thread_id);

        // 1. Dapatkan info file dari Telegram
        const file = await bot.getFile(mediaObj.file_id);
        const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;

        // 2. Unduh file audio ke buffer
        const response = await axios.get(fileUrl, { responseType: "arraybuffer" });
        const bufferData = Buffer.from(response.data);

        // 3. Simpan fisik file audio ke folder uploads workspace
        const ws = ensureWorkspaceStructure(sessionId);
        const ext = path.extname(file.file_path) || (isVoice ? ".oga" : ".mp3");
        const audioFileName = `audio_${Date.now()}${ext}`;
        const savedAudioPath = path.join(ws.uploadsDir, audioFileName);
        writeUploadSafely(sessionId, savedAudioPath, bufferData);

        // 4. Transkripsikan dengan Faster-Whisper lokal
        let transcribedText = "";
        try {
          transcribedText = await transcribeAudio(savedAudioPath);
        } catch (transcribeErr) {
          console.error("[Voice Transcription Error]:", transcribeErr.message);
        }

        if (!transcribedText || !transcribedText.trim()) {
          stopTyping(typing);
          return await replyText(
            msg,
            "🎙️ _Maaf, suara tidak terdengar jelas atau tidak ada ucapan kata yang terdeteksi._"
          );
        }

        const cleanedText = transcribedText.trim();
        console.log(`[Voice Note Transcribed] [Chat ${chatId}]: "${cleanedText}"`);

        // 5. Catat ke memori percakapan & raw memory
        await saveMemory(sessionId, "user", `[Pesan Suara / Voice Note]: "${cleanedText}"`, msg.message_id);
        appendRawLog(sessionId, "user", `[Pesan Suara / Voice Note]: "${cleanedText}" (uploads/${audioFileName})`, {
          messageId: msg.message_id
        });

        const promptCaption = (msg.caption || "").trim();
        const userPrompt =
          `🎙️ [Voice Note / Pesan Suara Diterima & Ditranskripsikan]\n` +
          `• Hasil transkripsi ucapan user: "${cleanedText}"\n` +
          `• File audio tersimpan di: \`uploads/${audioFileName}\`\n` +
          (promptCaption ? `• Catatan caption: "${promptCaption}"\n` : "") +
          `\nInstruksi AI Agent: User menyampaikan pesan di atas melalui rekaman suara. Tanggapi, jawab, atau eksekusi instruksinya secara cerdas, ramah, dan solutif.`;

        const currentHistory = await getHistoryForAI(sessionId, getTurnHistoryBudget());
        await executeAICompletionAndReply({
          msg,
          sessionId,
          messages: buildMessagesWithSystem([...currentHistory, { role: "user", content: userPrompt }], sessionId),
          userPromptForFiles: cleanedText,
          typing
        });
      } catch (err) {
        console.error("VOICE/AUDIO ERROR:", err);
        await replyText(msg, "Gagal memproses pesan suara.");
      } finally {
        stopTyping(typing);
      }
    });
  }

  // === HANDLER VIDEO, VIDEO NOTE & GIF (REFERENSI UNTUK ANALISIS GAYA) ===
  async function handleVideoMsg(bot, msg, kind = "video") {
    if (msg.from && msg.from.is_bot) return;

    const isNote = kind === "video_note";
    const mediaObj = msg[kind];
    if (!mediaObj || !mediaObj.file_id) return;

    const caption = isNote ? "" : (msg.caption || "");
    if (hasIgnorePrefix(caption)) return;

    const access = await checkUserAccess(msg);
    if (!access.allowed) {
      return handleAccessDenied(msg, access.status);
    }

    const sessionId = getSessionId(msg);

    // Jika topik / chat sedang di-pause, bot diam
    if (await isChatPaused(sessionId)) {
      return;
    }

    if (shouldIgnoreGroupMessage(msg, caption)) {
      return;
    }

    const chatId = msg.chat.id;
    await runQueued(msg, sessionId, async () => {
      let typing;
      try {
        typing = startTyping(chatId, msg.message_thread_id);

        // Bot API hanya mengizinkan unduh file <= 20 MB; yang besar suruh pakai link (yt-dlp).
        if (mediaObj.file_size && mediaObj.file_size > 20 * 1024 * 1024) {
          stopTyping(typing);
          return await replyText(
            msg,
            "📹 Video terlalu besar untuk dikirim langsung ke bot (batas Telegram 20 MB).\n\n" +
              "Solusi: kirim sebagai *link* (YouTube/TikTok/Drive publik) — aku unduh sendiri dengan media_download — " +
              "atau kompres/trim dulu sekitar 30-60 detik."
          );
        }

        const file = await bot.getFile(mediaObj.file_id);
        const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
        const response = await axios.get(fileUrl, { responseType: "arraybuffer" });
        const bufferData = Buffer.from(response.data);

        const ws = ensureWorkspaceStructure(sessionId);
        const ext = path.extname(file.file_path || "") || ".mp4";
        const rawName = mediaObj.file_name || `${kind}_${Date.now()}${ext}`;
        const safeName = sanitizePath(rawName).replace(/[\/\\]/g, "_") || `video_${Date.now()}.mp4`;
        const savedFilePath = path.join(ws.uploadsDir, safeName);
        writeUploadSafely(sessionId, savedFilePath, bufferData);
        const sizeMb = (bufferData.length / 1024 / 1024).toFixed(1);

        const userPrompt =
          `🎬 [Video Referensi Diterima]\n` +
          `• Nama file: \`${safeName}\` (${sizeMb} MB)\n` +
          `• Disimpan di: \`uploads/${safeName}\` (path host: \`${savedFilePath}\`)\n` +
          `• Path sandbox container: \`/workspace/uploads/${safeName}\`\n` +
          `• Instruksi user: ${caption.trim() || "(tanpa caption)"}\n\n` +
          `Instruksi AI Agent: File video mentah tersimpan di \`/workspace/uploads/${safeName}\`.\n` +
          `Jika user ingin video yang MIRIP gaya video ini (kata "kayak gini", "niru", "referensi", dsb), ` +
          `PANGGIL tool \`analyze_video_reference\` dengan video_path di atas — hasilnya metadata, ritme cut, ` +
          `contact sheet, dan spec gaya visual. Setelah itu simpulkan rencana videomu dalam 2-3 kalimat, ` +
          `konfirmasi singkat lewat \`ask_user\` bila durasi/konten masih ambigu, lalu eksekusi dengan ` +
          `\`render_remotion_video\`. Jika user hanya bertanya soal isi video, jawab dari hasil analisis.`;

        await saveMemory(
          sessionId,
          "user",
          `[Kirim Video Referensi]: ${safeName} (${sizeMb} MB). Instruksi: ${caption.trim() || "-"}`,
          msg.message_id
        );
        appendRawLog(
          sessionId,
          "user",
          `[Kirim Video Referensi]: ${safeName} (${sizeMb} MB). Instruksi: ${caption.trim() || "-"}`,
          { messageId: msg.message_id }
        );

        const currentHistory = await getHistoryForAI(sessionId, getTurnHistoryBudget());
        await executeAICompletionAndReply({
          msg,
          sessionId,
          messages: buildMessagesWithSystem([...currentHistory, { role: "user", content: userPrompt }], sessionId),
          userPromptForFiles: caption.trim() || "analisis video referensi ini",
          typing
        });
      } catch (err) {
        console.error("VIDEO ERROR:", err);
        await replyText(msg, "Gagal memproses video.");
      } finally {
        stopTyping(typing);
      }
    });
  }

  bot.on("voice", (msg) => handleVoiceOrAudio(bot, msg, true));
  bot.on("audio", (msg) => handleVoiceOrAudio(bot, msg, false));
  bot.on("video", (msg) => handleVideoMsg(bot, msg, "video"));
  bot.on("video_note", (msg) => handleVideoMsg(bot, msg, "video_note"));
  bot.on("animation", (msg) => handleVideoMsg(bot, msg, "animation"));
}

module.exports = { registerHandlers, writeUploadSafely };
