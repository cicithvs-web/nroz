/**
 * bot/agentLoop.js — Loop tool-calling AI (maraton sampai MAX_TOOL_ROUNDS langkah)
 * dengan dukungan Native `sendRichMessageDraft` (streaming mulus + `<tg-thinking>` + tombol Stop)
 * serta finalisasi `sendRichMessage` (Chat Pribadi & Grup).
 */

const { getAllToolDefinitions, executeTool, describeToolCall } = require("../agentTools.js");
const { saveMemory } = require("../dbHelper.js");
const { appendRawLog, saveTurnCheckpoint, clearTurnCheckpoint, invalidateMemorySnapshot } = require("../workspaceMemoryManager.js");
const ctx = require("./context");
const { getClient, getConfig, getModelChain, createChatCompletionWithRetry } = require("./config");
const { cleanFileTags, buildRichDraftMarkdown } = require("./text");
const { sendRichLongMessage, getSendOptions, replyText, sendRichDraft, stopTyping } = require("./send");
const { handleGeneratedFiles } = require("./fileDelivery");
const { triggerBackgroundCompaction } = require("./compaction");
const { maybeCompressMidTurnMessages } = require("./midTurnCompressor");
const { createDoomLoopTracker } = require("../lib/doomLoopGuard");
const { formatTodoDetailsForTelegram } = require("../tools/todo");
const { ingestChatMessage } = require("./knowledge");
const { isDraftStreaming } = require("./terminalStream");

// Sesi AI yang sedang berjalan (untuk /stop & tombol Stop native): sessionId -> { cancelled, abort }
const activeTurnSessions = new Map();

// Interval update sendRichMessageDraft (~320ms = ~3 fps, jauh di bawah batas rate limit 20/5s & 40/30s)
const RICH_DRAFT_INTERVAL_MS = Number(process.env.RICH_DRAFT_MS) || 320;
const SHOW_THINKING_ON = (process.env.RICH_SHOW_THINKING || "on").toLowerCase() !== "off";
const SHOW_STEPS_ON = (process.env.RICH_SHOW_STEPS || "on").toLowerCase() !== "off";

/** Tool baca/query independen yang aman dijalankan serentak (Promise.all) dalam satu langkah. */
const PARALLEL_SAFE_TOOLS = new Set([
  "file_read",
  "file_list",
  "code_search",
  "web_search",
  "read_url",
  "http_request",
  "search_knowledge",
  "search_raw_memory",
  "system_info",
  "read_skill",
  "check_command_output",
  "vision_analyze",
  "extract_document",
  "tool_search",
  "react_message"
]);

/**
 * Memangkas output tool lama (sliding window) agar context window tidak membengkak
 * dalam tugas maraton. Hanya `keepRecent` output tool terbaru yang utuh.
 */
function pruneToolOutputsSlidingWindow(messages, keepRecent = 8) {
  let toolCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") {
      toolCount++;
      if (toolCount > keepRecent && typeof m.content === "string" && m.content.length > 150) {
        const firstLine = m.content.split("\n").find((l) => l.trim()) || "Selesai";
        const statusText = m.content.includes("❌") ? "[Hasil lampau: Error]" : "[Hasil lampau: Selesai]";
        m.content = `${statusText} — ${firstLine.slice(0, 100)}`;
      }
    }
  }
}

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;

/** Satu baris ringkas hasil tool untuk checkpoint dan draft progres. */
function firstResultLine(result) {
  const line = String(result || "").split("\n").find((l) => l.trim()) || "";
  return line.replace(EMOJI_RE, "").trim().slice(0, 120);
}

function isFailedResult(result) {
  const t = String(result || "").trimStart();
  return t.startsWith("❌") || t.startsWith("⛔") || t.startsWith("⏱️");
}

function extractDeltaText(val) {
  if (!val) return "";
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === "string" ? item : item?.text || item?.thinking || item?.content || ""))
      .join("");
  }
  return String(val);
}

async function executeAICompletionAndReply({ msg, sessionId, messages, userPromptForFiles, typing }) {
  const chatId = msg.chat.id;
  const isPrivate = msg.chat?.type === "private" && Number(chatId) > 0;
  const client = getClient();
  let model = getConfig().model;
  const turnStartMs = Date.now();

  let rawAnswer = "";
  let finalReasoning = "";
  const turnMediaSent = { photos: 0, files: 0 };

  // Mode Unlimited Produktif (default MAX_TOOL_ROUNDS=0 -> Infinity, dilindungi Smart Doom-Loop Guard!)
  // Jika user sengaja mengisi angka > 0 di .env, angka tersebut tetap dihormati sebagai batas atas.
  const rawMaxRounds =
    process.env.MAX_TOOL_ROUNDS !== undefined && process.env.MAX_TOOL_ROUNDS !== ""
      ? Number(process.env.MAX_TOOL_ROUNDS)
      : 0;
  const MAX_TOOL_ROUNDS = Number.isFinite(rawMaxRounds) && rawMaxRounds > 0 ? rawMaxRounds : Infinity;
  const doomGuard = createDoomLoopTracker({
    warnThreshold: Number(process.env.DOOM_LOOP_WARN) || 3,
    abortThreshold: Number(process.env.DOOM_LOOP_ABORT) || 6
  });
  const currentMessages = [...messages];
  let finalAnswerReceived = false;
  let doomLoopReason = null;

  // Satu turnDraftId konsisten sepanjang giliran agar transisi <tg-thinking> -> tool -> jawaban mulus!
  const turnDraftId = Math.floor(Math.random() * 2000000000) + 1;
  let stepIndex = 0;
  const steps = [];
  let lastAssistantNote = "";

  const checkpoint = (status) => {
    if (steps.length === 0) return;
    saveTurnCheckpoint(sessionId, { status, userRequest: userPromptForFiles, steps, lastAssistantNote });
  };

  let currentStreamAbort = null;
  const turnState = {
    cancelled: false,
    draftId: turnDraftId,
    abort: () => {
      if (currentStreamAbort) {
        try {
          currentStreamAbort.abort();
        } catch (_) {}
      }
    }
  };
  activeTurnSessions.set(sessionId, turnState);

  // Di chat pribadi, push ke sendRichMessageDraft selama tidak sedang dipakai live terminal stream
  const pushRichDraft = (payloadOpts) => {
    if (!isPrivate || isDraftStreaming(chatId)) return Promise.resolve(false);
    const md = buildRichDraftMarkdown({
      showThinking: SHOW_THINKING_ON,
      showSteps: SHOW_STEPS_ON,
      steps,
      todoSummary: formatTodoDetailsForTelegram(sessionId),
      ...payloadOpts
    });
    return sendRichDraft(chatId, turnDraftId, md, msg.message_thread_id, {
      can_stop: true,
      keep_on_stop: true
    });
  };

  try {
    // Di chat pribadi, matikan typing biasa dan tampilkan placeholder native <tg-thinking> seketika!
    if (isPrivate && !isDraftStreaming(chatId)) {
      stopTyping(typing);
      await pushRichDraft({ statusText: `🧠 Menghubungi ${model || "AI"}...` });
    }

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      // Cek apakah user menekan tombol Stop native atau mengirim /stop
      if (turnState.cancelled) {
        console.log(`[Tool Loop] Dihentikan oleh user di sesi ${sessionId}`);
        stopTyping(typing);
        checkpoint("stopped");
        await replyText(
          msg,
          "🛑 Pekerjaan mandiri AI berhasil dihentikan atas permintaanmu." +
            (steps.length ? `\n\n${steps.length} langkah yang sudah dikerjakan tercatat; ketik *lanjutkan* untuk meneruskan.` : "")
        );
        return;
      }

      // Early Warning 10 langkah sebelum batas maraton (hanya jika user memasang batas angka eksplisit MAX_TOOL_ROUNDS > 0)
      if (Number.isFinite(MAX_TOOL_ROUNDS) && MAX_TOOL_ROUNDS > 15 && round === MAX_TOOL_ROUNDS - 10) {
        currentMessages.push({
          role: "user",
          content: `<memory-context>[PERINGATAN MARATON: Kamu sudah menggunakan ${round} dari batas ${MAX_TOOL_ROUNDS} langkah. Segera simpan progres pekerjaanmu ke .memory/project_context.md, selesaikan langkah akhir, dan berikan laporan lengkap ke user.]</memory-context>`
        });
      }

      let isStreamSuccess = false;
      let assistantContent = "";
      let assistantReasoning = "";
      let assistantReasoningDetails = null;
      let toolCalls = [];

      // 1. Streaming real-time dengan kaskade otomatis (Utama -> Fallback 1 -> Fallback 2 -> ...)
      // Model yang berhasil menjawab otomatis menjadi `model` aktif untuk sisa giliran & teks footer!
      const streamChain = getModelChain(model);
      if (streamChain.length === 0 && model) streamChain.push(model);

      for (let mIdx = 0; mIdx < streamChain.length; mIdx++) {
        const candidateModel = streamChain[mIdx];
        assistantContent = "";
        assistantReasoning = "";
        assistantReasoningDetails = null;
        toolCalls = [];

        if (mIdx > 0 && isPrivate && !isDraftStreaming(chatId)) {
          await pushRichDraft({
            statusText: `🔄 Model sebelumnya gangguan — beralih ke ${candidateModel}...`
          });
        }

        currentStreamAbort = new AbortController();
        try {
          const stream = await client.chat.completions.create(
            {
              model: candidateModel,
              messages: currentMessages,
              tools: getAllToolDefinitions(sessionId),
              stream: true
            },
            { signal: currentStreamAbort.signal, sessionId }
          );

          let lastDraftTime = 0;
          let lastDraftLen = 0;
          const toolCallAccumulator = {};

          for await (const chunk of stream) {
            if (turnState.cancelled) {
              currentStreamAbort.abort();
              break;
            }

            const choice = chunk.choices && chunk.choices[0];
            if (!choice) continue;

            const delta = choice.delta || {};
            const rDelta = extractDeltaText(delta.reasoning_content || delta.reasoning);
            const cDelta = extractDeltaText(delta.content);

            if (rDelta) assistantReasoning += rDelta;
            if (cDelta) assistantContent += cDelta;
            if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) {
              assistantReasoningDetails = [...(assistantReasoningDetails || []), ...delta.reasoning_details];
            }

            if (isPrivate && (rDelta || cDelta)) {
              const now = Date.now();
              const totalLen = assistantReasoning.length + assistantContent.length;
              if (now - lastDraftTime >= RICH_DRAFT_INTERVAL_MS && totalLen !== lastDraftLen) {
                lastDraftTime = now;
                lastDraftLen = totalLen;
                await pushRichDraft({
                  content: assistantContent,
                  reasoning: assistantReasoning,
                  statusText: assistantContent ? "" : `💭 Sedang bernalar (${candidateModel})...`
                });
              }
            }

            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                if (!toolCallAccumulator[idx]) {
                  toolCallAccumulator[idx] = { id: tc.id || "", type: "function", function: { name: "", arguments: "" } };
                }
                if (tc.id) toolCallAccumulator[idx].id = tc.id;
                if (tc.function?.name) toolCallAccumulator[idx].function.name += tc.function.name;
                if (tc.function?.arguments) toolCallAccumulator[idx].function.arguments += tc.function.arguments;
                if (tc.extra_content) toolCallAccumulator[idx].extra_content = tc.extra_content;
                if (tc.function?.thought_signature) {
                  toolCallAccumulator[idx].function.thought_signature = tc.function.thought_signature;
                }
              }
            }
          }

          toolCalls = Object.values(toolCallAccumulator);
          model = candidateModel; // Kunci ke model yang benar-benar berhasil menjawab!
          isStreamSuccess = true;
          break;
        } catch (streamErr) {
          if (turnState.cancelled) {
            model = candidateModel;
            isStreamSuccess = true; // sengaja di-abort oleh tombol Stop / /stop
            break;
          }
          const nextCandidate = streamChain[mIdx + 1];
          console.warn(
            `[Stream AI] Model '${candidateModel}' gagal (${streamErr.message})${
              nextCandidate ? `; mencoba fallback '${nextCandidate}'...` : ""
            }`
          );
        } finally {
          currentStreamAbort = null;
        }
      }

      // Jika user menekan Stop saat teks sedang mengalir, simpan & kirim jawaban parsialnya dengan rapi!
      if (turnState.cancelled) {
        stopTyping(typing);
        if (assistantContent.trim() || assistantReasoning.trim()) {
          const elapsedSec = ((Date.now() - turnStartMs) / 1000).toFixed(1);
          const partialText = assistantContent.trim() || "_Generasi dihentikan saat proses berpikir._";
          const sentPartial = await sendRichLongMessage(chatId, partialText, getSendOptions(msg), {
            reasoning: assistantReasoning,
            steps,
            footer: `Dihentikan pengguna • ${model} • ${elapsedSec}s`,
            showThinking: SHOW_THINKING_ON,
            showSteps: SHOW_STEPS_ON
          });
          await saveMemory(sessionId, "assistant", partialText, sentPartial?.message_id);
          appendRawLog(sessionId, "assistant", partialText, { messageId: sentPartial?.message_id });
          return;
        }
        checkpoint("stopped");
        await replyText(
          msg,
          "🛑 Pekerjaan mandiri AI berhasil dihentikan atas permintaanmu." +
            (steps.length ? `\n\n${steps.length} langkah yang sudah dikerjakan tercatat; ketik *lanjutkan* untuk meneruskan.` : "")
        );
        return;
      }

      // 2. Fallback non-streaming jika stream gagal (dilengkapi Auto-Retry Exponential Backoff)
      if (!isStreamSuccess) {
        try {
          const fallbackRes = await createChatCompletionWithRetry(
            client,
            {
              model,
              messages: currentMessages,
              tools: getAllToolDefinitions(sessionId),
              stream: false
            },
            { maxAttempts: 3, baseDelayMs: 1500, label: "AI Fallback", reqOpts: { sessionId } }
          );
          if (fallbackRes._usedModel) {
            model = fallbackRes._usedModel;
          }
          const choice = fallbackRes.choices[0];
          assistantContent = choice.message?.content || "";
          assistantReasoning = extractDeltaText(choice.message?.reasoning_content || choice.message?.reasoning);
          assistantReasoningDetails = choice.message?.reasoning_details || null;
          toolCalls = choice.message?.tool_calls || [];
        } catch (fallbackErr) {
          console.error("[AI Fallback] Gagal total:", fallbackErr.message);
          stopTyping(typing);
          checkpoint("error");
          await replyText(
            msg,
            "Terjadi kesalahan saat menghubungi AI." +
              (steps.length ? `\n\n${steps.length} langkah yang sudah dikerjakan tercatat; ketik *lanjutkan* untuk meneruskan.` : "")
          );
          return;
        }
      }

      // Tidak ada tool call = jawaban final!
      if (!toolCalls || toolCalls.length === 0) {
        rawAnswer = assistantContent;
        finalReasoning = assistantReasoning;
        finalAnswerReceived = true;
        break;
      }

      if (assistantContent.trim()) lastAssistantNote = assistantContent.trim();

      // Pertahankan reasoning_content & reasoning_details ala Hermes (`build_assistant_message`)
      const assistantMsg = {
        role: "assistant",
        content: assistantContent || null,
        tool_calls: toolCalls,
        ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
        ...(assistantReasoningDetails ? { reasoning_details: assistantReasoningDetails } : {})
      };
      currentMessages.push(assistantMsg);

      const toolCtx = {
        sessionId,
        chatId,
        threadId: msg.message_thread_id,
        messageId: msg.message_id,
        client,
        model,
        bot: ctx.bot,
        onMediaSent: (type) => {
          if (type === "photo") turnMediaSent.photos++;
          if (type === "file") turnMediaSent.files++;
        },
        onSubagentProgress: async ({ role, tool, args }) => {
          if (isPrivate) {
            await pushRichDraft({
              statusText: `🤖 Subagent (${role}): sedang ${describeToolCall(tool, args)}...`
            });
          }
        }
      };

      const canRunParallel =
        toolCalls.length > 1 && toolCalls.every((tc) => PARALLEL_SAFE_TOOLS.has(tc.function?.name));

      const roundExecuted = [];

      if (canRunParallel) {
        const prepared = toolCalls.map((toolCall) => {
          const fnName = toolCall.function?.name;
          let fnArgs = {};
          try {
            fnArgs = JSON.parse(toolCall.function?.arguments || "{}");
          } catch {
            fnArgs = {};
          }
          stepIndex++;
          const langkah = describeToolCall(fnName, fnArgs);
          return { toolCall, fnName, fnArgs, stepNo: stepIndex, langkah };
        });

        if (isPrivate) {
          const ringkasanParalel = prepared.map((p) => p.langkah).join(" · ").slice(0, 180);
          await pushRichDraft({
            statusText: `⚡ Menjalankan ${prepared.length} tool paralel: ${ringkasanParalel}...`
          });
        }

        const results = await Promise.all(
          prepared.map(async (item) => {
            console.log(`[Agent Tool Parallel] Executing: ${item.fnName}(${JSON.stringify(item.fnArgs).slice(0, 200)})`);
            const res = await executeTool(item.fnName, item.fnArgs, toolCtx);
            console.log(`[Agent Tool Parallel] Result (${item.fnName}): ${res.slice(0, 200)}...`);
            return res;
          })
        );

        for (let i = 0; i < prepared.length; i++) {
          const item = prepared[i];
          const result = results[i];
          const ok = !isFailedResult(result);
          const ringkas = firstResultLine(result);
          steps.push({ n: item.stepNo, desc: item.langkah.slice(0, 140), ok, result: ringkas });
          roundExecuted.push({ name: item.fnName, args: item.fnArgs, result, ok });
          currentMessages.push({ role: "tool", tool_call_id: item.toolCall.id, content: result });
        }

        if (isPrivate) {
          await pushRichDraft({ statusText: `🧠 Menganalisis hasil ${prepared.length} tool...` });
        }
      } else {
        for (const toolCall of toolCalls) {
          if (turnState.cancelled) break;

          const fnName = toolCall.function?.name;
          let fnArgs = {};
          try {
            fnArgs = JSON.parse(toolCall.function?.arguments || "{}");
          } catch {
            fnArgs = {};
          }

          stepIndex++;
          const langkah = describeToolCall(fnName, fnArgs);
          if (isPrivate) {
            const actionText =
              langkah.startsWith("men") || langkah.startsWith("mem") || langkah.startsWith("ber")
                ? `⚡ Sedang ${langkah}...`
                : `⚡ Sedang melakukan ${langkah}...`;
            await pushRichDraft({ statusText: actionText });
          }

          console.log(`[Agent Tool] Executing: ${fnName}(${JSON.stringify(fnArgs).slice(0, 200)})`);
          const result = await executeTool(fnName, fnArgs, toolCtx);
          console.log(`[Agent Tool] Result (${fnName}): ${result.slice(0, 200)}...`);

          const ok = !isFailedResult(result);
          const ringkas = firstResultLine(result);
          steps.push({ n: stepIndex, desc: langkah.slice(0, 140), ok, result: ringkas });
          roundExecuted.push({ name: fnName, args: fnArgs, result, ok });

          if (isPrivate) {
            const prefix = ok ? "✅ Selesai: " : "⚠️ Gagal: ";
            const draftDetail = ringkas ? `${prefix}${langkah} (${ringkas.slice(0, 60)})` : `${prefix}${langkah}...`;
            await pushRichDraft({ statusText: draftDetail });
          }

          currentMessages.push({ role: "tool", tool_call_id: toolCall.id, content: result });
        }
      }

      // Smart Anti-Doom-Loop Check: tegur pada 3x pengulangan identik, rem darurat pada 6x pengulangan identik
      const loopCheck = doomGuard.recordRound(roundExecuted);
      if (loopCheck.status === "warn" && loopCheck.warningMessage) {
        console.warn(`[Doom-Loop Guard] Sesi ${sessionId}: peringatan streak identik (${loopCheck.streak}x).`);
        currentMessages.push({ role: "user", content: loopCheck.warningMessage });
      } else if (loopCheck.status === "abort") {
        console.warn(`[Doom-Loop Guard] Sesi ${sessionId}: menghentikan paksa loop macet (${loopCheck.reason})`);
        doomLoopReason = loopCheck.reason;
        break;
      }

      pruneToolOutputsSlidingWindow(currentMessages, 8);
      await maybeCompressMidTurnMessages(currentMessages, {
        client,
        model,
        sessionId
      });
    }

    stopTyping(typing);
    // Segarkan frozen snapshot di akhir giliran agar pembaruan memori yang ditulis selama giliran ini siap untuk giliran berikutnya
    invalidateMemorySnapshot(sessionId);

    // 3. Siapkan jawaban final (TANPA merusak GFM **bold** atau ### heading agar sendRichMessage merendernya sempurna!)
    let answer = cleanFileTags(rawAnswer).trim();
    if (!answer && rawAnswer) answer = rawAnswer.trim();
    if (!answer && finalReasoning) answer = finalReasoning.trim();

    if (finalAnswerReceived) {
      clearTurnCheckpoint(sessionId);
      if (!answer) answer = "(AI mengembalikan jawaban kosong)";
    } else if (doomLoopReason) {
      checkpoint("doom_loop");
      if (!answer) {
        answer =
          `🛡️ **Smart Doom-Loop Guard Aktif (Hemat Kuota API)**\n\n` +
          `${doomLoopReason}\n` +
          `Pekerjaan dihentikan aman pada langkah ke-${stepIndex} dan seluruh progres sudah dicatat di workspace.\n\n` +
          `Berikan arahan tambahan atau ketik **"lanjutkan"** untuk meneruskan dengan strategi berbeda.`;
      }
    } else {
      console.warn(`[Tool Loop] Batas maraton ${MAX_TOOL_ROUNDS} ronde tool tercapai.`);
      checkpoint("limit");
      if (!answer) {
        answer =
          `⏱️ **Batas Maraton (${MAX_TOOL_ROUNDS} langkah) tercapai.**\n\n` +
          `Pekerjaan telah berjalan hingga langkah ke-${stepIndex}. Seluruh file dan perubahan tersimpan aman di workspace, ` +
          `dan daftar langkahnya sudah dicatat.\n\n` +
          `Ketik **"lanjutkan"** jika kamu ingin saya meneruskan tugas ini dari titik terakhir.`;
      }
    }

    const elapsedSec = ((Date.now() - turnStartMs) / 1000).toFixed(1);
    const footerText =
      (process.env.RICH_FOOTER || "on").toLowerCase() === "off"
        ? ""
        : `${model}${steps.length ? ` • ${steps.length} tool` : ""} • ${elapsedSec}s`;

    const sent = await sendRichLongMessage(chatId, answer, getSendOptions(msg), {
      reasoning: finalReasoning,
      steps,
      footer: footerText,
      showThinking: SHOW_THINKING_ON,
      showSteps: SHOW_STEPS_ON
    });

    if (sent && sent.message_id) {
      await saveMemory(sessionId, "assistant", answer, sent.message_id);
      appendRawLog(sessionId, "assistant", answer, { messageId: sent.message_id });
    } else {
      await saveMemory(sessionId, "assistant", answer);
      appendRawLog(sessionId, "assistant", answer);
    }

    // Memori semantik (RAG): jawaban final masuk indeks pencarian. Fire-and-forget.
    ingestChatMessage(sessionId, "assistant", answer).catch((e) =>
      console.warn("[Knowledge] ingest jawaban gagal:", e.message)
    );

    // 4. Otomatis buat & kirim file atau ZIP jika diminta
    await handleGeneratedFiles(chatId, msg, rawAnswer, userPromptForFiles, turnMediaSent);

    // 5. Padatkan riwayat ke Summary di background jika obrolan sudah banyak
    triggerBackgroundCompaction(sessionId);
  } finally {
    if (activeTurnSessions.get(sessionId) === turnState) activeTurnSessions.delete(sessionId);
  }
}

module.exports = {
  activeTurnSessions,
  pruneToolOutputsSlidingWindow,
  executeAICompletionAndReply,
  firstResultLine,
  isFailedResult
};
